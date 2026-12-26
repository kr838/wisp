//! AI provider client (OpenAI-compatible) with thinking-level control.

use futures_util::StreamExt;
use serde_json::{json, Value};

use crate::store::Provider;

/// Preset instructions. These are the *initial* content of each action's prompt field —
/// the user edits them like any other prompt, and `store` migrates old installs to this
/// shape so the action editor needs no type selector.
pub const PRESET_TRANSLATE: &str = "你是一个专业翻译引擎。将用户提供的文本翻译出来：原文是中文则译成英文，其他语言则译成简体中文。只输出译文本身，不要添加解释、引号或前后缀。";
pub const PRESET_SUMMARIZE: &str =
    "你是一个内容摘要助手。用简体中文简要总结用户提供的文本的核心要点，使用简短的要点列表（最多 5 条）。只输出总结内容本身。";
pub const PRESET_EXPLAIN: &str =
    "你是一个知识讲解助手。用简体中文通俗易懂地解释用户提供的文本（术语、代码或概念），必要时给出例子。只输出解释内容本身。";
pub const PRESET_REWRITE: &str =
    "你是一个文字润色助手。在不改变原意的前提下润色用户提供的文本，使其更通顺、专业、简洁。只输出改写后的文本本身。";

/// Instructions for the legacy built-in ids, used by the store migration.
pub fn builtin_prompt(builtin: &str) -> &'static str {
    match builtin {
        "translate" => PRESET_TRANSLATE,
        "summarize" => PRESET_SUMMARIZE,
        "explain" => PRESET_EXPLAIN,
        "rewrite" => PRESET_REWRITE,
        _ => "",
    }
}

/// The system prompt for an action: its own prompt text, with a neutral fallback when the
/// user left it empty.
pub fn system_prompt(prompt: &str) -> String {
    let p = prompt.trim();
    if p.is_empty() {
        "你是文本处理助手。按用户的要求处理文本，只输出处理结果。".to_string()
    } else {
        p.to_string()
    }
}

fn endpoint(api_base: &str) -> String {
    let base = api_base.trim().trim_end_matches('/');
    if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    }
}

/// Resolve the effective level: per-action override > provider level > global.
pub fn resolve_level(provider: &Provider, action_level: Option<&str>, global_level: &str) -> String {
    if let Some(l) = action_level {
        if l != "inherit" && !l.is_empty() {
            return l.to_string();
        }
    }
    if let Some(l) = provider.thinking_level.as_deref() {
        if !l.is_empty() && l != "auto" {
            return l.to_string();
        }
    }
    global_level.to_string()
}

pub fn supports_thinking(provider: &Provider) -> bool {
    crate::ai_body::supports_thinking(&provider.model, &provider.thinking)
}

