//! `store::merge` must not be able to lose the two local actions.
//!
//! `store` pulls in the Tauri runtime, so the shape is mirrored here the way
//! `actions_default.rs` mirrors the defaults: the guards asserted are the real behaviour being
//! restored (`ensure_local_actions`), reproduced on the same data shape.

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct Action {
    id: String,
    #[serde(default)]
    enabled: bool,
}

fn defaults() -> Vec<Action> {
    [("translate", true), ("summarize", true), ("explain", true), ("rewrite", true),
     ("copy", false), ("search", false)]
        .iter()
        .map(|(id, en)| Action { id: (*id).into(), enabled: *en })
        .collect()
}

/// Mirror of `store::ensure_local_actions`.
fn ensure_local_actions(actions: &mut Vec<Action>) -> bool {
    let mut changed = false;
    for id in ["copy", "search"] {
        if actions.iter().any(|a| a.id == id) {
            continue;
        }
        if let Some(d) = defaults().into_iter().find(|a| a.id == id) {
            actions.push(d);
            changed = true;
        }
    }
    changed
}

#[test]
fn a_patch_that_drops_a_local_action_gets_it_back() {
    // Exactly what a stale renderer (or a hand-edited file) would send after deleting 复制.
    let mut actions = vec![
        Action { id: "translate".into(), enabled: true },
        Action { id: "search".into(), enabled: true },
    ];
    assert!(ensure_local_actions(&mut actions), "the missing action must be restored");
    let ids: Vec<&str> = actions.iter().map(|a| a.id.as_str()).collect();
    assert!(ids.contains(&"copy"), "复制 must come back: {ids:?}");
    // Restored actions stay disabled, so the toolbar does not change until the user opts in.
    assert!(!actions.iter().find(|a| a.id == "copy").unwrap().enabled);
}

#[test]
fn a_complete_list_is_left_untouched() {
    let mut actions = defaults();
    let before = actions.len();
    assert!(!ensure_local_actions(&mut actions), "nothing to restore");
    assert_eq!(actions.len(), before);
}

#[test]
fn restoring_is_idempotent() {
    let mut actions = vec![Action { id: "translate".into(), enabled: true }];
    assert!(ensure_local_actions(&mut actions));
    let after_first: Vec<String> = actions.iter().map(|a| a.id.clone()).collect();
    assert!(!ensure_local_actions(&mut actions), "second pass has nothing to do");
    let after_second: Vec<String> = actions.iter().map(|a| a.id.clone()).collect();
    assert_eq!(after_first, after_second, "no duplicates on repeated runs");
}
