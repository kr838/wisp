//! Remembered result-panel size.
//!
//! The panel size is remembered across windows so a size the user chose is reused. Two things
//! made that unreliable:
//!
//! * `Resized` fires for creation, snap-layout, maximise/restore and DPI changes as well as for
//!   a real border drag, so recording every event let the remembered size drift to something
//!   the user never picked;
//! * a 1–2px bump while aiming at a button was enough to change it.
//!
//! The decision of *whether* to replace the remembered size is kept here so it can be tested
//! without a window: callers debounce the events, then ask this module.

/// Size used when nothing has been remembered yet.
pub const DEFAULT_PANEL_SIZE: (f64, f64) = (560.0, 460.0);

/// Smallest size a panel may have (must match `min_inner_size` in `build_action`).
///
/// Anything below this cannot be a size the user chose by dragging: it is a window manager
/// artefact (a snap in progress, a restore from a minimised state, a DPI transition). Such a
/// value used to be recorded, and every later panel then opened clamped to the minimum.
pub const MIN_PANEL_SIZE: (f64, f64) = (360.0, 200.0);

/// Smallest change, in logical pixels, that counts as a deliberate resize.
///
/// Resize events arrive with sub-pixel jitter and snap layouts land a pixel or two off, so a
/// strict inequality would let noise rewrite the remembered size.
const DEAD_BAND: f64 = 4.0;

/// Largest size that can be a real panel, in logical pixels.
///
/// A resize can be reported with a garbage dimension (a 32-bit truncation produced 32767 in a
/// real trace). Anything this large cannot come from dragging a window, and remembering it
/// would open every future panel off-screen.
const MAX_PANEL_DIM: f64 = 10_000.0;

/// Should `next` replace the currently remembered size?
///
/// Returns false when the difference is within the dead band, so incidental jitter never
/// changes what the next panel opens at.
pub fn should_replace(previous: Option<(f64, f64)>, next: (f64, f64)) -> bool {
    // Reject anything a user could not have dragged to. A window mid-teardown reports 0x0, a
    // constrained client area can report values below the minimum, and a truncation can
    // produce a huge dimension — none of those should become the size of every future panel.
    if !(next.0 >= MIN_PANEL_SIZE.0 && next.1 >= MIN_PANEL_SIZE.1) {
        return false;
    }
    if !(next.0 <= MAX_PANEL_DIM && next.1 <= MAX_PANEL_DIM) {
        return false;
    }
    match previous {
        None => true,
        Some((w, h)) => (w - next.0).abs() >= DEAD_BAND || (h - next.1).abs() >= DEAD_BAND,
    }
}

/// Convert a physical size into logical (DIP) units, guarding against a zero scale factor.
pub fn physical_to_logical(width: u32, height: u32, scale: f64) -> (f64, f64) {
    let scale = if scale > 0.1 { scale } else { 1.0 };
    (width as f64 / scale, height as f64 / scale)
}