/// Build the request headers for a provider.
///
/// Beyond the bearer token, gateways may require identification headers:
///   - OpenCode Go/Zen rejects requests without `x-opencode-session` (HTTP 400
///     `MissingSessionID`); Cherry Studio fills it from the conversation id, and a stable
///     per-install value serves the same purpose here.
///   - A descriptive User-Agent is requested by OpenCode and is good practice generally.
///
/// User-supplied headers REPLACE the defaults, case-insensitively. `RequestBuilder::header`
/// appends, so a user who configured their own `Authorization` (a non-Bearer gateway) used to
/// send two competing values and be rejected — the override silently did not work.
fn apply_headers(mut req: reqwest::RequestBuilder, provider: &Provider) -> reqwest::RequestBuilder {
    let mut headers = reqwest::header::HeaderMap::new();
    if let Ok(value) = reqwest::header::HeaderValue::from_str(concat!("Wisp/", env!("CARGO_PKG_VERSION"))) {
        headers.insert(reqwest::header::USER_AGENT, value);
    }
    let key = provider.api_key.trim();
    if !key.is_empty() {
        if let Ok(value) = reqwest::header::HeaderValue::from_str(&format!("Bearer {key}")) {
            headers.insert(reqwest::header::AUTHORIZATION, value);
        }
    }

    let mut has_session = false;
    for h in &provider.headers {
        let name = h.name.trim();
        if name.is_empty() {
            continue;
        }
        let Ok(name) = reqwest::header::HeaderName::from_bytes(name.as_bytes()) else {
            // An invalid header name used to be passed straight to reqwest, which turned the
            // whole request into a builder error the user saw as a generic failure.
            crate::dlogf!("[ai] ignoring invalid header name {:?}", h.name);
            continue;
        };
        if name == reqwest::header::HeaderName::from_static("x-opencode-session") {
            has_session = true;
        }
        let Ok(value) = reqwest::header::HeaderValue::from_str(&h.value) else {
            crate::dlogf!("[ai] ignoring header {:?} with a non-ASCII/invalid value", h.name);
            continue;
        };
        // `insert` replaces any default with the same name, so user values win.
        headers.insert(name, value);
    }

    // Auto-fill the OpenCode session header when the endpoint is OpenCode and the user has
    // not supplied their own.
    if !has_session && provider.api_base.to_lowercase().contains("opencode.ai") {
        let sid = crate::store::load().session_id;
        if let Ok(value) = reqwest::header::HeaderValue::from_str(&sid) {
            headers.insert(reqwest::header::HeaderName::from_static("x-opencode-session"), value);
        }
    }
    req = req.headers(headers);
    req
}

/// One message in a conversation.
///
/// Follow-up questions need the whole history, so requests are built from a message list
/// rather than a fixed (system, user) pair. The definition lives in `chat.rs` so the panel
/// state machine can be tested without this module's HTTP client.
pub use crate::chat::ChatMessage;

/// Build the full request body: the caller's messages plus the thinking parameters decided by
/// `ai_body::build_request_body` (which owns those rules and is unit-tested separately).
pub fn build_body(provider: &Provider, messages: &[ChatMessage], level: &str, stream: bool) -> Value {
    let mut body = crate::ai_body::build_request_body(
        &provider.model,
        &provider.thinking,
        level,
        stream,
    );
    body["messages"] = json!(
        messages
            .iter()
            .map(|m| json!({ "role": m.role, "content": m.content }))
            .collect::<Vec<_>>()
    );
    if let Some(t) = provider.temperature {
        if !t.is_nan() {
            body["temperature"] = json!(t);
        }
    }
    if let Some(m) = provider.max_tokens {
        if m > 0 {
            body["max_tokens"] = json!(m);
        }
    }
    body
}

pub struct StreamResult {
    pub text: String,
    pub reasoning: String,
    /// The provider stopped at the token limit. The answer on screen is incomplete, which the
    /// UI has to say out loud — a silently truncated reply reads like a finished one.
    pub truncated: bool,
}

fn extract_delta(v: &Value) -> String {
    let Some(choice) = v.get("choices").and_then(|c| c.get(0)) else {
        return String::new();
    };
    if let Some(s) = choice.get("delta").and_then(|d| d.get("content")).and_then(|c| c.as_str()) {
        return s.to_string();
    }
    if let Some(arr) = choice.get("delta").and_then(|d| d.get("content")).and_then(|c| c.as_array()) {
        return arr
            .iter()
            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join("");
    }
    if let Some(s) = choice.get("message").and_then(|m| m.get("content")).and_then(|c| c.as_str()) {
        return s.to_string();
    }
    String::new()
}

