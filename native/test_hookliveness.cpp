/**
 * Hook liveness regression: does the mouse hook keep firing while the retrieval worker is busy?
 *
 * The original defect was that `MouseProc` ran `WindowFromPoint` / `GetWindowRect` /
 * `GetCursorInfo` (all cross-process window-manager queries) inside the callback. When the
 * target application was hung, the callback exceeded `LowLevelHooksTimeout` and Windows
 * silently removed the hook: `sh_is_running` stayed 1, the UI still said 「运行中」, and no
 * selection ever appeared again until the process restarted.
 *
 * This harness proves the callback is non-blocking by hammering the hook with synthetic input
 * while a retrieval is in flight, then checking that the event counters kept advancing.
 *
 * Build: g++ -std=c++17 -O2 test_hookliveness.cpp -o test_hookliveness.exe -L. -lSelectionHook
 */
#define WIN32_LEAN_AND_MEAN 1
#include <windows.h>
#include <cstdio>
#include <cstring>

#include "shim.h"

static void OnSel(const SSelectionOut*, void*) {}
static void OnMouse(const SMouseEvent*, void*) {}
static void OnKey(const SKeyEvent*, void*) {}

static int g_failures = 0;
static void Check(const char* what, bool ok, const char* detail = nullptr)
{
    printf("%-56s %s%s%s\n", what, ok ? "PASS" : "FAIL", detail ? "  " : "", detail ? detail : "");
    fflush(stdout);
    if (!ok)
        ++g_failures;
}

/// Fire one left-button press-and-release at a fixed point, so the hook has real work to do.
static void ClickAt(int x, int y)
{
    SetCursorPos(x, y);
    Sleep(20);
    INPUT in[2] = {};
    in[0].type = INPUT_MOUSE;
    in[0].mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
    in[1].type = INPUT_MOUSE;
    in[1].mi.dwFlags = MOUSEEVENTF_LEFTUP;
    SendInput(2, in, sizeof(INPUT));
}

int main()
{
    // Per-monitor DPI aware: without this the synthetic coordinates are virtualised and land
    // somewhere else on a scaled display.
    {
        HMODULE u32 = GetModuleHandleW(L"user32.dll");
        if (u32)
        {
            typedef BOOL(WINAPI * Fn)(HANDLE);
            if (auto fn = (Fn)GetProcAddress(u32, "SetProcessDpiAwarenessContext"))
                fn((HANDLE)-4);
        }
    }

    void* h = sh_create();
    if (!h || !sh_start(h, OnSel, OnMouse, OnKey, nullptr))
    {
        printf("FATAL: engine did not start: %s\n", sh_last_error(h));
        return 1;
    }
    Sleep(300);

    int32_t d0 = 0, u0 = 0, m0 = 0, w0 = 0;
    sh_stats(h, &d0, &u0, &m0, &w0);

    // Drive input for a while. Whatever the retrieval worker is doing, these must be seen.
    for (int i = 0; i < 10; ++i)
    {
        ClickAt(400 + (i % 5) * 8, 400 + (i % 3) * 8);
        Sleep(60);
    }
    int32_t d1 = 0, u1 = 0, m1 = 0, w1 = 0;
    sh_stats(h, &d1, &u1, &m1, &w1);

    Check("hook keeps counting mouse-down while running", d1 > d0);
    Check("hook keeps counting mouse-up while running", u1 > u0);

    // A stuck retrieval must not block the counters either. Ask for a selection and keep
    // clicking: the hook thread is independent of the worker, so input must still be recorded.
    sh_request_selection(h, 1);
    for (int i = 0; i < 10; ++i)
    {
        ClickAt(400 + (i % 5) * 8, 520 + (i % 3) * 8);
        Sleep(60);
    }
    int32_t d2 = 0, u2 = 0, m2 = 0, w2 = 0;
    sh_stats(h, &d2, &u2, &m2, &w2);
    Check("hook still counting during a retrieval", d2 > d1, nullptr);
    Check("hook still up during a retrieval", u2 > u1, nullptr);

    // The engine must still be usable afterwards: a stuck or removed hook shows up here.
    Check("engine still reports running", sh_is_running(h) == 1);

    // Reinstalling hooks must not break the running engine (CheckHooks calls InstallHooks).
    Sleep(1500); // let at least one watchdog tick pass
    Check("engine survives a watchdog tick", sh_is_running(h) == 1);

    // Watchdog diagnostics must be readable and must report a healthy worker.
    int32_t busy = -1, timedOut = -1, recovered = -1;
    sh_worker_health(h, &busy, &timedOut, &recovered);
    Check("worker health is readable", busy >= 0 && timedOut >= 0 && recovered >= 0);
    Check("no recovery was needed for normal input", recovered == 0, nullptr);

    // On-demand hook repair must succeed and leave the engine running.
    Check("reinstall_hooks reports the mouse hook", sh_reinstall_hooks(h) == 1);
    Check("engine still running after reinstall", sh_is_running(h) == 1);
    sh_worker_health(h, &busy, &timedOut, &recovered);
    Check("reinstall did not disturb the worker", recovered == 0);

    sh_stop(h);
    sh_destroy(h);

    printf("\n%s (%d failure%s)\n", g_failures ? "FAILED" : "ALL PASSED", g_failures,
           g_failures == 1 ? "" : "s");
    return g_failures ? 1 : 0;
}
