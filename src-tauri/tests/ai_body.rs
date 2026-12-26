//! Request-shape regressions for the OpenAI-compatible client.
//!
//! These matter because a wrong parameter is invisible locally but makes every request fail
//! with HTTP 400 at the gateway. The tests compile `ai.rs`'s pure logic through a small shim
//! so they do not need the Tauri runtime or any network.

#[path = "../src/ai_body.rs"]
mod ai_body;

use ai_body::build_request_body;

/// Minimal description of the fields these tests care about.
#[derive(Clone)]
struct P {
    model: &'static str,
    thinking: &'static str,
}

fn provider(model: &'static str, thinking: &'static str) -> P {
    P { model, thinking }
}

fn body(p: &P, level: &str) -> serde_json::Value {
    build_request_body(p.model, p.thinking, level, true)
}

#[test]
fn thinking_off_sends_no_reasoning_parameter_for_plain_models() {
    // A model that does not accept `reasoning_effort` rejects the request with HTTP 400
    // "Unrecognized request argument". Choosing 关闭思考 used to send `reasoning_effort: "none"`
    // to EVERY non-Claude/non-Gemini model, so the setting that was meant to keep things simple
    // broke all requests.
    let p = provider("gpt-4o-mini", "off");
    let b = body(&p, "off");
    assert!(b.get("reasoning_effort").is_none(), "must not send reasoning_effort");
    assert!(b.get("thinking").is_none(), "must not send thinking");
    assert!(b.get("enable_thinking").is_none());
}

#[test]
fn a_provider_without_thinking_support_gets_a_vanilla_body() {
    // Even an explicit level must not leak a thinking parameter to a model that cannot take it.
    let p = provider("llama3.1", "off");
    for level in ["off", "low", "medium", "high"] {
        let b = body(&p, level);
        assert!(b.get("reasoning_effort").is_none(), "level {level} leaked reasoning_effort");
        assert!(b.get("thinking").is_none(), "level {level} leaked thinking");
    }
}

#[test]
fn auto_sends_nothing_extra() {
    let p = provider("deepseek-chat", "on");
    let b = body(&p, "auto");
    assert!(b.get("reasoning_effort").is_none());
    assert!(b.get("thinking").is_none());
    assert_eq!(b["stream"], serde_json::json!(true));
}

#[test]
fn a_capable_model_still_receives_its_level() {
    let p = provider("deepseek-reasoner", "on");
    let b = body(&p, "high");
    assert_eq!(b["reasoning_effort"], serde_json::json!("high"));
    // DeepSeek also understands the explicit enable form.
    assert_eq!(b["thinking"]["type"], serde_json::json!("enabled"));
}

#[test]
fn disabling_a_deepseek_model_uses_its_explicit_off_form() {
    // Here an explicit disable exists, so it is sent instead of omitting everything.
    let p = provider("deepseek-reasoner", "on");
    let b = body(&p, "off");
    assert_eq!(b["thinking"]["type"], serde_json::json!("disabled"));
    assert!(b.get("reasoning_effort").is_none(), "no generic effort param when disabling");
}

#[test]
fn claude_uses_a_thinking_budget() {
    let p = provider("claude-sonnet-4", "on");
    let high = body(&p, "high");
    assert_eq!(high["thinking"]["type"], serde_json::json!("enabled"));
    assert_eq!(high["thinking"]["budget_tokens"], serde_json::json!(4096));
    let off = body(&p, "off");
    assert_eq!(off["thinking"]["type"], serde_json::json!("disabled"));
}

#[test]
fn gemini_nests_thinking_config_where_the_wire_expects_it() {
    // `extra_body` is an OpenAI Python SDK client-side parameter. Sending a literal
    // "extra_body" field over HTTP is ignored, so the level silently had no effect.
    let p = provider("gemini-2.5-pro", "on");
    let b = body(&p, "high");
    assert!(b.get("extra_body").is_none(), "extra_body must not be sent over the wire");
    assert_eq!(b["google"]["thinking_config"]["thinking_budget"], serde_json::json!(8192));
}

#[test]
fn base_fields_are_always_present() {
    let p = provider("m", "auto");
    let b = body(&p, "auto");
    assert_eq!(b["model"], serde_json::json!("m"));
    assert!(b["messages"].as_array().is_some());
}
