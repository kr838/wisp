//! Panel (result window) state-machine regressions.
//!
//! Covers the two behaviours the multi-window support depends on:
//!  * each panel owns an independent conversation (opening a second one never touches the
//!    first);
//!  * a reply that arrives after the user stopped or re-asked is dropped.
//!
//! `panels` only depends on `chat`, so both are compiled from source with `#[path]`. That
//! avoids linking the Tauri runtime, which cannot start in every environment (it needs
//! WebView2Loader beside a binary living in `deps/`).

// The two modules are declared at this crate's root, so the `crate::chat` path used inside
// `panels.rs` resolves to exactly the same declaration.
#[path = "../src/chat.rs"]
mod chat;
#[path = "../src/panels.rs"]
mod panels;

use chat::ChatMessage;
use panels::Panels;

fn roles(msgs: &[ChatMessage]) -> Vec<String> {
    msgs.iter().map(|m| m.role.clone()).collect()
}

#[test]
fn two_panels_keep_independent_histories() {
    let mut p = Panels::default();
    p.open("action-1", "sys A", "selection A");
    p.open("action-2", "sys B", "selection B");

    let t1 = p.begin("action-1").unwrap(); let (g1, msgs1) = (t1.generation, t1.messages);
    let t2 = p.begin("action-2").unwrap(); let (g2, msgs2) = (t2.generation, t2.messages);
    assert_eq!(roles(&msgs1), vec!["system", "user"]);
    assert_eq!(msgs1[1].content, "selection A");
    assert_eq!(msgs2[1].content, "selection B");
    // Generations are per panel, so both start at 1; the isolation that matters is that
    // finishing one panel's turn does not touch the other.
    assert_eq!((g1, g2), (1, 1));

    assert!(p.finish("action-1", g1, "answer A"));
    assert!(!p.is_streaming("action-1"));
    // The other panel is untouched and still streaming its own turn.
    assert!(p.is_streaming("action-2"));
    assert_eq!(p.conversation("action-1").unwrap().last().unwrap().content, "answer A");
    assert_eq!(roles(p.conversation("action-2").unwrap()), vec!["system", "user"]);
}

#[test]
fn follow_up_appends_to_the_same_panel_only() {
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    p.open("action-2", "sys", "other");

    let g = p.begin("action-1").unwrap().generation;
    p.finish("action-1", g, "first answer");

    let msgs = p.ask("action-1", "follow up?").unwrap().messages;
    assert_eq!(roles(&msgs), vec!["system", "user", "assistant", "user"]);
    assert_eq!(msgs[3].content, "follow up?");
    // action-2 never saw the first panel's turn.
    assert_eq!(roles(p.conversation("action-2").unwrap()), vec!["system", "user"]);
}

#[test]
fn stop_discards_the_partial_question_and_late_reply() {
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    let g = p.begin("action-1").unwrap().generation;

    p.stop("action-1");
    // The question that produced the discarded answer must not remain in the history.
    assert_eq!(roles(p.conversation("action-1").unwrap()), vec!["system", "user"]);
    assert!(!p.is_streaming("action-1"));

    // The HTTP response arrives afterwards: it must not be appended.
    assert!(!p.finish("action-1", g, "late answer"));
    assert_eq!(roles(p.conversation("action-1").unwrap()), vec!["system", "user"]);
}

#[test]
fn stopping_keeps_the_visible_part_as_context() {
    // The user sees the answer grow and then presses 停止. Throwing that text away left the
    // next follow-up referring to an answer the model had never been given.
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    let g = p.begin("action-1").unwrap().generation;

    p.stop("action-1");
    assert!(p.commit_partial("action-1", g, "half an answer"));
    assert_eq!(
        p.conversation("action-1").unwrap().last().unwrap().content,
        "half an answer"
    );
    // The stream's own later error must not append anything else.
    assert!(!p.commit_partial("action-1", g, "half an answer again"));
}

#[test]
fn stopping_before_any_text_keeps_the_question_only() {
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    let g = p.begin("action-1").unwrap().generation;
    p.stop("action-1");
    // Nothing was received: no empty assistant message may be introduced.
    assert!(!p.commit_partial("action-1", g, ""));
    assert_eq!(roles(p.conversation("action-1").unwrap()), vec!["system", "user"]);
}