fn extract_reasoning(v: &Value) -> String {
    let Some(choice) = v.get("choices").and_then(|c| c.get(0)) else {
        return String::new();
    };
    let d = choice.get("delta").or_else(|| choice.get("message"));
    let Some(d) = d else { return String::new() };
    for key in ["reasoning_content", "reasoning", "thinking"] {
        if let Some(s) = d.get(key).and_then(|x| x.as_str()) {
            return s.to_string();
        }
    }
    // OpenRouter (and gateways that mirror it) send reasoning as a structured array instead of
    // a plain string. Without this the thinking fold stayed empty for those providers even
    // though the model was reasoning.
    if let Some(arr) = d.get("reasoning_details").and_then(|x| x.as_array()) {
        let joined = arr
            .iter()
            .filter_map(|p| {
                p.get("text")
                    .or_else(|| p.get("thinking"))
                    .or_else(|| p.get("summary"))
                    .and_then(|t| t.as_str())
            })
            .collect::<Vec<_>>()
            .join("");
        if !joined.is_empty() {
            return joined;
        }
    }
    if let Some(arr) = d.get("content").and_then(|c| c.as_array()) {
        return arr
            .iter()
            .filter(|p| {
                matches!(p.get("type").and_then(|t| t.as_str()), Some("thinking") | Some("reasoning"))
            })
            .filter_map(|p| {
                p.get("thinking")
                    .or_else(|| p.get("text"))
                    .and_then(|t| t.as_str())
            })
            .collect::<Vec<_>>()
            .join("");
    }
    String::new()
}

/// Why the model stopped generating, when the provider says so.
///
/// `"length"` means the answer was cut off by the token limit. The UI showed a truncated
/// answer as if it were complete, which is exactly the case a user cannot notice.
fn finish_reason(v: &Value) -> Option<&str> {
    v.get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("finish_reason"))
        .and_then(|r| r.as_str())
}

/// Incremental SSE line splitter and small text helpers.
///
/// They live in `sse.rs` so an integration test can exercise them without the Tauri runtime
/// (see `tests/sse.rs`).
pub use crate::sse::{truncate_chars, SseBuffer};

/// What one parsed SSE payload contributes.
#[derive(Debug)]
enum SseEvent {
    /// Nothing to add (keep-alive, empty line).
    Empty,
    /// Final marker — the stream must stop reading.
    Done,
    Delta {
        text: String,
        reasoning: String,
        /// `"length"` when the provider cut the answer off at the token limit.
        truncated: bool,
    },
}

/// Parse one SSE `data:` payload.
fn parse_sse_data(data: &str) -> Result<SseEvent, String> {
    let data = data.trim();
    if data.is_empty() {
        return Ok(SseEvent::Empty);
    }
    if data == "[DONE]" {
        return Ok(SseEvent::Done);
    }
    let Ok(v) = serde_json::from_str::<Value>(data) else {
        // A truncated or non-JSON payload. Ignoring it silently used to be indistinguishable
        // from "the answer ended here", so a cut-off reply was committed as complete.
        return Err(format!("无法解析的流数据：{}", truncate_chars(data, 120)));
    };
    if let Some(err) = v.get("error") {
        let msg = err
            .get("message")
            .and_then(|m| m.as_str())
            .or_else(|| err.as_str())
            .unwrap_or("模型返回错误");
        return Err(msg.to_string());
    }
    Ok(SseEvent::Delta {
        text: extract_delta(&v),
        reasoning: extract_reasoning(&v),
        truncated: finish_reason(&v) == Some("length"),
    })
}

/// Shared HTTP client.
///
/// `Client::new()` has NO timeouts at all: a gateway that accepts the connection and then
/// stalls left `stream.next()` pending forever, so the panel sat on "正在生成…" with no way
/// out. Connect and read timeouts bound that without capping total generation time (a long
/// answer is many reads, each of which arrives promptly).
fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .read_timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {e}"))
}

