//! Static contracts for the renderer.
//!
//! The result window once registered its event listeners with `listen(name, fn)`, which
//! targets `{kind:"Any"}`. Tauri's router matches `Any` unconditionally, so every result
//! window received every other window's stream chunks: with two panels open, the second
//! answer was also appended to the first. Scoping each listener to the current window label
//! fixed it, and this test makes sure a future edit cannot quietly drop the target again.

use std::fs;

fn read(path: &str) -> String {
    fs::read_to_string(path).unwrap_or_else(|e| panic!("cannot read {path}: {e}"))
}

#[test]
fn result_window_listeners_are_scoped_to_their_own_window() {
    let js = read("../ui/action/action.js");

    // The helper must exist and must pass a target.
    assert!(
        js.contains("getCurrentWindow") && js.contains(".label"),
        "action.js must derive its own window label"
    );
    assert!(
        js.contains("target: myLabel"),
        "the listener helper must pass {{ target: myLabel }} so events stay in this window"
    );

    // Every action-* listener has to go through that helper. A bare `listen('action-...')`
    // would be an unscoped, cross-window listener.
    for line in js.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("listen('action") {
            panic!("unscoped listener found (use onOwn instead): {trimmed}");
        }
    }
    assert!(
        js.contains("onOwn('action-chunk'"),
        "the streaming listener must be window-scoped"
    );
}

