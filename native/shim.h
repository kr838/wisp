/**
 * C ABI over the selection-hook Windows text-selection engine.
 *
 * The engine (core/engine.*, lib/*) is the original MIT-licensed code from
 * selection-hook by 0xfullex. This shim replaces the N-API glue with a plain C
 * interface so a non-Node host (Tauri/Rust) can drive it.
 *
 * Threading: all callbacks are invoked on internal threads. Hosts must be thread-safe.
 * Strings passed to a callback are valid only for the duration of that callback.
 */
#ifndef SELECTION_SHIM_H
#define SELECTION_SHIM_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* --- value types (physical screen coordinates, matching the original API) --- */
typedef struct
{
    int32_t x;
    int32_t y;
} SPoint;

typedef struct
{
    const char* text;        /* UTF-8, valid only during the callback */
    const char* programName; /* UTF-8, valid only during the callback */
    SPoint startTop;
    SPoint startBottom;
    SPoint endTop;
    SPoint endBottom;
    SPoint mousePosStart;
    SPoint mousePosEnd;
    int32_t method;   /* SelectionMethod */
    int32_t posLevel; /* SelectionPositionLevel */
} SSelection;

typedef struct
{
    const char* text;        /* UTF-8, valid only during the callback */
    const char* programName; /* UTF-8, valid only during the callback */
    SPoint startTop;
    SPoint startBottom;
    SPoint endTop;
    SPoint endBottom;
    SPoint mousePosStart;
    SPoint mousePosEnd;
    int32_t method;
    int32_t posLevel;
} SSelectionOut;

/* mouse action codes */
enum
{
    SH_MOUSE_DOWN = 0,
    SH_MOUSE_UP = 1,
    SH_MOUSE_MOVE = 2,
    SH_MOUSE_WHEEL = 3
};

typedef struct
{
    int32_t action; /* SH_MOUSE_* */
    int32_t x;
    int32_t y;
    int32_t button; /* same as WebAPI MouseEvent.button */
    int32_t flag;   /* wheel direction: 1 up/right, -1 down/left */
} SMouseEvent;

typedef struct
{
    int32_t action; /* 0 = key-down, 1 = key-up */
    const char* uniKey;
    int32_t vkCode;
    int32_t sys;
    int32_t flags;
} SKeyEvent;

/* filter modes (mirror FilterMode) */
enum
{
    SH_FILTER_DEFAULT = 0,
    SH_FILTER_INCLUDE = 1,
    SH_FILTER_EXCLUDE = 2
};

/* fine-tuned list types */
enum
{
    SH_FTL_EXCLUDE_CLIPBOARD_CURSOR_DETECT = 0,
    SH_FTL_INCLUDE_CLIPBOARD_DELAY_READ = 1
};

/* selection methods reported in SSelection.method */
enum
{
    SH_METHOD_NONE = 0,
    SH_METHOD_UIA = 1,
    SH_METHOD_ACCESSIBLE = 3,
    SH_METHOD_CLIPBOARD = 99
};

typedef void (*SSelectionCb)(const SSelectionOut* sel, void* user);
typedef void (*SMouseCb)(const SMouseEvent* ev, void* user);
typedef void (*SKeyCb)(const SKeyEvent* ev, void* user);

/* --- lifecycle --- */
void* sh_create(void);
void sh_destroy(void* h);

/**
 * Install hooks and start automatic detection.
 * @return 1 on success, 0 on failure.
 */
int32_t sh_start(void* h, SSelectionCb onSelection, SMouseCb onMouse, SKeyCb onKey, void* user);

/**
 * Stop on a helper thread and return immediately.
 *
 * Teardown joins the hook, dispatch and retrieval threads. The retrieval thread may be
 * inside a COM call to a third-party application, so on a UI thread that join can freeze the
 * host. This variant never blocks the caller; use `sh_is_running` to observe completion.
 */
void sh_stop_async(void* h);

/** Blocking stop. Safe on a worker thread, but not on a UI thread (see `sh_stop_async`). */
void sh_stop(void* h);
int32_t sh_is_running(void* h);

/* --- configuration (safe to call while running) --- */
void sh_set_passive_mode(void* h, int32_t passive);
void sh_set_clipboard_enabled(void* h, int32_t enabled);
void sh_set_global_filter(void* h, int32_t mode, const char* const* list, int32_t count);
void sh_set_clipboard_filter(void* h, int32_t mode, const char* const* list, int32_t count);
void sh_set_fine_tuned(void* h, int32_t listType, const char* const* list, int32_t count);
void sh_enable_mouse_move(void* h, int32_t enable);

/* --- selection retrieval --- */
/**
 * Ask the worker thread to read the current selection of the foreground window and
 * deliver it through the normal selection callback.
 *
 * This is the non-blocking counterpart of `sh_get_current_selection`: it never touches
 * COM on the calling thread, so a host may call it from a UI thread or a hotkey handler
 * without risking a hang on a busy target application.
 *
 * @param triggeredByUser 1 when the user explicitly asked for it (skips the mouse-gesture
 *                        cursor heuristics that only make sense for automatic detection).
 * @return 1 when the request was queued, 0 when it was dropped (not running, no
 *         foreground window, or the worker is already busy).
 */
int32_t sh_request_selection(void* h, int32_t triggeredByUser);

/**
 * Retrieve the current selection synchronously, on the calling thread.
 *
 * @warning Uses the UIAutomation instance created on the thread that called
 *          `sh_start`, so it must be called from that same thread. Prefer
 *          `sh_request_selection`; a slow target application can block the caller.
 *
 * Returns 1 when text was found. On success, `out` fields point into shim-owned
 * storage valid until the next call.
 */
int32_t sh_get_current_selection(void* h, SSelectionOut* out);

/* --- clipboard --- */
int32_t sh_write_clipboard(void* h, const char* utf8);
/** Returns a shim-owned UTF-8 string valid until the next call, or NULL. */
const char* sh_read_clipboard(void* h);

/* --- diagnostics --- */
/** Returns a shim-owned UTF-8 string; never NULL. */
const char* sh_last_error(void* h);

/**
 * Raw low-level hook counters. Safe to poll from any thread.
 *
 * Exists because logging inside a WH_MOUSE_LL callback can exceed Windows'
 * LowLevelHooksTimeout, after which the OS silently removes the hook. Counting is
 * cheap enough to stay inside the callback and lets a host verify the hook is live.
 */
void sh_stats(void* h, int32_t* down, int32_t* up, int32_t* move, int32_t* wheel);

/** Format the last raw hook events into `buf`. Returns bytes written (excluding NUL). */
int32_t sh_dump_events(void* h, char* buf, int32_t buflen);

/**
 * Retrieval-worker health, for hosts and tests that must distinguish a live engine from one
 * that only *looks* live.
 *
 * `IsRunning()` keeps returning 1 after the system silently removed the hook, and it also
 * stayed 1 while every retrieval was being dropped because the worker was wedged. These
 * counters expose that difference.
 *
 *   busy        — a retrieval is in flight right now
 *   timedOut    — the watchdog declared the in-flight retrieval hung and reopened the gate
 *   recovered   — how many times the worker thread had to be respawned
 */
void sh_worker_health(void* h, int32_t* busy, int32_t* timedOut, int32_t* recovered);
/**
 * Reinstall the OS hooks. Safe to call at any time; a host can use it as a "repair" action
 * without restarting the app.
 */
int32_t sh_reinstall_hooks(void* h);

#ifdef __cplusplus
}
#endif

#endif /* SELECTION_SHIM_H */
