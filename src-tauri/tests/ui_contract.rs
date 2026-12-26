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
    //
    // The send was factored out into `broadcast_appearance`, so the assertion follows the call
    // rather than looking for the literal event name inside `settings_set`. The broadcast itself
    // has to reach the toolbar, the result panels AND the settings window: the settings window
    // registered a listener but was never sent the event, which left it on the old colours while
    // the other surfaces switched.
    let broadcast = rs
        .split("fn broadcast_appearance")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        broadcast.contains(r#""ui-theme""#),
        "the broadcast helper must send ui-theme"
    );
    assert!(
        broadcast.contains(r#""toolbar""#),
        "the toolbar must receive the appearance"
    );
    assert!(
        broadcast.contains(r#""settings""#),
        "the settings window must receive the appearance too, or it stays on the old colours"
    );
    assert!(
        broadcast.contains("action-"),
        "every open result panel must receive the appearance"
    );
    let setter = rs
        .split("async fn settings_set")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        setter.contains("broadcast_appearance"),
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

#[test]
fn model_markdown_is_sanitized_before_it_reaches_the_dom() {
    // `marked` v15 does not sanitize: it returns HTML verbatim. Assigning that to innerHTML gave
    // any model (or prompt-injected page) code execution in a window that exposes
    // `window.__TAURI__.core.invoke`. Parsing must go through the whitelist rebuild instead.
    let js = read("../ui/action/action.js");
    assert!(
        js.contains("function sanitizeNode"),
        "the result window must sanitize parsed Markdown"
    );
    assert!(
        js.contains("ALLOWED_TAGS") && js.contains("DROP_TAGS"),
        "the sanitizer must define both an allow list and a drop list"
    );
    assert!(
        !js.contains("el.innerHTML = window.marked.parse"),
        "raw marked output must never be assigned to innerHTML"
    );
    // Nothing may be connected to the live document before it has been sanitized.
    assert!(
        js.contains("DOMParser"),
        "the HTML must be parsed into an inert document first"
    );
    // Handlers and styles are the dangerous attributes; both must be filtered by omission.
    assert!(
        js.contains("ALLOWED_ATTRS") && js.contains("if (!allowed.includes(name)) continue"),
        "attributes must be filtered by an allow list, not a deny list"
    );
}

#[test]
fn provider_snapshot_never_reaches_the_renderer() {
    // PendingAction carries the whole Provider, API key included. Only `hasProvider` may be
    // serialized into the window: the page renders model output and must not be able to read
    // credentials.
    let rs = read("src/lib.rs");
    let decl = rs
        .split("struct PendingAction")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        decl.contains("skip_serializing"),
        "the provider field must be skipped when serializing to the webview"
    );
    assert!(
        decl.contains("has_provider"),
        "the page needs a boolean instead of the provider object"
    );
    let js = read("../ui/action/action.js");
    assert!(
        js.contains("ctx.hasProvider"),
        "the result window must use the boolean, not the provider object"
    );
}

#[test]
fn hook_callback_does_no_cross_process_queries() {
    // Windows removes a WH_MOUSE_LL hook whose callback exceeds LowLevelHooksTimeout (~300 ms)
    // and reports nothing. WindowFromPoint / GetWindowRect / GetCursorInfo are cross-process
    // window-manager queries that block while the target app is hung, so they must not run in
    // the callback — that was the "selection stops working, only a restart fixes it" bug.
    let cpp = fs::read_to_string("../native/shim.cpp").expect("shim.cpp");
    let proc = cpp
        .split("static LRESULT CALLBACK MouseProc")
        .nth(1)
        .and_then(|s| s.split("static LRESULT CALLBACK KeyboardProc").next())
        .unwrap_or_default();
    // Strip comments: the explanation of this rule names the very calls it forbids.
    let code: String = proc
        .lines()
        .filter(|l| {
            let t = l.trim_start();
            !t.starts_with("//") && !t.starts_with("/*") && !t.starts_with('*')
        })
        .collect::<Vec<_>>()
        .join("
");
    for banned in ["WindowFromPoint", "GetWindowRect", "GetCursorInfo", "GetForegroundWindow"] {
        assert!(
            !code.contains(banned),
            "MouseProc must not call {banned}(): it can block past the hook timeout"
        );
    }
    // The expensive context is built on the dispatch thread instead.
    let handle = cpp
        .split("void HandleMouse(const MouseCtx& m)")
        .nth(1)
        .and_then(|s| s.split("void EnableDpiAwareness").next())
        .unwrap_or_default();
    assert!(
        handle.contains("WindowFromPoint"),
        "HandleMouse must build the mouse context itself"
    );
}

#[test]
fn a_wedged_retrieval_cannot_disable_selection_forever() {
    // `busy_` used to stay true until the stuck COM call returned — which may be never — and
    // every later gesture was dropped. The watchdog must reopen the gate itself.
    let cpp = fs::read_to_string("../native/shim.cpp").expect("shim.cpp");
    let wd = cpp
        .split("void Watchdog()")
        .nth(1)
        .and_then(|s| s.split("bool TimedOut()").next())
        .unwrap_or_default();
    assert!(
        wd.contains("busy_.store(false)"),
        "the watchdog must clear busy_ so later selections are accepted"
    );
    assert!(
        wd.contains("respawnPending_"),
        "a permanently wedged provider must trigger a worker respawn"
    );
    assert!(
        cpp.contains("bool Recover()"),
        "the worker must be replaceable without restarting the app"
    );
    // Recovery must not join the stuck thread: that would block on the call being fixed.
    let rec = cpp
        .split("bool Recover()")
        .nth(1)
        .and_then(|s| s.split("void Health(").next())
        .unwrap_or_default();
    assert!(
        rec.contains("detach()"),
        "the wedged thread must be detached, not joined"
    );
}

#[test]
fn hooks_are_reinstalled_on_the_thread_that_pumps_them() {
    // A low-level hook delivers callbacks to the message queue of the thread that installed it.
    // Installing from the dispatch thread (no message loop) produced a registered hook that
    // never fired — strictly worse than the bug being fixed.
    let cpp = fs::read_to_string("../native/shim.cpp").expect("shim.cpp");
    let check = cpp
        .split("void CheckHooks()")
        .nth(1)
        .and_then(|s| s.split("static LRESULT CALLBACK MouseProc").next())
        .unwrap_or_default();
    assert!(
        !check.contains("InstallHooks()"),
        "CheckHooks must not install hooks from the dispatch thread"
    );
    assert!(
        check.contains("SetEvent(reinstallEvent_)"),
        "CheckHooks must ask the hook thread to reinstall"
    );
    // The hook thread waits on that event and does the install itself.
    let hook = cpp
        .split("void HookThreadProc()")
        .nth(1)
        .and_then(|s| s.split("void InstallHooks()").next())
        .unwrap_or_default();
    assert!(
        hook.contains("InstallHooks()"),
        "the hook thread must perform the reinstall"
    );
}

#[test]
fn a_lost_backdrop_is_detected_not_assumed() {
    // window_vibrancy discards DwmSetWindowAttribute's result and only reports whether the
    // PLATFORM supports the effect, so its Ok cannot tell whether this window has a backdrop.
    // Trusting it made the lock-screen fallback dead code, so the state must be read back.
    let rs = fs::read_to_string("src/lib.rs").expect("lib.rs");
    assert!(
        rs.contains("DwmGetWindowAttribute"),
        "the backdrop state must be queried, not inferred from the setter's return value"
    );
    assert!(
        rs.contains("DWMWA_SYSTEMBACKDROP_TYPE: u32 = 38"),
        "the query must read the system backdrop attribute"
    );
    // Windows 10 has no such attribute; that must not be reported as a lost backdrop.
    let f = rs
        .split("fn dwm_backdrop_present")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        f.contains("None"),
        "an unqueryable attribute must return None, not 'missing'"
    );
    // The page only paints its own surface when the backend says the backdrop is gone.
    let js = fs::read_to_string("../ui/action/action.js").expect("action.js");
    assert!(
        js.contains("data-no-material"),
        "the page needs a fallback surface for a lost backdrop"
    );
    let css = fs::read_to_string("../ui/action/action.css").expect("action.css");
    assert!(
        css.contains(":root[data-no-material] body"),
        "the fallback surface must paint an opaque background"
    );
    // The page paints the tint itself. Painting `transparent` meant the 不透明度 slider did
    // nothing and a lost backdrop was literally see-through — the black-on-black repro.
    let body = css
        .split("html, body {")
        .nth(1)
        .and_then(|s| s.split('}').next())
        .unwrap_or_default();
    assert!(
        body.contains("background: var(--bg)"),
        "the page must paint the tint instead of staying fully transparent"
    );
    assert!(
        !body.contains("background: transparent"),
        "a transparent page has no surface of its own when the backdrop is lost"
    );
    // `--bg` has to be opaque when the backdrop is confirmed missing, not merely tinted.
    assert!(
        css.contains("--bg-solid"),
        "a solid fallback colour is needed for the no-backdrop case"
    );
}

#[test]
fn math_is_rendered_with_katex_and_kept_safe() {
    let js = read("../ui/action/action.js");
    let html = read("../ui/action/index.html");

    // KaTeX must be vendored and loaded, or formulas stay literal text. A CDN reference would
    // break on a locked-down network, so it has to be a local path.
    assert!(
        html.contains(r#"src="katex/katex.min.js""#),
        "the result window must load the vendored KaTeX engine"
    );
    assert!(
        html.contains(r#"href="katex/katex.min.css""#),
        "KaTeX styles and fonts must be loaded"
    );
    assert!(
        !html.contains("cdn.jsdelivr.net") && !html.contains("unpkg.com"),
        "no CDN: the app must render formulas offline"
    );

    // Formulas are extracted BEFORE Markdown runs. LaTeX uses `_`, `*` and `\`, which Markdown
    // treats as syntax — letting `marked` see a formula first mangles it.
    let rm = js
        .split("function renderMarkdown")
        .nth(1)
        .and_then(|s| s.split("// One delegated handler").next())
        .unwrap_or_default();
    assert!(
        rm.contains("extractMath(text)"),
        "formulas must be pulled out of the text before Markdown parsing"
    );
    let ex = js
        .split("function extractMath")
        .nth(1)
        .and_then(|s| s.split("function markPendingMath").next())
        .unwrap_or_default();
    assert!(
        ex.contains(r"\$\$"),
        "display math ($$…$$) must be recognised"
    );
    assert!(
        ex.contains("display: true") && ex.contains("display: false"),
        "both display and inline math must be supported"
    );

    // Sanitizing must not destroy MathML: `createElement` would drop the namespace, so the
    // subtree is imported instead, and MATH must not be in the drop list.
    assert!(
        js.contains("http://www.w3.org/1998/Math/MathML"),
        "MathML must be preserved with its namespace"
    );
    assert!(
        js.contains("importNode"),
        "MathML subtrees must be imported, not rebuilt with createElement"
    );
    let drop = js
        .split("const DROP_TAGS = new Set([")
        .nth(1)
        .and_then(|s| s.split("])").next())
        .unwrap_or_default();
    assert!(
        !drop.contains("'MATH'"),
        "MATH must not be dropped now that KaTeX output is expected"
    );
    // SVG is not blanket-allowed either: KaTeX draws a delimiter taller than one glyph as an
    // inline <svg><path>, so dropping it removed the brackets from every tall matrix while the
    // grid stayed — a silent failure. It is admitted only when it sits inside `.katex`, which
    // keeps the `<svg><script>` / `onload` namespace-confusion vector closed.
    assert!(
        !drop.contains("'SVG'"),
        "SVG must not be in DROP_TAGS: KaTeX needs it for stretchy delimiters"
    );
    assert!(
        js.contains("http://www.w3.org/2000/svg"),
        "the SVG namespace must be recognised and preserved"
    );
    assert!(
        js.contains("function sanitizeForeignInPlace"),
        "SVG subtrees need their own in-place sanitizer (createElement loses the namespace)"
    );
    let svg_attrs = js
        .split("SVG: [")
        .nth(1)
        .and_then(|s| s.split("]").next())
        .unwrap_or_default();
    // Attribute names are compared lower-cased, so the camelCase spellings would never match —
    // that silently dropped `viewBox`, leaving a correctly sized box painting nothing.
    assert!(
        svg_attrs.contains("viewbox") && !svg_attrs.contains("viewBox"),
        "SVG attributes must be listed lower-cased to match the comparison"
    );
    assert!(
        !svg_attrs.contains("href"),
        "an SVG inside a formula must not be able to reference anything"
    );

    // KaTeX positions glyphs with inline style, so that attribute has to survive inside a
    // formula — but only there, and only for whitelisted properties with numeric values.
    assert!(
        js.contains("function safeKatexStyle"),
        "formula styles need a dedicated whitelist"
    );
    let sks = js
        .split("function safeKatexStyle")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        sks.contains("KATEX_STYLE_PROPS.has(prop)"),
        "only known KaTeX layout properties may pass"
    );
    assert!(
        !sks.contains("url(") && !sks.contains("expression"),
        "the style whitelist must not admit url()/expression()"
    );
    assert!(
        js.contains("child.closest('.katex')"),
        "inline style is only allowed inside a rendered formula"
    );

    // A formula still streaming in must not flash as raw text and then jump.
    assert!(
        js.contains("function markPendingMath"),
        "an unterminated formula needs its own presentation while streaming"
    );
    let css = read("../ui/action/action.css");
    assert!(
        css.contains(".math-pending"),
        "the pending-formula style must exist"
    );
    assert!(
        css.contains(".math-error"),
        "a rejected formula must be shown, not silently dropped"
    );
}

#[test]
fn autostart_is_owned_by_the_os_not_by_settings_json() {
    let rs = read("src/lib.rs");
    let js = read("../ui/settings.js");

    // The login entry belongs to Windows (Task Manager's startup tab can change it), so the
    // switch must read the real state instead of a stored preference that would go stale.
    assert!(
        rs.contains("fn autostart_get") && rs.contains("autolaunch().is_enabled()"),
        "the enabled state must be queried from the OS"
    );
    assert!(
        rs.contains("fn autostart_set"),
        "the switch needs a command that writes the login entry"
    );
    // Report what the OS has after the write, not what was requested: a managed machine can
    // reject it and the switch must not claim success.
    let set = rs
        .split("async fn autostart_set")
        .nth(1)
        .and_then(|s| s.split("\nasync fn").next())
        .unwrap_or_default();
    assert!(
        set.contains("is_enabled()"),
        "autostart_set must re-read the state after writing"
    );
    assert!(
        !rs.contains("autostart_enabled:") && !rs.contains("pub autostart"),
        "autostart must not become a persisted Settings field"
    );

    // Launching at login has to be silent: the user booted the machine, not the app, so the
    // settings window must not appear on every boot.
    assert!(
        rs.contains("--from-autostart"),
        "the login entry must be marked so startup can detect it"
    );
    let boot = rs
        .split("let from_autostart")
        .nth(1)
        .and_then(|s| s.split("\n            }").next())
        .unwrap_or_default();
    assert!(
        boot.contains("!from_autostart"),
        "an autostart launch must not open the settings window"
    );
    // The plugin entry point carries the marker.
    assert!(
        rs.contains(r#"args(["--from-autostart"])"#),
        "the autostart plugin must be configured with the marker argument"
    );

    assert!(
        js.contains("invoke('autostart_set'") && js.contains("invoke('autostart_get')"),
        "the settings switch must use the autostart commands"
    );
    assert!(
        js.contains("开机自启动"),
        "the settings page must expose the switch"
    );
}


#[test]
fn an_empty_whitelist_cannot_disable_selection_everywhere() {
    let rs = read("src/selection.rs");

    // Switching 过滤模式 to 白名单 writes the (still empty) list to the engine immediately. A
    // whitelist with no entries means "allow nothing", which silently turned selection off in
    // every application — the user had to guess that flipping the dropdown had broken it.
    assert!(
        rs.contains("if mode == 1 && ctrls.is_empty()"),
        "an empty whitelist must be detected before it is handed to the engine"
    );
    let guard = rs
        .split("if mode == 1 && ctrls.is_empty()")
        .nth(1)
        .and_then(|s| s.split("\n    }").next())
        .unwrap_or_default();
    assert!(
        guard.contains("set_global_filter)(h, 0"),
        "an empty whitelist must be applied as no filter instead of blocking every app"
    );
}

#[test]
fn settings_broadcasts_do_not_leak_api_keys_to_every_window() {
    let rs = read("src/lib.rs");

    // settings_json carries provider API keys in plaintext. Broadcasting it with a blanket emit
    // handed those keys to the toolbar and every result window, which have no use for them and
    // were designed never to see them (PendingAction marks provider as skip_serializing for
    // exactly that reason).
    assert!(
        !rs.contains("app.emit(\"settings-changed\""),
        "settings-changed must be targeted, not broadcast to every webview"
    );
    let helper = rs
        .split("fn broadcast_settings_changed")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        helper.contains("emit_to(\"settings\""),
        "the settings window still needs the full payload"
    );
    assert!(
        helper.contains("emit_to(\"toolbar\"") && helper.contains("json!({})"),
        "the toolbar only needs a bare notification, not the payload with keys"
    );
}

#[test]
fn closing_a_panel_cancels_its_in_flight_request() {
    let rs = read("src/lib.rs");

    // Closing the result window is an explicit "I don't want this answer". The stream used to
    // keep reading until the model finished (or the read timeout fired), paying for output
    // nobody would ever see.
    let destroyed = rs
        .split("tauri::WindowEvent::Destroyed")
        .nth(1)
        .and_then(|s| s.split("tauri::WindowEvent::Resized").next())
        .unwrap_or_default();
    assert!(
        destroyed.contains("cancel_token"),
        "Destroyed must set the panel's cancel flag"
    );
    assert!(
        destroyed.contains("flag.store(true"),
        "the cancel flag must actually be raised"
    );
}

#[test]
fn a_stray_stop_cannot_mask_a_real_error() {
    let rs = read("src/lib.rs");
    let ps = read("src/panels.rs");

    // Stopping used to emit action-aborted unconditionally, so a stop racing a failing stream
    // replaced the error message with 已停止 — the user never saw why it stopped.
    assert!(
        ps.contains("pub fn stop(&mut self, label: &str) -> bool"),
        "Panels::stop must report whether it stopped anything"
    );
    let stop = rs
        .split("fn action_stop")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        stop.contains("if stopped"),
        "action-aborted must only be emitted when a turn was actually stopped"
    );
}

#[test]
fn a_failed_first_start_is_reported_not_hidden() {
    let rs = read("src/lib.rs");
    let js = read("../ui/settings.js");

    // Enabling Wisp could fail to install the hook while the switch stayed on, so the app
    // promised selection capture that was not happening.
    assert!(
        rs.contains("start_error"),
        "settings_set must capture the engine's start error"
    );
    assert!(
        rs.contains("out[\"hookRunning\"]"),
        "settings_set must report whether the hook is really running"
    );
    assert!(
        js.contains("hookRunning === false"),
        "the switch must roll back when the hook did not start"
    );
}

#[test]
fn local_actions_report_their_failure() {
    let rs = read("src/lib.rs");

    // A busy clipboard and a search URL without {query} both used to be silent: the toolbar hid
    // and the user pasted stale text or got a blank search page.
    let log = rs
        .split("if action.id == store::LOCAL_COPY")
        .nth(1)
        .and_then(|s| s.split("if action.id == store::LOCAL_SEARCH").next())
        .unwrap_or_default();
    assert!(
        log.contains("\"ok\": false"),
        "a failed clipboard write must be reported to the toolbar"
    );
    let search = rs
        .split("if action.id == store::LOCAL_SEARCH")
        .nth(1)
        .and_then(|s| s.split("let provider =").next())
        .unwrap_or_default();
    assert!(
        search.contains("{query}"),
        "a search URL without the placeholder must be rejected instead of opening a bare page"
    );
}

#[test]
fn re_saving_unrelated_settings_does_not_rebuild_the_native_backdrop() {
    let rs = read("src/lib.rs");

    // The settings window auto-saves on a 400 ms debounce, and every save used to clear and
    // re-apply the DWM material on every open panel — visible flashing while typing a key.
    assert!(
        rs.contains("appearance_changed"),
        "settings_set must only touch the native layer when the appearance actually changed"
    );
    let setter = rs
        .split("async fn settings_set")
        .nth(1)
        .and_then(|s| s.split("async fn settings_reset").next())
        .unwrap_or_default();
    assert!(
        setter.contains("apply_material_all") && setter.contains("appearance_changed"),
        "apply_material_all must be guarded by the change check"
    );
}

#[test]
fn a_snapped_panel_is_not_remembered_as_the_chosen_size() {
    let rs = read("src/lib.rs");

    // is_maximized is false for a snapped window, so half-screen geometry passed every bound and
    // became the size every later panel opened at.
    assert!(
        rs.contains("fn is_snapped"),
        "snap detection is needed, because it is not the same as maximised"
    );
    let guard = rs
        .split("tauri::WindowEvent::Resized")
        .nth(1)
        .and_then(|s| s.split("WindowEvent::ThemeChanged").next())
        .unwrap_or_default();
    assert!(
        guard.contains("is_snapped(window)"),
        "the Resized handler must skip snapped geometry"
    );
    let snapped = rs
        .split("fn is_snapped")
        .nth(1)
        .and_then(|s| s.split("\nfn ").next())
        .unwrap_or_default();
    assert!(
        snapped.contains("work_area()"),
        "snap detection must compare against the monitor work area"
    );
}

#[test]
fn an_acrylic_fallback_matches_the_requested_darkness() {
    let rs = read("src/lib.rs");

    // The Mica-on-Windows-10 fallback hard-coded the light tint, so a dark panel rendered as
    // washed-out grey over the page's semi-transparent dark background.
    let apply = rs
        .split("fn apply_material(")
        .nth(1)
        .and_then(|s| s.split("\nfn ").next())
        .unwrap_or_default();
    assert!(
        apply.contains("acrylic_tint"),
        "one tint decision must be shared by both acrylic paths"
    );
    assert!(
        apply.contains("window_theme_is_dark"),
        "the fallback must resolve follow-the-system instead of assuming light"
    );
}

#[test]
fn the_settings_window_follows_the_theme() {
    let css = read("../ui/settings.css");
    let js = read("../ui/settings.js");

    // The settings window was the only surface with no dark styles, so on a dark system it
    // stayed bright white while the toolbar and result panels went dark.
    assert!(
        css.contains(":root[data-theme='dark']"),
        "the settings window needs a dark token set"
    );
    assert!(
        js.contains("function paintAppearance"),
        "the settings window must apply the resolved theme"
    );
    assert!(
        js.contains("invoke('ui_prefs')"),
        "it must read the resolved theme at boot"
    );
    assert!(
        js.contains("listen('ui-theme'"),
        "it must repaint live when the theme changes"
    );
    let boot = js
        .split("async function boot()")
        .nth(1)
        .and_then(|s| s.split("render()").next())
        .unwrap_or_default();
    assert!(
        boot.contains("paintAppearance"),
        "the theme must be applied before the first render, or the window flashes white"
    );
}

#[test]
fn external_links_are_limited_to_web_schemes() {
    let rs = read("src/lib.rs");

    // The page filters Markdown links, but the command itself is reachable from any webview and
    // the only untrusted input in the product is the model's text. Without a backend check a reply
    // could reach file:, a custom protocol handler, or an ms-settings: page.
    let open = rs
        .split("fn open_external")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        open.contains("https://") && open.contains("mailto:"),
        "the legitimate schemes must be enumerated"
    );
    assert!(
        !open.contains("starts_with(\"file"),
        "file: must not be accepted by open_external"
    );
    assert!(
        open.contains("return false"),
        "a refused URL must be reported, not silently opened"
    );
    // Opening the config folder is its own command, so the page never supplies a local path.
    assert!(
        rs.contains("fn open_config_folder"),
        "the config folder needs a backend-resolved command"
    );
    let folder = rs
        .split("fn open_config_folder")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        folder.contains("store::path()"),
        "the folder must come from the backend, not from the renderer"
    );
}