/// Extract the answer from a NON-stream response body.
///
/// Some gateways ignore `stream: true` and answer with a single JSON object. The stream parser
/// finds no `data:` line in that case, produced an empty answer, and the UI said 「模型没有返回
/// 内容」 while the body actually contained a perfectly good reply (or an informative error).
fn extract_non_stream(text: &str) -> Result<StreamResult, String> {
    let Ok(v) = serde_json::from_str::<Value>(text) else {
        return Err(format!("服务端未返回流式数据：{}", truncate_chars(text, 300)));
    };
    if let Some(err) = v.get("error") {
        let msg = err
            .get("message")
            .and_then(|m| m.as_str())
            .or_else(|| err.as_str())
            .unwrap_or("模型返回错误");
        return Err(msg.to_string());
    }
    let body = extract_delta(&v);
    if body.is_empty() {
        return Err(format!("模型没有返回内容：{}", truncate_chars(text, 300)));
    }
    Ok(StreamResult {
        text: body,
        reasoning: extract_reasoning(&v),
        truncated: finish_reason(&v) == Some("length"),
    })
}

/// Stream a completion. `on_chunk` receives answer text, `on_reasoning` thinking text.
///
/// `cancel` is polled around every read: when the user presses 停止 the flag flips and this
/// task returns immediately, dropping the response body and closing the connection. Without
/// it, stopping only suppressed the result — the request kept downloading and kept emitting
/// chunks, so the "stopped" answer visibly grew on screen.
pub async fn chat_stream<F, R>(
    provider: &Provider,
    messages: &[ChatMessage],
    level: &str,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    mut on_chunk: F,
    mut on_reasoning: R,
) -> Result<StreamResult, String>
where
    F: FnMut(&str),
    R: FnMut(&str),
{
    let is_cancelled = || {
        cancel
            .as_ref()
            .map(|c| c.load(std::sync::atomic::Ordering::SeqCst))
            .unwrap_or(false)
    };
    if provider.model.trim().is_empty() {
        return Err("未配置模型".into());
    }
    if provider.api_base.trim().is_empty() {
        return Err("API 地址为空".into());
    }
    let url = endpoint(&provider.api_base);
    let body = build_body(provider, messages, level, true);

    let client = http_client()?;
    let req = apply_headers(client.post(&url).json(&body), provider);
    let res = req.send().await.map_err(|e| describe_send_error(&e))?;
    if !res.status().is_success() {
        let status = res.status();
        let detail = res.text().await.unwrap_or_default();
        let detail = truncate_chars(&detail, 400);
        return Err(format!("HTTP {status}: {detail}"));
    }

    // A gateway that ignored `stream: true` answers with ordinary JSON. Detect it from the
    // content type and from the body itself (some proxies mislabel it).
    let is_sse = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.to_ascii_lowercase().contains("text/event-stream"))
        .unwrap_or(false);

    let mut out = StreamResult {
        text: String::new(),
        reasoning: String::new(),
        truncated: false,
    };

    if !is_sse {
        // A gateway that ignores `stream: true` answers with one JSON body. It has to honour the
        // cancel flag too: without this a stop during a slow non-streaming reply still delivered
        // the whole answer into a window the user had already cancelled, and the caller dropped
        // it silently (generation had moved on), so the text was lost from the history as well.
        let text = res.text().await.map_err(|e| format!("读取响应失败: {e}"))?;
        let parsed = extract_non_stream(&text)?;
        if is_cancelled() {
            return Ok(StreamResult {
                text: String::new(),
                reasoning: parsed.reasoning,
                truncated: false,
            });
        }
        if !parsed.reasoning.is_empty() {
            on_reasoning(&parsed.reasoning);
        }
        on_chunk(&parsed.text);
        return Ok(parsed);
    }

    let mut stream = res.bytes_stream();
    let mut sse = SseBuffer::default();
    // Handle one `data:` line. Returns Ok(true) when the stream says it is finished.
    let mut handle_line = |line: String, out: &mut StreamResult| -> Result<bool, String> {
        let Some(data) = line.strip_prefix("data:") else { return Ok(false) };
        match parse_sse_data(data)? {
            // Stop reading as soon as the server says it is finished. Previously `[DONE]`
            // was merely skipped, so a gateway that keeps the connection alive after it
            // meant `action-done` never fired and the turn hung forever.
            SseEvent::Done => Ok(true),
            SseEvent::Empty => Ok(false),
            SseEvent::Delta { text, reasoning, truncated } => {
                if is_cancelled() {
                    return Err("已停止".into());
                }
                if truncated {
                    out.truncated = true;
                }
                if !reasoning.is_empty() {
                    out.reasoning.push_str(&reasoning);
                    on_reasoning(&reasoning);
                }
                if !text.is_empty() {
                    out.text.push_str(&text);
                    on_chunk(&text);
                }
                Ok(false)
            }
        }
    };
    loop {
        if is_cancelled() {
            // Dropping `stream` here closes the connection.
            return Err("已停止".into());
        }
        // Race the next read against a short cancellation poll so 停止 takes effect even while
        // the server is silent (a plain `stream.next().await` would wait for the read timeout).
        let tick = tokio::time::sleep(std::time::Duration::from_millis(120));
        tokio::pin!(tick);
        let next = tokio::select! {
            biased;
            _ = tick => continue,
            item = stream.next() => item,
        };
        let Some(chunk) = next else { break };
        let bytes = chunk.map_err(|e| format!("流读取失败: {e}"))?;
        // Only complete lines come back here. Calling `finish()` on every chunk used to flush
        // a half-received line as if it were whole, so any response whose JSON was split
        // across two network reads failed with 「无法解析的流数据」.
        for line in sse.push(&bytes) {
            if handle_line(line, &mut out)? {
                return finish_stream(out);
            }
        }
    }
    // End of stream: flush a final line that arrived without a trailing newline.
    if let Some(last) = sse.finish() {
        if handle_line(last, &mut out)? {
            return finish_stream(out);
        }
    }
    finish_stream(out)
}

