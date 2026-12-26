//! Persisted settings (JSON in %APPDATA%\wisp\settings.json).

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// One toolbar action.
///
/// An action IS its prompt: `prompt` is the instruction sent to the model, and nothing else
/// describes what the action does. There is no action-type field — the two local actions that
/// never call a model (复制 / 搜索) are recognised by their fixed id, see `is_local_action`.
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Action {
    pub id: String,
    pub name: String,
    /// Accent colour (hex) used to distinguish this action in the toolbar.
    #[serde(default = "default_color")]
    pub color: String,
    /// Kept only so older settings files (which had an emoji icon) still deserialize; the
    /// field is never written back.
    #[serde(default, skip_serializing)]
    #[allow(dead_code)]
    pub icon: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_inherit", rename = "thinkingLevel")]
    pub thinking_level: String,
    #[serde(default, rename = "providerId")]
    pub provider_id: Option<String>,
}

/// Ids of the two actions that run locally and never call a model.
pub const LOCAL_COPY: &str = "copy";
pub const LOCAL_SEARCH: &str = "search";

/// True for the built-in actions that run locally (copy to clipboard / open a search engine).
/// They are identified by id because they are created once and cannot be re-typed in the UI.
pub fn is_local_action(id: &str) -> bool {
    id == LOCAL_COPY || id == LOCAL_SEARCH
}

/// The default definition of a local action, used to restore one that went missing.
fn local_action(id: &str) -> Option<Action> {
    default_actions().into_iter().find(|a| a.id == id)
}

/// Make sure both local actions exist, restoring either one that is missing.
///
/// `is_local_action` identifies them by a fixed id, and 添加动作 can only create ordinary prompt
/// actions — so a deleted local action could never be recreated, which made 复制/搜索 a
/// permanently lost feature. They are now non-deletable: the settings editor hides 删除 for them
/// and this is the backend half of the same rule. It also repairs a settings file written by an
/// older build that still allowed deleting them (they come back disabled, i.e. still opt-in).
fn ensure_local_actions(s: &mut Settings) -> bool {
    let mut changed = false;
    for id in [LOCAL_COPY, LOCAL_SEARCH] {
        if s.actions.iter().any(|a| a.id == id) {
            continue;
        }
        if let Some(a) = local_action(id) {
            s.actions.push(a);
            changed = true;
        }
    }
    changed
}

fn default_true() -> bool {
    true
}
fn default_inherit() -> String {
    "inherit".into()
}
fn default_color() -> String {
    "#3b6fe0".into()
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Provider {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, rename = "apiBase")]
    pub api_base: String,
    #[serde(default, rename = "apiKey")]
    pub api_key: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    /// "auto" | "on" | "off" — whether the model supports thinking.
    #[serde(default = "default_auto")]
    pub thinking: String,
    #[serde(default, rename = "thinkingLevel")]
    pub thinking_level: Option<String>,
    /// Extra HTTP headers sent with every request, as `Name: Value` pairs. Needed by some
    /// gateways (e.g. OpenCode Go requires a stable `x-opencode-session`).
    #[serde(default)]
    pub headers: Vec<HeaderPair>,
}

/// One custom request header.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct HeaderPair {
    pub name: String,
    pub value: String,
}

fn default_auto() -> String {
    "auto".into()
}

/// Every field carries a serde default so a settings file written by an older build (or one
/// missing a key) still loads instead of being rejected wholesale.
#[derive(Serialize, Deserialize, Clone)]
pub struct Settings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_selected", rename = "triggerMode")]
    pub trigger_mode: String,
    #[serde(default = "default_true", rename = "followToolbar")]
    pub follow_toolbar: bool,
    #[serde(default = "default_true", rename = "clipboardFallback")]
    pub clipboard_fallback: bool,
    #[serde(default = "default_default", rename = "filterMode")]
    pub filter_mode: String,
    #[serde(default, rename = "filterList")]
    pub filter_list: Vec<String>,
    #[serde(default = "default_light")]
    pub theme: String,
    /// Window backdrop material: "mica" | "mica_alt" | "acrylic" | "none".
    #[serde(default = "default_material")]
    pub material: String,
    /// Opacity of the tint laid over the material (0.15–0.95). Lower lets more of the
    /// backdrop through — read by the front-end as the `--glass-a` CSS variable.
    #[serde(default = "default_glass_opacity", rename = "glassOpacity")]
    pub glass_opacity: f64,
    /// Which light/dark variant the backdrop uses: "auto" | "light" | "dark".
    #[serde(default = "default_material_dark", rename = "materialDark")]
    pub material_dark: String,
    /// Stable per-install session id. Gateways such as OpenCode Go ask for one per
    /// conversation to route and cache efficiently; a constant value works and stays
    /// cacheable.
    #[serde(default = "random_id", rename = "sessionId")]
    pub session_id: String,
    /// Settings schema version, used to run one-off migrations exactly once.
    #[serde(default, rename = "schemaVersion")]
    pub schema_version: u32,
    #[serde(default = "default_search_url", rename = "searchUrl")]
    pub search_url: String,
    /// Global default thinking level: auto | off | low | medium | high
    #[serde(default = "default_auto", rename = "thinkingLevel")]
    pub thinking_level: String,
    #[serde(default = "default_actions")]
    pub actions: Vec<Action>,
    #[serde(default)]
    pub providers: Vec<Provider>,
    #[serde(default, rename = "defaultProviderId")]
    pub default_provider_id: String,
}