#[test]
fn the_keyboard_callback_does_not_read_the_settings_store() {
    let rs = read("src/lib.rs");

    // on_global_key runs on the DLL keyboard-dispatch thread, where blocking is forbidden:
    // store::load() takes the global mutex and clones every provider (and API key) on every key
    // press, and can block behind an in-flight save's fsync.
    let cb = rs
        .split("fn on_global_key")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        !cb.contains("store::load()"),
        "the keyboard callback must not take the settings lock"
    );
    assert!(
        cb.contains("CTRL_TRIGGER_MODE"),
        "it must read a lock-free mirror of the trigger mode"
    );
    assert!(
        rs.contains("fn publish_trigger_mode"),
        "the mirror needs a publisher"
    );
    // The publisher must sit on the one path every settings change takes.
    let cfg = rs
        .split("fn hook_config")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    assert!(
        cfg.contains("publish_trigger_mode"),
        "hook_config is the single funnel; it must refresh the mirror"
    );
}

#[test]
fn a_non_streaming_reply_honours_the_cancel_flag() {
    let rs = read("src/ai.rs");

    // A gateway can ignore stream:true and answer with one JSON body. Without a check there,
    // pressing 停止 during a slow reply still delivered the whole answer into a window that had
    // already been cancelled, and the caller then dropped it silently.
    let branch = rs
        .split("if !is_sse {")
        .nth(1)
        .and_then(|s| s.split("let mut stream = res.bytes_stream()").next())
        .unwrap_or_default();
    assert!(
        branch.contains("is_cancelled()"),
        "the non-SSE branch must consult the cancel flag"
    );
}

