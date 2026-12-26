/**
 * Lifecycle stress for SelectionHook.dll — the three defects fixed in shim.cpp:
 *
 *   1. `sh_destroy` called while `sh_stop_async`'s helper thread was still inside `Stop()`
 *      (use-after-free / crash on exit).
 *   2. `sh_start` issued right after `sh_stop_async` while the teardown had not finished
 *      (assigning a joinable std::thread => std::terminate).
 *   3. `sh_start` reporting success when the hook thread never installed the hooks.
 *
 * Each cycle exercises one combination and prints PASS/FAIL. The process exiting normally is
 * itself part of the assertion: the crash paths are access violations, not clean returns.
 *
 * Build: g++ -std=c++17 -O2 test_lifecycle.cpp -o test_lifecycle.exe -L. -lSelectionHook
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
    printf("%-52s %s%s%s\n", what, ok ? "PASS" : "FAIL", detail ? "  " : "", detail ? detail : "");
    fflush(stdout);
    if (!ok)
        ++g_failures;
}

int main()
{
    // --- 1) destroy immediately after an async stop -------------------------------
    for (int i = 0; i < 20; ++i)
    {
        void* h = sh_create();
        if (!h)
        {
            Check("create", false);
            return 1;
        }
        if (!sh_start(h, OnSel, OnMouse, OnKey, nullptr))
        {
            Check("start", false, sh_last_error(h));
            sh_destroy(h);
            return 1;
        }
        sh_stop_async(h);
        // No wait: this is exactly the race that used to free the object under the helper.
        sh_destroy(h);
    }
    Check("destroy right after stop_async (20x)", true);

    // --- 2) start again while the previous stop is still tearing down --------------
    for (int i = 0; i < 20; ++i)
    {
        void* h = sh_create();
        if (!sh_start(h, OnSel, OnMouse, OnKey, nullptr))
        {
            Check("start (cycle 2)", false, sh_last_error(h));
            sh_destroy(h);
            return 1;
        }
        sh_stop_async(h);
        // Start immediately: Start must wait for the in-flight teardown instead of
        // overwriting a joinable thread.
        if (!sh_start(h, OnSel, OnMouse, OnKey, nullptr))
        {
            Check("restart during stop", false, sh_last_error(h));
            sh_destroy(h);
            return 1;
        }
        sh_stop(h);
        sh_destroy(h);
    }
    Check("restart during async stop (20x)", true);

    // --- 3) repeated toggle: enabled -> disabled -> enabled ------------------------
    void* h = sh_create();
    for (int i = 0; i < 30; ++i)
    {
        if (!sh_start(h, OnSel, OnMouse, OnKey, nullptr))
        {
            Check("toggle start", false, sh_last_error(h));
            sh_destroy(h);
            return 1;
        }
        if (!sh_is_running(h))
        {
            Check("toggle: running after start", false);
            sh_destroy(h);
            return 1;
        }
        sh_stop_async(h);
        // Wait for the stop to complete the same way the host's next settings save would.
        for (int spin = 0; spin < 200 && sh_is_running(h); ++spin)
            Sleep(5);
        if (sh_is_running(h))
        {
            Check("toggle: stopped", false, "still running after 1s");
            sh_destroy(h);
            return 1;
        }
    }
    sh_destroy(h);
    Check("toggle 30x", true);

    // --- 4) empty clipboard write must not wipe the clipboard ---------------------
    {
        void* h = sh_create();
        if (!sh_start(h, OnSel, OnMouse, OnKey, nullptr))
        {
            Check("clipboard start", false, sh_last_error(h));
            sh_destroy(h);
            return 1;
        }
        sh_write_clipboard(h, "sentinel-value");
        Sleep(120);
        int empty = sh_write_clipboard(h, "");
        Sleep(120);
        const char* readBack = sh_read_clipboard(h);
        bool intact = readBack && strcmp(readBack, "sentinel-value") == 0;
        Check("empty clipboard write is refused", empty == 0);
        Check("clipboard still holds the previous value", intact, readBack ? readBack : "(null)");
        sh_stop(h);
        sh_destroy(h);
    }

    printf("\n%s (%d failure%s)\n", g_failures ? "FAILED" : "ALL PASSED", g_failures,
           g_failures == 1 ? "" : "s");
    return g_failures ? 1 : 0;
}