fn default_selected() -> String {
    "selected".into()
}
fn default_default() -> String {
    "default".into()
}
fn default_light() -> String {
    "light".into()
}
fn default_material() -> String {
    "mica".into()
}
fn default_glass_opacity() -> f64 {
    0.62
}
fn default_material_dark() -> String {
    "auto".into()
}
fn default_search_url() -> String {
    "https://www.bing.com/search?q={query}".into()
}

/// Bump when a one-off settings migration is added.
///   0 -> 1: append optional built-ins (copy/search) if missing.
///   1 -> 2: turn the optional built-ins off, so the toolbar shows only opt-in actions.
///   2 -> 3: fold the built-in prompts into each action's `prompt`, so the action editor
///           has a single prompt field and no action-type selector.
///   3 -> 4: restore 复制/搜索 for installs that deleted them. They are identified by a fixed
///           id and 添加动作 cannot recreate them, so deleting one lost the feature for good.
///           They are now non-deletable, and this brings back anything already lost.
pub const CURRENT_SCHEMA: u32 = 4;

/// Short random identifier, used for the session id.
pub fn random_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let pid = std::process::id() as u128;
    let mixed = nanos ^ (pid << 32);
    format!("{mixed:032x}")[..32].to_string()
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            enabled: true,
            trigger_mode: default_selected(),
            follow_toolbar: true,
            clipboard_fallback: true,
            filter_mode: default_default(),
            filter_list: vec![],
            theme: default_light(),
            material: default_material(),
            glass_opacity: default_glass_opacity(),
            material_dark: default_material_dark(),
            session_id: random_id(),
            schema_version: CURRENT_SCHEMA,
            search_url: default_search_url(),
            thinking_level: "auto".into(),
            actions: default_actions(),
            providers: vec![],
            default_provider_id: String::new(),
        }
    }
}

/// Rainbow palette: each built-in action gets its own hue so the bar stays flat and
/// text-only while remaining easy to scan.
pub const RAINBOW: &[&str] = &[
    "#3b6fe0", // blue
    "#7c3aed", // violet
    "#c2410c", // orange
    "#0f766e", // teal
    "#be185d", // rose
    "#4d7c0f", // olive
    "#0e7490", // cyan
    "#9333ea", // purple
];

fn default_actions() -> Vec<Action> {
    let mk = |id: &str, name: &str, color: &str, prompt: &str| Action {
        id: id.into(),
        name: name.into(),
        color: color.into(),
        icon: String::new(),
        prompt: prompt.into(),
        enabled: true,
        thinking_level: "inherit".into(),
        provider_id: None,
    };
    // The four presets ship with their prompt filled in; the user can edit that text
    // freely. The two local actions (copy/search) are present but OFF by default.
    let mut copy = mk(LOCAL_COPY, "复制", RAINBOW[4], "");
    copy.enabled = false;
    let mut search = mk(LOCAL_SEARCH, "搜索", RAINBOW[5], "");
    search.enabled = false;
    vec![
        mk("translate", "翻译", RAINBOW[0], crate::ai::PRESET_TRANSLATE),
        mk("summarize", "总结", RAINBOW[1], crate::ai::PRESET_SUMMARIZE),
        mk("explain", "解释", RAINBOW[2], crate::ai::PRESET_EXPLAIN),
        mk("rewrite", "润色", RAINBOW[3], crate::ai::PRESET_REWRITE),
        copy,
        search,
    ]
}

static STORE: Mutex<Option<Settings>> = Mutex::new(None);