#[test]
fn a_superseded_turn_still_keeps_its_partial_answer() {
    let rs = read("src/lib.rs");

    // finish() refuses a superseded generation. The error path commits the partial text; the Ok
    // path did not, so the UI claimed the text was kept as context while the history held nothing.
    let ok_branch = rs
        .split("panels.conv.finish(&label_owned, generation, &out.text)")
        .nth(1)
        .and_then(|s| s.split("Ok(_) =>").next())
        .unwrap_or_default();
    assert!(
        ok_branch.contains("commit_partial"),
        "a refused finish must still commit the text the user can see"
    );
}

#[test]
fn a_corrupt_settings_file_is_reported_to_the_user() {
    let rs = read("src/lib.rs");
    let store = read("src/store.rs");
    let js = read("../ui/settings.js");

    // A corrupt file silently reset every provider and API key. The backup was made, but nothing
    // told the user it had happened or where the old file went.
    assert!(
        store.contains("static CORRUPT_BACKUP"),
        "the backup path must be remembered for this run"
    );
    assert!(
        store.contains("pub fn corrupt_backup()"),
        "it needs an accessor"
    );
    assert!(
        rs.contains("\"corruptBackup\"") && rs.contains("store::corrupt_backup()"),
        "app_info must expose the backup path to the About page"
    );
    assert!(
        js.contains("info.corruptBackup"),
        "the About page must render the notice"
    );
    assert!(
        js.contains("配置已损坏"),
        "the notice needs a visible heading"
    );
}

#[test]
fn a_failed_panel_creation_does_not_hide_the_toolbar_first() {
    let rs = read("src/lib.rs");

    // Hiding before creating meant a failed window creation reported its error into a toolbar
    // that was already invisible: the user clicked an action and saw nothing at all.
    let run = rs
        .split("async fn run_action")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .unwrap_or_default();
    let create = run.find("new_panel(&app, pending)").unwrap_or(usize::MAX);
    let hide_in_ok = run
        .find("Ok(label) => {")
        .map(|i| run[i..].find("hide_toolbar").map(|j| i + j))
        .flatten()
        .unwrap_or(usize::MAX);
    assert!(
        create < hide_in_ok,
        "the panel must be created before the toolbar is hidden"
    );
}