#[test]
fn header_is_a_deep_drag_region_with_clickable_buttons() {
    let html = read("../ui/action/index.html");
    assert!(
        html.contains(r#"class="head" data-tauri-drag-region="deep""#),
        "the whole header must be draggable; the bare attribute only covered the header's own padding"
    );
    // Buttons inside the header sit within the drag region, so each must opt out explicitly.
    // Only the header is inspected: the footer's buttons are outside the drag region.
    let header: String = html
        .split("<header")
        .nth(1)
        .and_then(|s| s.split("</header>").next())
        .unwrap_or_default()
        .to_string();
    let buttons: Vec<&str> = header.lines().filter(|l| l.contains("<button")).collect();
    for b in &buttons {
        assert!(
            b.contains(r#"data-tauri-drag-region="false""#),
            "header button must opt out of dragging: {}",
            b.trim()
        );
    }
    // An undecorated window has no native title bar, so all three controls must exist.
    for id in ["btn-min", "btn-max", "btn-close"] {
        assert!(
            html.contains(&format!(r#"id="{id}""#)),
            "the header must provide {id}"
        );
    }
    // 复制结果 was removed: it duplicated selecting the text.
    assert!(
        !html.contains("btn-copy"),
        "the result window must not offer a copy button"
    );
}

#[test]
fn settings_does_not_toast_on_every_save() {
    let js = read("../ui/settings.js");
    // Auto-save is silent; a toast after each debounced write was constant visual noise while
    // editing. Failures still notify.
    assert!(
        !js.contains("toast('已保存')"),
        "saving must not pop a confirmation toast"
    );
    assert!(
        js.contains("保存失败"),
        "a failed write must still be reported to the user"
    );
}

#[test]
fn tray_menu_has_no_dead_show_item() {
    let rs = read("src/lib.rs");
    // 「显示悬浮条」 never did anything useful and is gone; the menu is enable/settings/quit.
    assert!(
        !rs.contains("显示悬浮条"),
        "the tray menu must not contain the dead '显示悬浮条' item"
    );
    for id in ["enabled", "settings", "quit"] {
        assert!(
            rs.contains(&format!(r#"MenuItem::with_id(app, "{id}""#)),
            "the tray menu must keep the {id} item"
        );
    }
}

#[test]
fn streaming_renders_markdown_live_and_anchors_at_the_top() {
    let js = read("../ui/action/action.js");
    // Markdown must be parsed while streaming, not only when the turn finishes.
    assert!(
        js.contains("scheduleMarkdownRender"),
        "streaming must schedule a live Markdown render"
    );
    assert!(
        !js.contains("currentAnswer.textContent = currentText"),
        "chunks must not be appended as plain text only"
    );
    // The view must not be pinned to the bottom on every chunk: a reader starts at line 1.
    assert!(
        !js.contains("scrollTop = els.thread.scrollHeight"),
        "the thread must not auto-scroll to the bottom while streaming"
    );
    assert!(
        js.contains("scrollToTurnTop"),
        "a turn must be anchored at the top of the viewport"
    );
    // The caret is a CSS pseudo-element so re-rendering does not destroy it.
    let css = read("../ui/action/action.css");
    assert!(css.contains(".md.streaming"), "the streaming caret must be CSS-driven");
}

#[test]
fn action_name_outranks_model_name_when_narrowing() {
    let css = read("../ui/action/action.css");
    // The action name is the primary label: never shrunk or ellipsized.
    let name = css
        .split(".name {")
        .nth(1)
        .and_then(|s| s.split('}').next())
        .unwrap_or_default();
    assert!(
        name.contains("flex: 0 0 auto"),
        "the action name must not shrink"
    );
    assert!(
        !name.contains("text-overflow: ellipsis"),
        "the action name must never be ellipsized"
    );
    // The model name carries the ellipsis instead.
    let model = css
        .split(".meta .model {")
        .nth(1)
        .and_then(|s| s.split('}').next())
        .unwrap_or_default();
    assert!(
        model.contains("text-overflow: ellipsis"),
        "the model name is the part that gets ellipsized"
    );
}

#[test]
fn success_toast_does_not_echo_the_probe_reply() {
    let js = read("../ui/settings.js");
    assert!(
        !js.contains("'连接成功：'"),
        "a successful connection must not append the model's 'ok' reply"
    );
    assert!(js.contains("'连接成功'"), "the success message must be plain");
}

#[test]
fn ui_theme_follows_the_backdrop_so_dark_mode_gets_light_text() {
    let rs = read("src/lib.rs");
    assert!(
        rs.contains("fn resolve_ui_theme"),
        "the theme must be resolved from a single source of truth"
    );
    // material_dark must take precedence; otherwise a dark backdrop keeps black text.
    let body = rs
        .split("fn resolve_ui_theme")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        body.contains("\"dark\" => \"dark\""),
        "an explicitly dark backdrop must force the dark (light-text) theme"
    );
}

#[test]
fn dark_mode_follows_the_system_when_the_material_does() {
    let rs = read("src/lib.rs");
    let body = rs
        .split("fn resolve_ui_theme")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    // With "auto" the OS decides; falling back to the manual `theme` is what produced a dark
    // backdrop with black text.
    assert!(
        body.contains("window_theme_is_dark"),
        "the auto branch must consult the system theme, not the manual theme setting"
    );
    assert!(
        rs.contains("fn window_theme_is_dark"),
        "the system theme must be read from Windows"
    );
    // Already-open windows have to react when the OS switches.
    assert!(
        rs.contains("WindowEvent::ThemeChanged"),
        "an open window must repaint when the system theme changes"
    );
    assert!(
        read("../ui/action/action.js").contains("onOwn('ui-theme'"),
        "the result window must handle the live theme event"
    );
}

#[test]
fn unusable_providers_are_visible_not_silently_skipped() {
    let js = read("../ui/settings.js");
    // Selection skips providers missing an endpoint or model; the UI must say so, otherwise
    // the user sees several cards while every action uses the first one.
    assert!(
        js.contains("缺少地址或模型"),
        "an incomplete provider must be labelled"
    );
    // A newly added provider becomes the default so it takes effect without a second step.
    assert!(
        js.contains("patch.defaultProviderId = id"),
        "adding a provider must make it the default when none is set"
    );
}

#[test]
fn switching_theme_live_repaints_open_windows() {
    let rs = read("src/lib.rs");

    // Changing the theme in settings must push the resolved appearance to every floating
    // window. Without this the native backdrop changed while the webviews kept their old text
    // colours — the "background changes, text does not" bug.
    let setter = rs
        .split("async fn settings_set")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        setter.contains(r#""ui-theme""#),
        "settings_set must notify windows that the theme changed"
    );
    assert!(
        setter.contains("appearance"),
        "settings_set must send theme + material + opacity together"
    );

    // The toolbar's own state must report the RESOLVED theme, not the raw setting, or it
    // paints text in a colour that disagrees with the backdrop the native layer applied.
    let state = rs
        .split("fn toolbar_get_state")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        state.contains("resolve_ui_theme"),
        "toolbar_get_state must return the resolved theme"
    );

    // Both webviews must apply the live payload.
    assert!(
        read("../ui/action/action.js").contains("function paintAppearance"),
        "the result window needs a shared appearance painter"
    );
    assert!(
        read("../ui/toolbar/toolbar.js").contains("onOwn('ui-theme'")
            || read("../ui/toolbar/toolbar.js").contains("listen('ui-theme'"),
        "the toolbar must react to the live theme event"
    );
}
