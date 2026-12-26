//! The request-body rules, kept free of Tauri and reqwest so they can be tested directly.
//!
//! A wrong parameter here is invisible locally but makes every request fail with HTTP 400 at
//! the gateway, so these rules are the ones worth pinning.

use serde_json::{json, Value};

/// Does this model accept thinking parameters?
///
/// `capability` is the provider's 「思考能力」 setting: "auto" | "on" | "off".
pub fn supports_thinking(model: &str, capability: &str) -> bool {
    match capability {
        "off" => false,
        "on" => true,
        _ => {
            let m = model.to_lowercase();
            [
                "deepseek", "reasoner", "thinking", "qwen", "qwq", "glm", "kimi", "moonshot", "claude",
                "gemini", "magistral", "gpt-oss", "o1", "o3", "o4",
            ]
            .iter()
            .any(|k| m.contains(k))
        }
    }
}

/// Build the JSON request body for a chat completion.
///
/// Two rules keep plain OpenAI-compatible endpoints working:
///
/// * When the model is not thinking-capable, no thinking parameter is sent at all. Sending
///   `reasoning_effort` to a model that does not accept it is rejected with HTTP 400
///   (`Unrecognized request argument`) by many gateways — choosing 「关闭思考」 used to break
///   every request for such models.
/// * `"off"` maps to an explicit disable form only for families known to accept one. For the
///   generic case the parameter is simply omitted, which is what actually disables it on older
///   models where `"none"` is not a valid value.
pub fn build_request_body(model: &str, thinking_capability: &str, level: &str, stream: bool) -> Value {
    let mut body = json!({
        "model": model,
        "messages": [{ "role": "user", "content": "x" }],
        "stream": stream
    });

    if level.is_empty() || level == "auto" || !supports_thinking(model, thinking_capability) {
        return body;
    }
    let m = model.to_lowercase();
    let disabled = level == "off";

    if m.contains("claude") || m.contains("anthropic") {
        body["thinking"] = if disabled {
            json!({ "type": "disabled" })
        } else {
            json!({ "type": "enabled", "budget_tokens": if level == "high" { 4096 } else if level == "low" { 1024 } else { 2048 } })
        };
    } else if m.contains("gemini") {
        // `extra_body` is an OpenAI Python SDK client-side parameter that the SDK flattens into
        // the request. A literal "extra_body" field over HTTP is ignored, so the level silently
        // had no effect. The wire format nests it under "google".
        body["google"] = json!({
            "thinking_config": { "thinking_budget": if disabled { 0 } else if level == "high" { 8192 } else { 2048 } }
        });
    } else {
        if !disabled {
            body["reasoning_effort"] = json!(level);
        }
        if m.contains("qwen") || m.contains("qwq") {
            body["enable_thinking"] = json!(!disabled);
        }
        if m.contains("deepseek") {
            body["thinking"] = json!(if disabled { json!({"type":"disabled"}) } else { json!({"type":"enabled"}) });
        }
    }
    body
}
