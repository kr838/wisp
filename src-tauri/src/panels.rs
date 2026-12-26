//! Per-panel conversation state for the result windows.
//!
//! Every result window (`action-1`, `action-2`, …) owns an independent conversation. Keeping
//! this as a plain state machine (no Tauri types) makes the behaviours that matter testable:
//!
//! * opening a second panel must not touch the first one's history;
//! * a reply that arrives after the user stopped or re-asked must be dropped, not appended;
//! * stopping or retrying must roll the history back to a *valid* prefix — never to a state
//!   that lost the selected text, and never one ending in an unanswered question.
//!
//! The last point is why a turn records a snapshot of the conversation it started from: a
//! failed or stopped turn restores that snapshot instead of trying to guess which message to
//! pop (the first turn's "question" is the selected text itself and must survive).

use std::collections::HashMap;

use crate::chat::ChatMessage;

#[derive(Default)]
pub struct Panel {
    /// [system, user, assistant, user, ...]
    conversation: Vec<ChatMessage>,
    /// The messages the first turn started with, kept so 重试 can replay it exactly.
    initial: Vec<ChatMessage>,
    /// Conversation as it was when the current turn began, for failure/stop rollback.
    turn_base: Vec<ChatMessage>,
    streaming: bool,
    /// Incremented on every new request; a stream whose generation is stale is ignored, so a
    /// stopped turn cannot append its answer after a newer one started.
    generation: u64,
    /// Generation of a turn the user stopped. Its partial answer is still on screen, so the
    /// streaming task may commit it once (see `commit_partial`) instead of losing it.
    stopped_generation: Option<u64>,
    /// Shared with the in-flight HTTP task. Setting it makes the reader stop pulling from the
    /// socket and drop the connection — without it, stopping only suppressed the *result* while
    /// the request kept running and kept emitting chunks to the window.
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

/// Upper bound on the messages kept per panel.
///
/// Every follow-up resends the whole history, so an unbounded conversation grows the request
/// without limit: a long session eventually hits the model's context limit (or the user's
/// bill) with no way back. Old turns are dropped from the front; the system prompt and the
/// selected text (the first user message) are always preserved.
const MAX_HISTORY_MESSAGES: usize = 25;

#[derive(Default)]
pub struct Panels {
    map: HashMap<String, Panel>,
}

/// The query helpers are used by the panel tests, which compile this module directly.
#[allow(dead_code)]
impl Panels {
    /// Create the conversation for a new panel: system prompt + the selected text.
    pub fn open(&mut self, label: &str, system: &str, text: &str) {
        let mut p = Panel::default();
        p.conversation.push(ChatMessage::system(system));
        p.conversation.push(ChatMessage::user(text));
        p.initial = p.conversation.clone();
        self.map.insert(label.to_string(), p);
    }

    /// Start (or retry) the first turn. The conversation is reset to the initial messages so a
    /// retry cannot append the same question twice.
    ///
    /// Returns None while a turn is already running: the UI is supposed to gate this, but an
    /// overlapping turn would snapshot `turn_base` from a half-finished conversation and
    /// produce two consecutive user messages.
    pub fn begin(&mut self, label: &str) -> Option<Turn> {
        let p = self.map.get_mut(label)?;
        if p.streaming {
            return None;
        }
        p.conversation = p.initial.clone();
        p.turn_base = p.initial.clone();
        Some(start_turn(p))
    }

    /// Append a follow-up question and start streaming it. Refused while a turn is running.
    pub fn ask(&mut self, label: &str, text: &str) -> Option<Turn> {
        let p = self.map.get_mut(label)?;
        if p.streaming {
            return None;
        }
        trim(p);
        p.turn_base = p.conversation.clone();
        p.conversation.push(ChatMessage::user(text));
        Some(start_turn(p))
    }

    /// Record a successful answer. Returns false when the turn was superseded (stopped, or a
    /// newer question was asked) and the reply must be ignored.
    pub fn finish(&mut self, label: &str, generation: u64, text: &str) -> bool {
        let Some(p) = self.map.get_mut(label) else { return false };
        if p.generation != generation {
            return false;
        }
        p.streaming = false;
        p.stopped_generation = None;
        p.conversation.push(ChatMessage::assistant(text));
        trim(p);
        true
    }

