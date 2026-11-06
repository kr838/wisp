//! Remembered result-panel size.
//!
//! The panel remembers the size the user picked, but `Resized` fires for creation, snap
//! layouts, maximise/restore and DPI changes too. Recording every event let the remembered
//! size drift to a value the user never chose, which is why panels opened at different sizes.
//! These tests pin the acceptance rules.

#[path = "../src/panel_size.rs"]
mod panel_size;

use panel_size::{physical_to_logical, should_replace, DEFAULT_PANEL_SIZE};

#[test]
fn first_real_size_is_accepted() {
    assert!(should_replace(None, (600.0, 500.0)));
}

#[test]
fn sub_dead_band_jitter_is_ignored() {
    let remembered = Some((600.0, 500.0));
    // A 1-3px wobble is noise from snapping, DPI rounding or an accidental nudge: it must not
    // rewrite the remembered size.
    for delta in [0.0, 0.5, 1.0, 2.0, 3.0] {
        assert!(
            !should_replace(remembered, (600.0 + delta, 500.0)),
            "a {delta}px change must not count as a deliberate resize"
        );
        assert!(!should_replace(remembered, (600.0, 500.0 + delta)));
    }
}

#[test]
fn a_deliberate_resize_is_accepted() {
    let remembered = Some((600.0, 500.0));
    assert!(should_replace(remembered, (700.0, 500.0)));
    assert!(should_replace(remembered, (600.0, 620.0)));
    assert!(should_replace(remembered, (900.0, 700.0)));
}

#[test]
fn degenerate_sizes_are_rejected() {
    // A window mid-teardown reports 0x0; storing that would make every later panel invisible
    // or clamped to the minimum size.
    assert!(!should_replace(None, (0.0, 0.0)));
    assert!(!should_replace(Some((600.0, 500.0)), (0.0, 500.0)));
    assert!(!should_replace(Some((600.0, 500.0)), (600.0, 0.0)));
}

#[test]
fn physical_size_is_converted_with_the_window_scale() {
    // 1.5x display: a 900x690 physical client area is 600x460 logical.
    assert_eq!(physical_to_logical(900, 690, 1.5), (600.0, 460.0));
    assert_eq!(physical_to_logical(560, 460, 1.0), (560.0, 460.0));
}

#[test]
fn zero_scale_falls_back_to_identity() {
    // A monitor being hot-plugged can briefly report a zero scale factor.
    assert_eq!(physical_to_logical(800, 600, 0.0), (800.0, 600.0));
}

#[test]
fn default_is_a_sane_starting_size() {
    assert_eq!(DEFAULT_PANEL_SIZE, (560.0, 460.0));
}

#[test]
fn sizes_below_the_window_minimum_are_rejected() {
    // This is the case that made panels open at inconsistent sizes: a Resized event reported a
    // constrained client area (158x26 in the real trace), it was recorded, and every later
    // panel then opened clamped to the minimum.
    assert!(!should_replace(None, (158.0, 26.0)));
    assert!(!should_replace(Some((560.0, 460.0)), (158.0, 26.0)));
    // Just under the minimum in one axis is enough to reject.
    assert!(!should_replace(None, (359.0, 460.0)));
    assert!(!should_replace(None, (560.0, 199.0)));
    // Exactly at the minimum is a legitimate size.
    assert!(should_replace(None, panel_size::MIN_PANEL_SIZE));
}

#[test]
fn absurd_sizes_are_rejected() {
    // A real trace reported a 32767px height from an integer truncation. Recording it would
    // place every later panel off-screen.
    assert!(!should_replace(None, (1050.0, 32767.0)));
    assert!(!should_replace(None, (32767.0, 900.0)));
    assert!(!should_replace(Some((560.0, 460.0)), (1050.0, 32767.0)));
    // Still accepts a genuinely large but plausible window.
    assert!(should_replace(None, (1920.0, 1080.0)));
}