#[test]
fn a_failed_turn_cannot_commit_a_partial_answer() {
    // Only a *stop* is allowed to keep partial text: an ordinary failure must roll back so a
    // retry replays the original question instead of continuing from a broken one.
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    let g = p.begin("action-1").unwrap().generation;
    p.fail("action-1", g);
    assert!(!p.commit_partial("action-1", g, "half"));
    assert_eq!(roles(p.conversation("action-1").unwrap()), vec!["system", "user"]);
}

#[test]
fn long_conversations_are_trimmed_but_keep_the_system_prompt() {
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    let g = p.begin("action-1").unwrap().generation;
    p.finish("action-1", g, "first");
    for i in 0..40 {
        let t = p.ask("action-1", &format!("q{i}")).unwrap();
        p.finish("action-1", t.generation, &format!("a{i}"));
    }
    let msgs = p.conversation("action-1").unwrap();
    assert!(
        msgs.len() <= 25,
        "history must stay bounded, got {} messages",
        msgs.len()
    );
    assert_eq!(msgs[0].role, "system", "the system prompt must survive trimming");
    assert_eq!(
        msgs[1].role, "user",
        "the kept tail must start with a user turn (some gateways reject anything else)"
    );
    // The newest exchange is still present.
    assert_eq!(msgs.last().unwrap().content, "a39");
}

#[test]
fn retry_does_not_duplicate_the_selection_text() {
    let mut p = Panels::default();
    p.open("action-1", "sys", "the text");
    let g1 = p.begin("action-1").unwrap().generation;
    p.fail("action-1", g1);

    let t2 = p.begin("action-1").unwrap(); let (g2, msgs) = (t2.generation, t2.messages);
    assert_eq!(roles(&msgs), vec!["system", "user"], "retry must replay the first turn");
    assert_eq!(msgs[1].content, "the text");
    assert_ne!(g1, g2);
}

#[test]
fn failure_pops_only_the_unanswered_question() {
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    let g = p.begin("action-1").unwrap().generation;
    p.finish("action-1", g, "ok");

    let g2 = p.ask("action-1", "second question").unwrap().generation;
    p.fail("action-1", g2);
    assert_eq!(
        roles(p.conversation("action-1").unwrap()),
        vec!["system", "user", "assistant"],
        "the successful turn must survive"
    );
}

#[test]
fn closed_panel_forgets_everything() {
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    p.remove("action-1");
    assert!(p.conversation("action-1").is_none());
    assert!(p.begin("action-1").is_none());
    assert!(p.labels().is_empty());
}

#[test]
fn stray_stop_keeps_the_committed_answer() {
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    let g = p.begin("action-1").unwrap().generation;
    p.finish("action-1", g, "answer");
    // Pressing 停止 after the turn already completed must not roll the answer back.
    p.stop("action-1");
    assert_eq!(
        roles(p.conversation("action-1").unwrap()),
        vec!["system", "user", "assistant"]
    );
}

#[test]
fn stop_cancels_the_in_flight_turn() {
    use std::sync::atomic::Ordering;
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    let turn = p.begin("action-1").unwrap();
    assert!(!turn.cancel.load(Ordering::SeqCst), "a fresh turn is not cancelled");

    // The streaming task holds this same flag; flipping it makes the HTTP read return.
    p.stop("action-1");
    assert!(
        turn.cancel.load(Ordering::SeqCst),
        "stopping must cancel the read, not just suppress its result"
    );
}

#[test]
fn a_second_turn_is_refused_while_one_is_streaming() {
    // Two overlapping turns would snapshot turn_base from a half-finished conversation and
    // produce two consecutive user messages.
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    assert!(p.begin("action-1").is_some());
    assert!(p.begin("action-1").is_none(), "begin must be refused while streaming");
    assert!(p.ask("action-1", "q").is_none(), "ask must be refused while streaming");

    // After a stop the panel accepts a new turn again.
    p.stop("action-1");
    assert!(p.begin("action-1").is_some());
}

#[test]
fn each_new_turn_gets_a_fresh_cancel_flag() {
    use std::sync::atomic::Ordering;
    let mut p = Panels::default();
    p.open("action-1", "sys", "text");
    let first = p.begin("action-1").unwrap();
    p.stop("action-1");
    assert!(first.cancel.load(Ordering::SeqCst));

    let second = p.begin("action-1").unwrap();
    assert!(
        !second.cancel.load(Ordering::SeqCst),
        "a new turn must not inherit the previous cancellation"
    );
}