    /// Commit the partially received answer of a turn the user stopped.
    ///
    /// Stopping used to roll the history all the way back, so everything the model had already
    /// produced was thrown away even though the user could see it in the window — and a
    /// follow-up then referred to an answer the model no longer had. The partial text is kept
    /// (it is real context), the unanswered question is not duplicated, and the flag only
    /// applies to the generation that was actually stopped.
    pub fn commit_partial(&mut self, label: &str, generation: u64, text: &str) -> bool {
        let Some(p) = self.map.get_mut(label) else { return false };
        if p.stopped_generation != Some(generation) {
            return false;
        }
        p.stopped_generation = None;
        if text.trim().is_empty() {
            // Nothing arrived: keep the rollback `stop` performed, the question stays in history
            // and no empty assistant message is introduced.
            return false;
        }
        p.conversation.push(ChatMessage::assistant(text));
        trim(p);
        true
    }

    /// Record a failed turn: restore the history to before it started, so a retry does not
    /// send the question twice and the next follow-up is not preceded by an unanswered one.
    pub fn fail(&mut self, label: &str, generation: u64) -> bool {
        let Some(p) = self.map.get_mut(label) else { return false };
        if p.generation != generation {
            return false;
        }
        p.streaming = false;
        p.conversation = p.turn_base.clone();
        true
    }

    /// Stop the in-flight turn: cancel the HTTP read and roll the history back to before the
    /// turn. The generation bump covers the case where the response still arrives after the
    /// cancellation.
    ///
    /// The rollback is provisional: `stream_panel` gets the error and calls `commit_partial`
    /// with whatever text was received, so a visible partial answer is not silently lost from
    /// the conversation the next follow-up is built from.
    pub fn stop(&mut self, label: &str) -> bool {
        if let Some(p) = self.map.get_mut(label) {
            // A stray stop (double click, or a stop after the answer already arrived) must not
            // delete the answer that was just committed.
            if !p.streaming {
                return false;
            }
            p.streaming = false;
            p.cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            p.conversation = p.turn_base.clone();
            p.stopped_generation = Some(p.generation);
            p.generation = p.generation.wrapping_add(1);
            return true;
        }
        false
    }

    /// The cancellation flag for the current turn, for the streaming task to poll.
    pub fn cancel_token(&self, label: &str) -> Option<std::sync::Arc<std::sync::atomic::AtomicBool>> {
        self.map.get(label).map(|p| p.cancel.clone())
    }

    pub fn remove(&mut self, label: &str) {
        self.map.remove(label);
    }

    pub fn conversation(&self, label: &str) -> Option<&[ChatMessage]> {
        self.map.get(label).map(|p| p.conversation.as_slice())
    }

    pub fn is_streaming(&self, label: &str) -> bool {
        self.map.get(label).map(|p| p.streaming).unwrap_or(false)
    }

    pub fn labels(&self) -> Vec<&str> {
        self.map.keys().map(|s| s.as_str()).collect()
    }
}

/// A turn's identity plus the messages it started from.
pub struct Turn {
    pub generation: u64,
    pub messages: Vec<ChatMessage>,
    /// Cleared at the start of every turn; set by `stop` to abort the HTTP read.
    pub cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

/// Start a turn: reset the cancellation flag, bump the generation and snapshot the messages.
fn start_turn(p: &mut Panel) -> Turn {
    p.streaming = true;
    p.generation = p.generation.wrapping_add(1);
    p.stopped_generation = None;
    p.cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    Turn {
        generation: p.generation,
        messages: p.conversation.clone(),
        cancel: p.cancel.clone(),
    }
}

/// Drop the oldest turns once the history exceeds `MAX_HISTORY_MESSAGES`.
///
/// The system prompt always survives (it defines the action), and the kept tail always starts
/// with a `user` turn: a history beginning with an assistant message is rejected by some
/// gateways, and a tail cut mid-pair would leave an answer whose question is gone. The very
/// first user message (the selected text) is the one that eventually falls off when a
/// conversation runs long — it is already represented by the assistant's first answer.
fn trim(p: &mut Panel) {
    if p.conversation.len() <= MAX_HISTORY_MESSAGES {
        return;
    }
    let mut start = p.conversation.len() - (MAX_HISTORY_MESSAGES - 1);
    if start > 1 && p.conversation[start].role != "user" {
        start += 1;
    }
    if start >= p.conversation.len() {
        return;
    }
    let tail = p.conversation.split_off(start);
    p.conversation.truncate(1); // keep only the system prompt
    p.conversation.extend(tail);
}