/// Where an unreadable settings file was moved, when one was found while loading.
///
/// Kept outside `Settings` on purpose: it is not a preference, it must not be written back to the
/// file, and it only means anything for the life of this process. The settings window shows it as
/// a one-time notice — before this, a corrupt file silently reset every provider and API key and
/// the user had no way to learn that had happened, let alone where the old file went.
static CORRUPT_BACKUP: Mutex<Option<String>> = Mutex::new(None);

/// The path an unreadable settings file was moved to, if that happened this run.
pub fn corrupt_backup() -> Option<String> {
    CORRUPT_BACKUP.lock().ok().and_then(|g| g.clone())
}

pub fn path() -> PathBuf {
    let base = std::env::var("APPDATA").unwrap_or_else(|_| ".".into());
    PathBuf::from(base).join("wisp").join("settings.json")
}

pub fn load() -> Settings {
    let mut guard = STORE.lock().unwrap();
    load_locked(&mut guard)
}

/// Load while the caller already owns `STORE`.
///
/// `merge` needs read-modify-write under one lock: `load()` then `save()` is two critical
/// sections, so two saves arriving together (the settings window auto-saves while the tray
/// toggles 启用) could each read the same snapshot and the later write would drop the other
/// patch. `std::sync::Mutex` is not reentrant, hence this split.
fn load_locked(guard: &mut Option<Settings>) -> Settings {
    if let Some(s) = guard.as_ref() {
        return s.clone();
    }

    let raw = std::fs::read_to_string(path()).ok();
    // A UTF-8 BOM makes serde_json fail at the first byte. Notepad saves as "UTF-8 with BOM"
    // by default, so simply opening and re-saving the settings file (whose path the About page
    // shows) used to make the whole configuration look corrupt.
    let raw = raw.map(|s| s.trim_start_matches('\u{feff}').to_string());
    let mut broken = false;
    let mut s = match raw.as_deref().map(serde_json::from_str::<Settings>) {
        Some(Ok(s)) => s,
        Some(Err(e)) => {
            crate::dlogf!("[store] settings parse failed ({e}); file kept as .corrupt");
            // Only discard the original once the copy really exists. If the rename fails
            // (file held open by an indexer or antivirus), starting from defaults and then
            // writing them would destroy the user's only copy.
            let backup = path().with_extension(format!("json.corrupt-{}", timestamp()));
            match std::fs::rename(path(), &backup) {
                Ok(()) => {
                    broken = true;
                    // Remember where it went so the settings window can say so. Without this the
                    // user's whole configuration vanished with no explanation and no pointer to
                    // the backup that was sitting right next to it.
                    if let Ok(mut slot) = CORRUPT_BACKUP.lock() {
                        *slot = Some(backup.to_string_lossy().to_string());
                    }
                    crate::dlogf!("[store] unreadable settings moved to {}", backup.display());
                }
                Err(rename_err) => {
                    crate::dlogf!(
                        "[store] could not move the unreadable settings aside ({rename_err}); \
                         keeping the file untouched and using defaults in memory only"
                    );
                }
            }
            Settings::default()
        }
        None => Settings::default(),
    };

    let mut changed = broken;

    // v0 -> v1: ensure the optional built-ins exist so they appear in 设置 → 动作.
    //
    // Gated on the schema version: without the gate this ran on every launch, so a user who
    // deleted 复制 or 搜索 found them resurrected (disabled, at the end of the list) every
    // time the app started. The UI allows deleting any action, so the delete must stick.
    if s.schema_version < 1 {
        for extra in default_actions() {
            if (extra.id == "search" || extra.id == "copy") && !s.actions.iter().any(|a| a.id == extra.id) {
                s.actions.push(extra);
            }
        }
        s.schema_version = 1;
        changed = true;
    }

    // v1 -> v2: copy and search become strictly opt-in. They used to be on by default, so
    // existing installs must be switched off once — tracked by the schema version so a user
    // who later enables them is not fought by the migration on every launch.
    if s.schema_version < 2 {
        for a in s.actions.iter_mut() {
            if a.id == "copy" || a.id == "search" {
                a.enabled = false;
            }
        }
        s.schema_version = 2;
        changed = true;
    }

    // v2 -> v3: the action editor no longer has a type selector, and the persisted action no
    // longer carries a type at all. The presets keep their instructions in `prompt`, so an
    // existing install must have its preset text baked in once. Their ids are the old builtin
    // markers (`translate`, `summarize`, …), which is what makes this migration idempotent and
    // independent of the removed field.
    if s.schema_version < 3 {
        for a in s.actions.iter_mut() {
            if !is_local_action(&a.id) && a.prompt.trim().is_empty() {
                a.prompt = crate::ai::builtin_prompt(&a.id).to_string();
            }
        }
        s.schema_version = 3;
        changed = true;
    }

    // v3 -> v4: 复制/搜索 are no longer deletable, so restore any that a previous build let the
    // user delete. Restored entries keep the disabled flag from `default_actions`, so they stay
    // opt-in and the toolbar does not change visually until the user enables them.
    if s.schema_version < CURRENT_SCHEMA {
        if ensure_local_actions(&mut s) {
            crate::dlogf!("[store] restored a deleted local action (copy/search)");
        }
        s.schema_version = CURRENT_SCHEMA;
        changed = true;
    }

    if changed {
        if let Err(e) = write_to_disk(&s) {
            crate::dlogf!("[store] could not persist migrations: {e}");
        }
    }

    *guard = Some(s.clone());
    s
}