/// Final validation shared by both exit paths of the read loop.
fn finish_stream(out: StreamResult) -> Result<StreamResult, String> {
    if out.text.trim().is_empty() && out.reasoning.trim().is_empty() {
        return Err("模型没有返回内容".into());
    }
    Ok(out)
}

/// Turn a reqwest send error into something a user can act on.
fn describe_send_error(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        return format!("请求超时：{}", truncate_chars(&e.to_string(), 160));
    }
    if e.is_connect() {
        return format!("无法连接（检查地址/代理/网络）：{}", truncate_chars(&e.to_string(), 160));
    }
    format!("请求失败: {e}")
}

/// One tiny non-streaming request to validate connectivity.
///
/// Uses the same client configuration and the same validation as `chat_stream`, so a provider
/// that passes this test really can serve requests. It also gets a total timeout: without one
/// the 测试 button stayed disabled forever on a stalled gateway.
pub async fn test_provider(provider: &Provider) -> (bool, String) {
    if provider.api_base.trim().is_empty() {
        return (false, "API 地址为空".into());
    }
    if provider.model.trim().is_empty() {
        return (false, "模型名称为空".into());
    }
    let url = endpoint(&provider.api_base);
    let body = build_body(
        provider,
        &[ChatMessage::system("Reply with the single word: ok"), ChatMessage::user("ping")],
        "off",
        false,
    );
    let Ok(client) = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(45))
        .build()
    else {
        return (false, "初始化网络客户端失败".into());
    };
    let req = apply_headers(client.post(&url).json(&body), provider);
    match req.send().await {
        Ok(res) => {
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            if !status.is_success() {
                return (false, format!("HTTP {status}: {}", truncate_chars(&text, 300)));
            }
            let v: Value = serde_json::from_str(&text).unwrap_or(json!({}));
            let msg = extract_delta(&v);
            let msg = if msg.is_empty() { "(空响应，但连接成功)".to_string() } else { msg };
            (true, truncate_chars(&msg, 60))
        }
        Err(e) => (false, format!("{e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_error_payload_surfaces_message() {
        let e = parse_sse_data("{\"error\":{\"message\":\"boom\"}}").unwrap_err();
        assert_eq!(e, "boom");
    }
}