fn timestamp() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Replace the whole settings file. The patch path (`merge`) is what commands use; this exists
/// for a future caller that writes a complete `Settings` without reading first.
#[allow(dead_code)]
pub fn save(s: &Settings) {
    let mut guard = STORE.lock().unwrap();
    save_locked(&mut guard, s);
}

/// Persist while the caller already owns `STORE` (see `load_locked`).
fn save_locked(guard: &mut Option<Settings>, s: &Settings) {
    *guard = Some(s.clone());
    if let Err(e) = write_to_disk(s) {
        crate::dlogf!("[store] write failed: {e}");
    }
}

/// Serialize to the settings file WITHOUT taking the store lock.
///
/// Split out from `save` so callers that already hold the lock (notably `load`, which may
/// migrate the file) can persist without re-locking: `std::sync::Mutex` is not reentrant,
/// and calling `save` from inside `load` deadlocked the whole app on first read.
///
/// The write is atomic: a temporary file in the same directory is written, flushed and then
/// renamed over the target. A plain `fs::write` truncates first, so a crash, a full disk or an
/// antivirus lock during the write left a truncated file — which the next launch treated as
/// corrupt, reset to defaults and moved aside, losing every provider and API key.
fn write_to_disk(s: &Settings) -> std::io::Result<()> {
    let target = path();
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let text = serde_json::to_string_pretty(s)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;

    // Same directory, so the rename stays on one volume (a cross-volume rename is a copy).
    let tmp = target.with_extension("json.tmp");
    {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(text.as_bytes())?;
        // Flush to disk before the rename: without it the rename can land while the contents
        // are still in the OS cache, which is exactly the crash window this is guarding.
        f.sync_all()?;
    }
    // On Windows `rename` maps to MoveFileEx(..., MOVEFILE_REPLACE_EXISTING).
    match std::fs::rename(&tmp, &target) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Merge a partial JSON patch into the current settings (shallow per top-level key).
///
/// The whole read-modify-write runs under one lock. Doing `load()` then `save()` left a
/// window in which a second writer (the settings window auto-saves on a 400ms debounce while
/// the tray item toggles `enabled`) could read the same snapshot, so whichever write landed
/// last silently discarded the other patch — a lost edit that looked like "my change did not
/// stick".
pub fn merge(patch: &Value) -> Settings {
    let mut guard = STORE.lock().unwrap();
    let mut cur = serde_json::to_value(load_locked(&mut guard)).unwrap_or(json!({}));
    if let (Some(cur_map), Some(patch_map)) = (cur.as_object_mut(), patch.as_object()) {
        for (k, v) in patch_map {
            cur_map.insert(k.clone(), v.clone());
        }
    }
    // NEVER fall back to `Settings::default()` here: a single unexpected shape would then
    // silently wipe every provider and action, which looks exactly like "saving does not
    // work". On failure keep the previous settings and leave the file untouched.
    match serde_json::from_value::<Settings>(cur) {
        Ok(mut next) => {
            // Backend half of "本地动作不可删除": any patch that omits 复制/搜索 gets them back.
            // The settings editor hides 删除 for them, but a stale renderer, a hand-edited file
            // or a future UI regression must not be able to lose the feature either.
            ensure_local_actions(&mut next);
            save_locked(&mut guard, &next);
            next
        }
        Err(e) => {
            crate::dlogf!("[store] rejected settings patch ({e}); keeping previous settings");
            load_locked(&mut guard)
        }
    }
}

pub fn reset() -> Settings {
    let mut guard = STORE.lock().unwrap();
    let s = Settings::default();
    save_locked(&mut guard, &s);
    s
}
