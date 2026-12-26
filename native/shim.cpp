/**
 * C ABI shim over the selection-hook Windows engine.
 *
 * Ported from selection_hook.cc (MIT, 0xfullex): the N-API class is replaced by a
 * plain C handle, the Node ThreadSafeFunctions by an internal dispatch thread, and
 * the N-API worker (core/worker.cc) by a compact MTA worker that reuses the same
 * SelectionEngine. Gesture detection and hook callbacks preserve the original logic.
 */
#define WIN32_LEAN_AND_MEAN 1

#include <initguid.h>  // instantiate DEFINE_GUIDs (CLSID_CUIAutomation, IID_IUIAutomation)

#include <ole2.h>
#include <UIAutomation.h>
#include <process.h>
#include <windows.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "core/engine.h"
#include "core/types.h"
#include "lib/keyboard.h"
#include "lib/utils.h"
#include "shim.h"

#pragma comment(lib, "UIAutomationCore.lib")
#pragma comment(lib, "User32.lib")
#pragma comment(lib, "Shell32.lib")

// ---- gesture constants (mirror the original) ----
static constexpr int MIN_DRAG_DISTANCE = 8;
static constexpr DWORD MAX_DRAG_TIME_MS = 8000;
static constexpr int DOUBLE_CLICK_MAX_DISTANCE = 3;
static constexpr DWORD DOUBLE_CLICK_TIME_MS = 500;

static bool DebugEnabled()
{
    static int v = -1;
    if (v < 0)
    {
        char buf[8] = {0};
        v = (GetEnvironmentVariableA("SH_DEBUG", buf, sizeof(buf)) > 0 && buf[0] == '1') ? 1 : 0;
    }
    return v == 1;
}
#define SHDBG(...)                       \
    do                                   \
    {                                    \
        if (DebugEnabled())              \
        {                                \
            fprintf(stderr, __VA_ARGS__); \
            fprintf(stderr, "\n");       \
            fflush(stderr);              \
        }                                \
    } while (0)

static const char* StageName(RetrievalStage s)
{
    switch (s)
    {
        case RetrievalStage::Idle: return "Idle";
        case RetrievalStage::ProgramName: return "ProgramName";
        case RetrievalStage::UIAutomation: return "UIAutomation";
        case RetrievalStage::Accessible: return "Accessible";
        case RetrievalStage::Clipboard: return "Clipboard";
        case RetrievalStage::ClipboardPoll: return "ClipboardPoll";
        case RetrievalStage::Complete: return "Complete";
    }
    return "?";
}

//============================================================================
// UTF-8 helpers
//============================================================================
static std::string WideToUtf8(const std::wstring& w)
{
    if (w.empty())
        return std::string();
    int need = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    if (need <= 0)
        return std::string();
    std::string out((size_t)need, '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), &out[0], need, nullptr, nullptr);
    return out;
}

static std::wstring Utf8ToWide(const char* s)
{
    if (!s || !*s)
        return std::wstring();
    int need = MultiByteToWideChar(CP_UTF8, 0, s, -1, nullptr, 0);
    if (need <= 0)
        return std::wstring();
    std::wstring out((size_t)(need - 1), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s, -1, &out[0], need);
    return out;
}

//============================================================================
// Captured hook events (value-only)
//============================================================================
struct MouseCtx
{
    WPARAM event;
    LONG ptX, ptY;
    DWORD mouseData;
    DWORD timestampMs;
    DWORD buttonMask;
    DWORD modifierMask;
    HCURSOR cursorHandle;
    HWND windowHandler;
    RECT windowRect;
    DWORD clipboardSequence;
    bool hasWindowRect;
    /// Short label for the diagnostic ring buffer ("down", "up", "move", …). Carried as a
    /// fixed array because the hook callback must not touch anything that can allocate.
    char tag[8];
};

struct KeyCtx
{
    WPARAM event;
    DWORD vkCode;
    DWORD scanCode;
    DWORD flags;
};

struct QueuedEvent
{
    bool isMouse;
    MouseCtx mouse;
    KeyCtx key;
};

//============================================================================
// Shim instance
//============================================================================

/**
 * Create a UIAutomation client with a bounded connection timeout.
 *
 * By default a UIAutomation call blocks for as long as the target application takes to
 * answer — a hung or busy application (or a provider that never responds) blocks the caller
 * indefinitely. In this app that caller is the retrieval worker: once stuck, `busy_` stays
 * true, every later gesture is dropped, and stopping the hook joins a thread that never
 * returns, freezing the whole UI.
 *
 * `IUIAutomation2::put_ConnectionTimeout` (Windows 8+) caps how long a cross-process call may
 * take. `IUIAutomation` is the base interface, so the extended interface is queried from the
 * same object; if the OS predates IUIAutomation2 the call is simply skipped.
 */
static void ApplyUiaTimeouts(IUIAutomation* uia)
{
    if (!uia)
        return;
    constexpr DWORD kConnectionTimeoutMs = 2000;
    constexpr DWORD kTransactionTimeoutMs = 5000;

    IUIAutomation2* uia2 = nullptr;
    if (SUCCEEDED(uia->QueryInterface(__uuidof(IUIAutomation2), (void**)&uia2)) && uia2)
    {
        uia2->put_ConnectionTimeout(kConnectionTimeoutMs);
        uia2->put_TransactionTimeout(kTransactionTimeoutMs);
        uia2->Release();
    }
}

/// Create a UIAutomation client, applying the timeouts above. Returns null on failure.
static IUIAutomation* CreateUiaAutomation()
{
    IUIAutomation* uia = nullptr;
    HRESULT hr = CoCreateInstance(__uuidof(CUIAutomation), nullptr, CLSCTX_INPROC_SERVER, __uuidof(IUIAutomation),
                                  (void**)&uia);
    if (FAILED(hr) || !uia)
        return nullptr;
    ApplyUiaTimeouts(uia);
    return uia;
}

class SelHook
{
  public:
    SelHook() = default;
    ~SelHook()
    {
        // An async stop may still be inside Stop() using this object. Join it before any
        // member is destroyed: `sh_destroy` used to delete the object while that helper thread
        // was still running, which is a use-after-free.
        WaitForStopped();
        Shutdown();
    }

    int Start(SSelectionCb onSel, SMouseCb onMouse, SKeyCb onKey, void* user)
    {
        if (running_.load())
            return 1;
        // A restart issued while an async stop is still tearing down must wait for it. Without
        // this, `hookThread_ = std::thread(...)` assigned a joinable thread (std::terminate) or
        // the new run raced the old one's teardown.
        WaitForStopped();
        // Leftovers from a previous Start that failed halfway (worker started, events missing):
        // join them so this run starts from a clean slate.
        JoinThreads();

        onSel_ = onSel;
        onMouse_ = onMouse;
        onKey_ = onKey;
        user_ = user;
        SetError(std::string());

        EnableDpiAwareness();

        {
            std::lock_guard<std::mutex> lk(queueMutex_);
            queue_.clear();
        }
        dispatchStop_.store(false);
        {
            // Gesture state belongs to one run; a stale clipboard sequence from before the stop
            // would make the first automatic retrieval think the user already copied.
            std::lock_guard<std::mutex> lk(gestureMutex_);
            lastMouseDownPos_ = {0, 0};
            lastMouseUpPos_ = {0, 0};
            lastLastMouseUpPos_ = {0, 0};
            lastMouseDownTime_ = 0;
            lastMouseUpTime_ = 0;
            isLastValidClick_ = false;
            lastWindowHandler_ = nullptr;
            hasLastWindowRect_ = false;
            mouseDownCursor_ = nullptr;
            mouseUpCursor_ = nullptr;
            clipboardSequence_ = 0;
        }
        sequence_.store(0);

        if (!worker_.Start(this))
        {
            SetError("failed to start retrieval worker");
            return 0;
        }

        stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        readyEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        reinstallEvent_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (!stopEvent_ || !readyEvent_ || !reinstallEvent_)
        {
            SetError("failed to create events");
            JoinThreads();
            return 0;
        }
        running_.store(true);
        dispatchThread_ = std::thread(&SelHook::DispatchLoop, this);
        hookThread_ = std::thread(&SelHook::HookThreadProc, this);
        // The hook thread signals readiness only after installing the hooks, so a timeout here
        // means the engine is not usable. `Start` used to return success unconditionally, which
        // reported a running engine that could never deliver a selection.
        DWORD ready = WaitForSingleObject(readyEvent_, 3000);
        if (ready != WAIT_OBJECT_0)
        {
            SetError("hook thread did not initialise");
            Stop();
            return 0;
        }
        // At least the mouse hook is required: keyboard-only cannot detect a selection.
        if (!mouseHook_.load())
        {
            SetError("failed to install the mouse hook");
            Stop();
            return 0;
        }
        return 1;
    }

    void Stop()
    {
        if (!running_.exchange(false))
            return;

        // Stop the hooks first so no new gesture is enqueued. Both joins below are bounded by
        // the hook/worker loops checking their own flags, but the worker can be inside a COM
        // call to a third-party application. That call now has a connection timeout (see
        // ApplyUiaTimeouts), and the engine receives a cancellation token, so the joins are
        // expected to return promptly — but they are still joins on the CALLING thread.
        //
        // The caller is the Tauri UI thread when the tray item is toggled, so anything that
        // blocks here freezes the whole app (tray menu stops opening, windows stop repainting).
        // `StopAsync` therefore does the teardown on a helper thread.
        JoinThreads();
    }

    /// Join every engine thread and release the per-run handles.
    ///
    /// Shared by `Stop` and the failure path of `Start`, so a half-started engine cannot leave
    /// a joinable thread behind (assigning over one calls `std::terminate`).
    void JoinThreads()
    {
        if (stopEvent_)
            SetEvent(stopEvent_);
        dispatchStop_.store(true);
        dispatchCv_.notify_all();
        worker_.CancelCurrent();

        if (hookThread_.joinable())
            hookThread_.join();
        if (dispatchThread_.joinable())
            dispatchThread_.join();
        worker_.Stop();

        if (stopEvent_)
        {
            CloseHandle(stopEvent_);
            stopEvent_ = nullptr;
        }
        if (readyEvent_)
        {
            CloseHandle(readyEvent_);
            readyEvent_ = nullptr;
        }
        if (reinstallEvent_)
        {
            CloseHandle(reinstallEvent_);
            reinstallEvent_ = nullptr;
        }
    }

    /**
     * Run `Stop` on a helper thread so the caller never waits.
     *
     * Used by the host when the stop originates on its UI thread (tray toggle): a join that
     * waits on a third-party COM call there would freeze the whole application.
     *
     * The thread is a member, not a detached lambda, so `WaitForStopped` can join it. Detaching
     * meant `sh_destroy` deleted the object while the helper was still using it (UAF).
     */
    void StopAsync()
    {
        bool expected = false;
        if (!stopping_.compare_exchange_strong(expected, true))
            return;
        // Join a previously finished helper before reusing the member.
        if (stopThread_.joinable())
            stopThread_.join();
        stopThread_ = std::thread([this] {
            Stop();
            stopping_.store(false);
        });
    }

    /// Block until an in-progress async stop has fully finished.
    void WaitForStopped()
    {
        if (stopThread_.joinable())
            stopThread_.join();
        while (stopping_.load())
            Sleep(1);
    }

    void Shutdown() { Stop(); }

    /// Diagnostics for hosts and tests (see `sh_worker_health`).
    void WorkerHealth(int32_t* busy, int32_t* timedOut, int32_t* recovered) const
    {
        worker_.Health(busy, timedOut, recovered);
    }

    /// Ask the hook thread to reinstall the hooks. Returns the current mouse-hook state.
    ///
    /// The install happens on the hook thread (see `CheckHooks`); this only raises the flag and
    /// briefly waits so the caller learns whether the hook is installed.
    int32_t ReinstallHooks()
    {
        if (!running_.load() || !reinstallEvent_)
            return 0;
        SetEvent(reinstallEvent_);
        for (int i = 0; i < 100; ++i)
            Sleep(5);
        return mouseHook_.load() ? 1 : 0;
    }

    bool IsRunning() const { return running_.load(); }

    // ---- config ----
    void SetPassive(bool p) { passiveMode_.store(p); }
    void SetClipboardEnabled(bool e) { clipboardEnabled_.store(e); }
    void EnableMouseMove(bool e) { mouseMoveEnabled_.store(e); }
    void SetGlobalFilter(int mode, const std::vector<std::string>& list)
    {
        std::lock_guard<std::mutex> lk(configMutex_);
        globalFilterMode_ = (FilterMode)mode;
        globalFilterList_ = list;
    }
    void SetClipboardFilter(int mode, const std::vector<std::string>& list)
    {
        std::lock_guard<std::mutex> lk(configMutex_);
        clipboardFilterMode_ = (FilterMode)mode;
        clipboardFilterList_ = list;
    }
    void SetFineTuned(int type, const std::vector<std::string>& list)
    {
        std::lock_guard<std::mutex> lk(configMutex_);
        if (type == SH_FTL_EXCLUDE_CLIPBOARD_CURSOR_DETECT)
            ftlExcludeCursor_ = list;
        else if (type == SH_FTL_INCLUDE_CLIPBOARD_DELAY_READ)
            ftlIncludeDelay_ = list;
    }

    SelectionConfigSnapshot BuildConfig(bool triggeredByUser) const
    {
        SelectionConfigSnapshot c;
        std::lock_guard<std::mutex> lk(configMutex_);
        c.clipboardEnabled = clipboardEnabled_.load();
        c.triggeredByUser = triggeredByUser;
        c.clipboardFilterMode = clipboardFilterMode_;
        c.clipboardFilterList = clipboardFilterList_;
        c.globalFilterMode = globalFilterMode_;
        c.globalFilterList = globalFilterList_;
        c.excludeClipboardCursorDetect = ftlExcludeCursor_;
        c.includeClipboardDelayRead = ftlIncludeDelay_;
        {
            // The cursors and the clipboard sequence are written by the dispatch thread.
            std::lock_guard<std::mutex> gl(gestureMutex_);
            c.mouseDownCursor = mouseDownCursor_;
            c.mouseUpCursor = mouseUpCursor_;
            c.clipboardSequence = clipboardSequence_;
        }
        return c;
    }

    bool GetCurrentSelection(TextSelectionInfo& info)
    {
        HWND hwnd = GetForegroundWindow();
        if (!hwnd)
            return false;
        bool expected = false;
        if (!syncInFlight_.compare_exchange_strong(expected, true))
            return false;
        struct Guard
        {
            std::atomic<bool>* f;
            ~Guard() { f->store(false); }
        } g{&syncInFlight_};

        // UIAutomation is apartment-bound: the client must be created AND released on the same
        // thread. A client cached in `Start()` belonged to the thread that started the engine,
        // while `sh_get_current_selection` is called from whatever thread the host uses, and
        // `Stop()` released it on a third one. Create it here instead; the engine's own worker
        // (the path the app actually uses) has its own MTA client.
        HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        const bool uninit = SUCCEEDED(hr);
        IUIAutomation* uia = CreateUiaAutomation();

        SelectionConfigSnapshot config = BuildConfig(true);
        SelectionEngine engine(uia);
        DWORD endSeq = config.clipboardSequence;
        CONTROLTYPEID endType = uiaControlType_;
        std::atomic<RetrievalStage> stage{RetrievalStage::Idle};
        bool ok = engine.GetSelectedText(hwnd, info, config, ClipboardLockMode::TryOnly, nullptr, &stage, &endSeq,
                                         &endType);
        SHDBG("sync: hwnd=%p automation=%p ok=%d textLen=%d stage=%s", (void*)hwnd, (void*)uia, (int)ok,
              (int)info.text.size(), StageName(stage.load()));
        {
            std::lock_guard<std::mutex> gl(gestureMutex_);
            clipboardSequence_ = endSeq;
        }
        uiaControlType_ = endType;
        if (uia)
            uia->Release();
        if (uninit)
            CoUninitialize();
        return ok;
    }

    /**
     * Queue a retrieval on the worker thread and deliver the result through the normal
     * selection callback.
     *
     * The host uses this instead of `GetCurrentSelection` so no COM/UIA call ever runs on
     * its UI thread: a busy or hung foreground application makes a synchronous retrieval
     * block for an unbounded time, which is what froze the whole app when the tray menu
     * was used.
     */
    bool RequestSelection(bool triggeredByUser)
    {
        if (!running_.load())
            return false;
        HWND fg = GetForegroundWindow();
        if (!fg)
            return false;
        SelectionRequest req;
        req.sequence = sequence_.fetch_add(1) + 1;
        req.retrievalHwnd = fg;
        req.detectionType = SelectionDetectType::None;
        {
            std::lock_guard<std::mutex> gl(gestureMutex_);
            req.mouseDownPos = lastMouseDownPos_;
            req.mouseUpPos = lastMouseUpPos_;
            req.previousMouseUpPos = lastLastMouseUpPos_;
        }
        req.config = BuildConfig(triggeredByUser);
        bool ok = worker_.Enqueue(req);
        SHDBG("request-selection: hwnd=%p user=%d ok=%d", (void*)fg, (int)triggeredByUser, (int)ok);
        return ok;
    }

    bool WriteClipboard(const std::wstring& text) { return SelectionEngine::TryWriteClipboard(text); }
    bool ReadClipboard(std::wstring& out) { return SelectionEngine::TryReadClipboard(out); }

    /// Copy of the last error, taken under the same lock `SetError` uses. Returning a reference
    /// let another thread overwrite the string while `sh_last_error`'s caller was reading it.
    std::string LastError() const
    {
        std::lock_guard<std::mutex> lk(configMutex_);
        return lastError_;
    }

    // ---- called from worker thread ----
    void EmitSelection(const TextSelectionInfo& info)
    {
        if (!onSel_)
            return;
        std::string text = WideToUtf8(info.text);
        std::string prog = WideToUtf8(info.programName);
        SSelectionOut out;
        memset(&out, 0, sizeof(out));
        out.text = text.c_str();
        out.programName = prog.c_str();
        out.startTop = {info.startTop.x, info.startTop.y};
        out.startBottom = {info.startBottom.x, info.startBottom.y};
        out.endTop = {info.endTop.x, info.endTop.y};
        out.endBottom = {info.endBottom.x, info.endBottom.y};
        out.mousePosStart = {info.mousePosStart.x, info.mousePosStart.y};
        out.mousePosEnd = {info.mousePosEnd.x, info.mousePosEnd.y};
        out.method = (int)info.method;
        out.posLevel = (int)info.posLevel;
        onSel_(&out, user_);
    }

    void SetError(const std::string& e)
    {
        std::lock_guard<std::mutex> lk(configMutex_);
        lastError_ = e;
    }

  private:
    // ---- MTA retrieval worker ----
    class Worker
    {
      public:
        bool Start(SelHook* owner)
        {
            owner_ = owner;
            std::unique_lock<std::mutex> lk(m_);
            // Reset every piece of per-run state. Without this a restart after Stop saw
            // stop_ == true (the worker exited immediately) or a stale ready_ (Start returned
            // before the new thread had initialised COM), which made the hook silently stop
            // delivering selections after the engine had been toggled off and on.
            stop_ = false;
            failed_ = false;
            ready_ = false;
            hasPending_ = false;
            stopToken_.store(false);
            busy_.store(false);
            busySinceMs_.store(0);
            thread_ = std::thread(&Worker::ThreadMain, this);
            cvReady_.wait_for(lk, std::chrono::seconds(5), [this] { return ready_ || failed_; });
            // A timeout is a failure. Returning true here made `Start` report a running engine
            // whose worker had never initialised COM, so every selection was silently dropped.
            if (!ready_ || failed_)
            {
                stop_ = true;
                cv_.notify_all();
                lk.unlock();
                if (thread_.joinable())
                    thread_.join();
                return false;
            }
            return true;
        }

        void Stop()
        {
            {
                std::lock_guard<std::mutex> lk(m_);
                stop_ = true;
                stopToken_.store(true);
                cv_.notify_all();
            }
            if (thread_.joinable())
                thread_.join();
        }

        /// Ask the in-flight retrieval to give up without tearing the worker down.
        ///
        /// Used when a retrieval has been running long enough that it is almost certainly
        /// stuck in a provider's COM call: the engine polls this token between steps, so a
        /// clipboard-lock wait or a delay sleep aborts promptly.
        void CancelCurrent()
        {
            stopToken_.store(true);
        }

        bool Enqueue(const SelectionRequest& req)
        {
            std::lock_guard<std::mutex> lk(m_);
            if (stop_ || hasPending_)
                return false;
            pending_ = req;
            hasPending_ = true;
            cv_.notify_all();
            return true;
        }

        bool Busy() const { return busy_.load(); }

        /// How long a retrieval may run before the watchdog declares the provider hung.
        ///
        /// A legitimate retrieval finishes in tens of milliseconds; the clipboard fallback
        /// (save -> synthesise Ctrl+Insert -> poll 100 ms -> read -> restore) is the slowest
        /// path and still stays well under this. Anything beyond it is a provider that never
        /// answered, and waiting for it is what made selection stop working for the rest of
        /// the session.
        static constexpr std::chrono::milliseconds WATCHDOG_LIMIT{3000};
        /// Extra grace before the worker is declared unrecoverable and respawned.
        static constexpr std::chrono::milliseconds WATCHDOG_GRACE{2000};

        /**
         * Abandon a retrieval that has been running far too long and make the worker usable
         * again.
         *
         * `busy_` is cleared here rather than waiting for the stuck call to return: a provider
         * stuck in `AccessibleObjectFromWindow` or a blocked clipboard lock may never return,
         * and until `busy_` clears every later gesture is dropped — the "selection stops
         * working, only a restart fixes it" symptom. The engine still holds `stopToken_` and
         * gives up as soon as it regains control, so the orphaned call cannot deliver a stale
         * result.
         *
         * If even that does not restore service (the COM call is wedged inside the provider and
         * never returns), `recover()` respawns the worker thread outright.
         */
        void Watchdog()
        {
            if (!busy_.load())
            {
                timedOut_.store(false);
                return;
            }
            const long long started = busySinceMs_.load();
            if (started == 0)
                return;
            const long long elapsed = NowMs() - started;
            if (elapsed < WATCHDOG_LIMIT.count())
                return;

            // 1) Tell the engine to give up at its next checkpoint.
            stopToken_.store(true);

            if (elapsed < WATCHDOG_LIMIT.count() + WATCHDOG_GRACE.count())
            {
                // 2) Release the gate so the next gesture is accepted. `busy_` is set again by
                //    the worker when it picks up the queued request, so this only opens the gate
                //    — it does not claim the in-flight call finished.
                if (!timedOut_.exchange(true))
                    busy_.store(false);
                return;
            }

            // 3) The provider never returned. Respawn the worker thread.
            SHDBG("watchdog: retrieval stuck for %lldms, respawning the worker", elapsed);
            respawnPending_.store(true);
            stopToken_.store(true);
            busy_.store(false);
        }

        /// True when `Watchdog` has already declared the current retrieval hung.
        bool TimedOut() const { return timedOut_.load(); }

        /// Set by `Watchdog` when the worker thread itself has to be replaced.
        bool RespawnPending() const { return respawnPending_.load(); }

        /**
         * Replace the worker thread after a wedged retrieval.
         *
         * The old thread is abandoned rather than joined: joining would block the caller on
         * exactly the call that is never returning, which is the deadlock being fixed. It was
         * told to stop via `stopToken_` and owns no state the new thread needs; the process keeps
         * it until exit, which is the same trade the engine already makes for a hung provider.
         */
        bool Recover()
        {
            if (!respawnPending_.exchange(false))
                return false;
            SHDBG("worker: recovering from a wedged retrieval");
            {
                std::lock_guard<std::mutex> lk(m_);
                stop_ = false;
                failed_ = false;
                ready_ = false;
                hasPending_ = false;
                stopToken_.store(false);
                busy_.store(false);
                busySinceMs_.store(0);
                timedOut_.store(false);
            }
            // Build the replacement BEFORE releasing the old handle, so a failure here leaves
            // the object in a known state instead of a dangling thread.
            if (thread_.joinable())
                thread_.detach();
            thread_ = std::thread(&Worker::ThreadMain, this);
            recoveredCount_.fetch_add(1);
            std::unique_lock<std::mutex> lk(m_);
            cvReady_.wait_for(lk, std::chrono::seconds(5), [this] { return ready_ || failed_; });
            return ready_ && !failed_;
        }

        void Health(int32_t* busy, int32_t* timedOut, int32_t* recovered) const
        {
            if (busy) *busy = busy_.load() ? 1 : 0;
            if (timedOut) *timedOut = timedOut_.load() ? 1 : 0;
            if (recovered) *recovered = recoveredCount_.load();
        }

        void CancelIfRunningTooLong(std::chrono::milliseconds limit)
        {
            if (!busy_.load())
                return;
            const long long started = busySinceMs_.load();
            if (started == 0)
                return;
            const long long now = NowMs();
            if (now - started < limit.count())
                return;
            SHDBG("worker: running for %lldms, cancelling", now - started);
            stopToken_.store(true);
        }

        bool BusyTooLong(std::chrono::milliseconds limit) const
        {
            if (!busy_.load())
                return false;
            const long long started = busySinceMs_.load();
            return started != 0 && NowMs() - started >= limit.count();
        }

        static long long NowMs()
        {
            using namespace std::chrono;
            return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
        }

      private:
        void ThreadMain()
        {
            HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
            if (FAILED(hr))
            {
                std::lock_guard<std::mutex> lk(m_);
                failed_ = true;
                cvReady_.notify_all();
                return;
            }
            IUIAutomation* uia = CreateUiaAutomation();
            {
                std::lock_guard<std::mutex> lk(m_);
                failed_ = !uia;
                // `ready_` must be set on success: the waiter in Start() waits for
                // `ready_ || failed_`, and leaving it false made every start block for the
                // full 5s timeout even though the worker was healthy — 5s of frozen UI on
                // each re-enable (and, before settings_set became async, a visible freeze).
                ready_ = !failed_;
                cvReady_.notify_all();
            }
            if (!uia)
            {
                CoUninitialize();
                return;
            }

            SelectionEngine engine(uia);
            std::unique_lock<std::mutex> lk(m_);
            while (!stop_)
            {
                cv_.wait(lk, [this] { return stop_ || hasPending_; });
                if (stop_)
                    break;
                SelectionRequest req = pending_;
                hasPending_ = false;
                stopToken_.store(false);
                lk.unlock();
                busySinceMs_.store(NowMs());
                busy_.store(true);
                {
                    HWND fgw = GetForegroundWindow();
                    char cls[128] = {0}, fcls[128] = {0};
                    if (req.retrievalHwnd) GetClassNameA(req.retrievalHwnd, cls, sizeof(cls));
                    if (fgw) GetClassNameA(fgw, fcls, sizeof(fcls));
                    SHDBG("worker: req hwnd=%p class=%s | foreground=%p class=%s same=%d", (void*)req.retrievalHwnd, cls,
                          (void*)fgw, fcls, (int)(fgw == req.retrievalHwnd));
                }
                if (DebugEnabled())
                {
                    HCURSOR beam = LoadCursor(NULL, IDC_IBEAM);
                    HCURSOR arrow = LoadCursor(NULL, IDC_ARROW);
                    SHDBG("worker: cursors down=%p up=%p | beam=%p arrow=%p", (void*)req.config.mouseDownCursor,
                          (void*)req.config.mouseUpCursor, (void*)beam, (void*)arrow);
                }
                if (IsWindow(req.retrievalHwnd))
                {
                    TextSelectionInfo info;
                    DWORD endSeq = req.config.clipboardSequence;
                    CONTROLTYPEID endType = UIA_WindowControlTypeId;
                    std::atomic<RetrievalStage> stage{RetrievalStage::Idle};
                    bool ok = engine.GetSelectedText(req.retrievalHwnd, info, req.config,
                                                     ClipboardLockMode::InterruptibleWait, &stopToken_, &stage, &endSeq,
                                                     &endType);
                    SHDBG("worker: GetSelectedText ok=%d textLen=%d method=%d posLevel=%d stage=%d stageName=%s",
                          (int)ok, (int)info.text.size(), (int)info.method, (int)info.posLevel, (int)stage.load(),
                          StageName(stage.load()));
                    if (ok && owner_)
                        owner_->EmitSelection(info);
                }
                busySinceMs_.store(0);
                busy_.store(false);
                timedOut_.store(false);
                lk.lock();
            }
            uia->Release();
            CoUninitialize();
        }

        SelHook* owner_ = nullptr;
        std::thread thread_;
        std::mutex m_;
        std::condition_variable cv_;
        std::condition_variable cvReady_;
        bool ready_ = false;
        bool failed_ = false;
        bool stop_ = false;
        bool hasPending_ = false;
        std::atomic<bool> busy_{false};
        /// Set once `Watchdog` has declared the current retrieval hung. Cleared when a retrieval
        /// completes normally, so a late recovery does not keep flagging a healthy worker.
        std::atomic<bool> timedOut_{false};
        /// Set by `Watchdog` when the thread must be replaced by `Recover`.
        std::atomic<bool> respawnPending_{false};
        /// Diagnostic: how many times `Recover` respawned the thread.
        std::atomic<int32_t> recoveredCount_{0};
        /// When the current retrieval started (steady-clock ms, 0 = idle). Lets the host spot
        /// a retrieval that has been stuck for a long time instead of silently dropping every
        /// later selection.
        std::atomic<long long> busySinceMs_{0};
        /// Cancellation token handed to the engine so a retrieval blocked on the clipboard
        /// lock (or on a slow provider's delays) can give up. Without it the engine's
        /// `IsStopping()` was always false and `GetTextViaClipboard` could spin on the
        /// clipboard lock forever, which also made `Stop()`'s join hang the caller.
        std::atomic<bool> stopToken_{false};
        SelectionRequest pending_;
    };

    // ---- hook thread ----
    void HookThreadProc()
    {
        MSG msg = {};
        PeekMessageW(&msg, nullptr, WM_USER, WM_USER, PM_NOREMOVE);

        InstallHooks();
        // Signal only AFTER the hooks are installed: `Start` uses this to decide whether the
        // engine can actually deliver anything.
        SetEvent(readyEvent_);

        HANDLE stop = stopEvent_;
        if (!stop)
            return;
        HANDLE handles[2] = {stop, reinstallEvent_};
        DWORD waitFlags = MWMO_INPUTAVAILABLE;
        for (;;)
        {
            DWORD r = MsgWaitForMultipleObjectsEx(reinstallEvent_ ? 2 : 1, handles, INFINITE, QS_ALLINPUT, waitFlags);
            if (r == WAIT_OBJECT_0)
                break;
            if (reinstallEvent_ && r == WAIT_OBJECT_0 + 1)
            {
                // Reinstall on THIS thread: that is the thread whose message queue the hook
                // callbacks are delivered to.
                ResetEvent(reinstallEvent_);
                InstallHooks();
                continue;
            }
            if (r == WAIT_OBJECT_0 + (reinstallEvent_ ? 2 : 1))
            {
                BOOL found = PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE);
                if (found && msg.message == WM_QUIT)
                    break;
                waitFlags = found ? MWMO_INPUTAVAILABLE : 0;
                continue;
            }
            break;
        }
        HHOOK mh = mouseHook_.exchange(nullptr);
        if (mh)
            UnhookWindowsHookEx(mh);
        HHOOK kh = keyboardHook_.exchange(nullptr);
        if (kh)
            UnhookWindowsHookEx(kh);
    }

    /// Install (or reinstall) both low-level hooks.
    ///
    /// Called from the hook thread at startup and again by `CheckHooks` after the system has
    /// silently removed them.
    void InstallHooks()
    {
        HHOOK oldM = mouseHook_.exchange(SetWindowsHookExW(WH_MOUSE_LL, &SelHook::MouseProc, nullptr, 0));
        if (oldM)
            UnhookWindowsHookEx(oldM);
        HHOOK oldK = keyboardHook_.exchange(SetWindowsHookExW(WH_KEYBOARD_LL, &SelHook::KeyboardProc, nullptr, 0));
        if (oldK)
            UnhookWindowsHookEx(oldK);
        if (!mouseHook_.load())
            fprintf(stderr, "[shim] WH_MOUSE_LL install failed: %lu\n", GetLastError());
        if (!keyboardHook_.load())
            fprintf(stderr, "[shim] WH_KEYBOARD_LL install failed: %lu\n", GetLastError());
        SetError(mouseHook_.load() ? std::string() : std::string("failed to install the mouse hook"));
    }

    /**
     * Ask the hook thread to reinstall the hooks if they are gone.
     *
     * The install itself MUST happen on the hook thread: a low-level hook delivers its
     * callbacks to the message queue of the thread that installed it. Installing from the
     * dispatch thread — which has no message loop — produced a hook that was registered but
     * whose callbacks were never pumped, so every event was silently lost.
     *
     * Windows gives no notification when it removes a hook whose callback exceeded
     * `LowLevelHooksTimeout`, and `IsRunning()` keeps returning true, so a live pointer position
     * the hook never reported is the only signal available. A false positive only costs one
     * cheap reinstall.
     */
    void CheckHooks()
    {
        if (!running_.load() || !hookThread_.joinable() || !reinstallEvent_)
            return;
        POINT now{};
        if (!GetCursorPos(&now))
            return;
        // Compare per axis: adding the deltas would cancel out a diagonal move.
        const bool moved = now.x != hookSeenPos_.x || now.y != hookSeenPos_.y;
        if (!moved)
        {
            hookBlindTicks_ = 0;
            return;
        }
        if (++hookBlindTicks_ < 3)
            return;
        hookBlindTicks_ = 0;
        hookSeenPos_ = now;
        SHDBG("hooks: pointer moved to (%ld,%ld) without an event — asking for a reinstall", (long)now.x, (long)now.y);
        // The hook thread owns the install; this only raises the flag it waits on.
        SetEvent(reinstallEvent_);
    }

    static LRESULT CALLBACK MouseProc(int nCode, WPARAM wParam, LPARAM lParam)
    {
        SelHook* self = instance_.load();
        if (nCode == HC_ACTION && self && self->running_.load())
        {
            MSLLHOOKSTRUCT* mi = (MSLLHOOKSTRUCT*)lParam;
            // This callback must never block. Windows removes a low-level hook silently when
            // its callback takes longer than LowLevelHooksTimeout (~300 ms) and does not report
            // it — the hook simply stops firing until the process restarts.
            //
            // Everything that can block therefore happens on the dispatch thread:
            // WindowFromPoint/GetWindowRect/GetForegroundWindow are cross-process window
            // manager queries that stall while the target application is hung, and they used to
            // run right here. What is left is atomics and one queue push.
            const char* tag = "other";
            switch (wParam)
            {
                case WM_LBUTTONDOWN: self->statDown_.fetch_add(1); tag = "down"; break;
                case WM_LBUTTONUP: self->statUp_.fetch_add(1); tag = "up"; break;
                case WM_MOUSEMOVE: self->statMove_.fetch_add(1); tag = "move"; break;
                case WM_MOUSEWHEEL:
                case WM_MOUSEHWHEEL: self->statWheel_.fetch_add(1); tag = "wheel"; break;
                default: break;
            }
            switch (wParam)
            {
                case WM_LBUTTONDOWN: self->buttonFlag_.fetch_or(0x01u); break;
                case WM_LBUTTONUP: self->buttonFlag_.fetch_and(~0x01u); break;
                case WM_RBUTTONDOWN: self->buttonFlag_.fetch_or(0x02u); break;
                case WM_RBUTTONUP: self->buttonFlag_.fetch_and(~0x02u); break;
                case WM_MBUTTONDOWN: self->buttonFlag_.fetch_or(0x04u); break;
                case WM_MBUTTONUP: self->buttonFlag_.fetch_and(~0x04u); break;
                default: break;
            }

            bool isMove = (wParam == WM_MOUSEMOVE);
            if (!(isMove && !self->mouseMoveEnabled_.load()))
            {
                MouseCtx c;
                memset(&c, 0, sizeof(c));
                c.event = wParam;
                c.ptX = mi->pt.x;
                c.ptY = mi->pt.y;
                c.mouseData = mi->mouseData;
                c.timestampMs = mi->time;
                c.buttonMask = self->buttonFlag_.load();
                // The remaining context (cursors, target window, clipboard sequence, modifiers)
                // is filled in by HandleMouse on the dispatch thread.
                size_t tn = 0;
                for (; tag[tn] && tn < sizeof(c.tag) - 1; ++tn)
                    c.tag[tn] = tag[tn];
                c.tag[tn] = 0;
                self->Enqueue({true, c, {}});
            }
            // Written only here, read only by `CheckHooks`, to tell a live hook from one the
            // system has silently removed. Plain stores are enough: this is a heuristic, and a
            // torn read at worst costs one redundant reinstall.
            self->hookSeenPos_.x = mi->pt.x;
            self->hookSeenPos_.y = mi->pt.y;
        }
        return CallNextHookEx(nullptr, nCode, wParam, lParam);
    }

    static LRESULT CALLBACK KeyboardProc(int nCode, WPARAM wParam, LPARAM lParam)
    {
        SelHook* self = instance_.load();
        if (nCode == HC_ACTION && self && self->running_.load())
        {
            KBDLLHOOKSTRUCT* ki = (KBDLLHOOKSTRUCT*)lParam;
            KeyCtx c;
            c.event = wParam;
            c.vkCode = ki->vkCode;
            c.scanCode = ki->scanCode;
            c.flags = ki->flags;
            self->Enqueue({false, {}, c});
        }
        return CallNextHookEx(nullptr, nCode, wParam, lParam);
    }

    void Enqueue(QueuedEvent ev)
    {
        {
            std::lock_guard<std::mutex> lk(queueMutex_);
            if (queue_.size() > 512)
                queue_.pop_front();
            queue_.push_back(std::move(ev));
        }
        dispatchCv_.notify_one();
    }

    // ---- dispatch thread: gesture detection + event emission ----
    void DispatchLoop()
    {
        while (true)
        {
            QueuedEvent ev;
            bool hasEvent = false;
            {
                std::unique_lock<std::mutex> lk(queueMutex_);
                // Timed wait, not an indefinite one: this thread is also the health monitor. If
                // the system silently removed the hook there are no events at all, so an
                // indefinite wait would sleep forever and never notice.
                dispatchCv_.wait_for(lk, std::chrono::milliseconds(HOOK_CHECK_INTERVAL_MS),
                                     [this] { return dispatchStop_.load() || !queue_.empty(); });
                if (!queue_.empty())
                {
                    ev = std::move(queue_.front());
                    queue_.pop_front();
                    hasEvent = true;
                }
                else if (dispatchStop_.load())
                {
                    return;
                }
            }
            if (hasEvent)
            {
                if (ev.isMouse)
                    HandleMouse(ev.mouse);
                else
                    HandleKey(ev.key);
            }
            // Cheap and idempotent; re-installs the hooks if the system dropped them.
            CheckHooks();
        }
    }

    /// How often the dispatch thread verifies the hooks are still installed.
    static constexpr int64_t HOOK_CHECK_INTERVAL_MS = 1000;

    void HandleKey(const KeyCtx& k)
    {
        if (!onKey_)
            return;
        SKeyEvent out;
        memset(&out, 0, sizeof(out));
        out.action = (k.event == WM_KEYDOWN || k.event == WM_SYSKEYDOWN) ? 0 : 1;
        std::string uni = convertKeyCodeToUniKey((DWORD)k.vkCode, k.scanCode, k.flags);
        out.uniKey = uni.c_str();
        out.vkCode = (int)k.vkCode;
        out.sys = (k.event == WM_SYSKEYDOWN || k.event == WM_SYSKEYUP) ? 1 : 0;
        out.flags = (int)k.flags;
        onKey_(&out, user_);
    }

    void HandleMouse(const MouseCtx& m)
    {
        if (!running_.load())
            return;
        POINT pos = {m.ptX, m.ptY};
        DWORD eventTime = m.timestampMs;
        bool shouldDetect = false;
        SelectionDetectType detection = SelectionDetectType::None;
        const char* action = nullptr;
        int button = -1;
        int flag = 0;
        // Snapshot of the gesture positions for the request below. Copied while the lock is
        // held: `RequestSelection` on the app thread reads the same fields.
        POINT downPos = {0, 0}, upPos = {0, 0}, lastUpPos = {0, 0};

        // Everything the hook callback used to do inline happens here, off the hook thread:
        // these are cross-process window manager queries that block while the target
        // application is hung, and blocking the callback gets the hook silently removed.
        if (m.tag[0])
            RecordRaw((unsigned)m.event, (unsigned long)eventTime, pos.x, pos.y, m.tag);
        DWORD mod = 0;
        if (GetAsyncKeyState(VK_SHIFT) & 0x8000) mod |= 0x01;
        if (GetAsyncKeyState(VK_CONTROL) & 0x8000) mod |= 0x02;
        if (GetAsyncKeyState(VK_MENU) & 0x8000) mod |= 0x04;
        MouseCtx ctx = m;
        ctx.modifierMask = mod;
        if (m.event == WM_LBUTTONDOWN || m.event == WM_LBUTTONUP)
        {
            CURSORINFO ci = {sizeof(CURSORINFO)};
            if (GetCursorInfo(&ci))
                ctx.cursorHandle = ci.hCursor;
            HWND h = WindowFromPoint(pos);
            if (!h)
                h = GetForegroundWindow();
            if (h && GetWindowRect(h, &ctx.windowRect))
            {
                ctx.windowHandler = h;
                ctx.hasWindowRect = true;
            }
            if (m.event == WM_LBUTTONDOWN)
                ctx.clipboardSequence = GetClipboardSequenceNumber();
        }

        {
            // The gesture state is also read by `RequestSelection` (Ctrl-hold trigger, app
            // thread) and by `BuildConfig`, so every access goes through this mutex.
            std::lock_guard<std::mutex> gl(gestureMutex_);
            switch (ctx.event)
            {
                case WM_LBUTTONDOWN:
                    action = "mouse-down";
                    button = 0;
                    lastMouseDownTime_ = eventTime;
                    lastMouseDownPos_ = pos;
                    lastWindowHandler_ = ctx.windowHandler;
                    lastWindowRect_ = ctx.windowRect;
                    hasLastWindowRect_ = ctx.hasWindowRect;
                    SHDBG("down: t=%lu pos=%d,%d hwnd=%p", (unsigned long)eventTime, pos.x, pos.y,
                          (void*)ctx.windowHandler);
                    if (clipboardEnabled_.load())
                        mouseDownCursor_ = ctx.cursorHandle;
                    clipboardSequence_ = ctx.clipboardSequence;
                    break;
                case WM_LBUTTONUP:
                {
                    action = "mouse-up";
                    button = 0;
                    DWORD currentTime = eventTime;
                    if (!passiveMode_.load())
                    {
                        int dx = pos.x - lastMouseDownPos_.x;
                        int dy = pos.y - lastMouseDownPos_.y;
                        double dist = sqrt((double)dx * dx + (double)dy * dy);
                        bool isCurrentValidClick = (currentTime - lastMouseDownTime_) <= DOUBLE_CLICK_TIME_MS;

                        if ((currentTime - lastMouseDownTime_) > MAX_DRAG_TIME_MS)
                        {
                            shouldDetect = false;
                            SHDBG("up: reject=time el=%lu cur=%lu down=%lu",
                                  (unsigned long)(currentTime - lastMouseDownTime_), (unsigned long)currentTime,
                                  (unsigned long)lastMouseDownTime_);
                        }
                        else if (dist >= MIN_DRAG_DISTANCE)
                        {
                            bool sameWin = (ctx.windowHandler && ctx.windowHandler == lastWindowHandler_);
                            bool moved =
                                (ctx.hasWindowRect && hasLastWindowRect_ && HasWindowMoved(ctx.windowRect, lastWindowRect_));
                            SHDBG("up: drag dist=%.1f sameWin=%d moved=%d curHwnd=%p lastHwnd=%p", dist, (int)sameWin,
                                  (int)moved, (void*)ctx.windowHandler, (void*)lastWindowHandler_);
                            if (sameWin && !moved)
                            {
                                shouldDetect = true;
                                detection = SelectionDetectType::Drag;
                            }
                        }
                        else if (isLastValidClick_ && isCurrentValidClick && dist <= DOUBLE_CLICK_MAX_DISTANCE)
                        {
                            int ddx = pos.x - lastMouseUpPos_.x;
                            int ddy = pos.y - lastMouseUpPos_.y;
                            double d2 = sqrt((double)ddx * ddx + (double)ddy * ddy);
                            if (d2 <= DOUBLE_CLICK_MAX_DISTANCE &&
                                (lastMouseDownTime_ - lastMouseUpTime_) <= DOUBLE_CLICK_TIME_MS)
                            {
                                if (ctx.windowHandler && ctx.windowHandler == lastWindowHandler_ &&
                                    !(ctx.hasWindowRect && hasLastWindowRect_ &&
                                      HasWindowMoved(ctx.windowRect, lastWindowRect_)))
                                {
                                    shouldDetect = true;
                                    detection = SelectionDetectType::DoubleClick;
                                }
                            }
                        }
                        if (!shouldDetect)
                        {
                            bool shift = (ctx.modifierMask & 0x01) != 0;
                            bool ctrl = (ctx.modifierMask & 0x02) != 0;
                            bool alt = (ctx.modifierMask & 0x04) != 0;
                            if (shift && !ctrl && !alt)
                            {
                                shouldDetect = true;
                                detection = SelectionDetectType::ShiftClick;
                            }
                        }
                        if (shouldDetect && clipboardEnabled_.load())
                            mouseUpCursor_ = ctx.cursorHandle;
                        isLastValidClick_ = isCurrentValidClick;
                    }
                    lastLastMouseUpPos_ = lastMouseUpPos_;
                    lastMouseUpTime_ = currentTime;
                    lastMouseUpPos_ = pos;
                    break;
                }
                default:
                    break;
            }
            switch (ctx.event)
            {
                case WM_MOUSEMOVE:
                    action = "mouse-move";
                    button = (ctx.buttonMask & 0x01) ? 0 : (ctx.buttonMask & 0x02) ? 2 : (ctx.buttonMask & 0x04) ? 1 : -1;
                    break;
                case WM_RBUTTONDOWN: action = "mouse-down"; button = 2; break;
                case WM_RBUTTONUP: action = "mouse-up"; button = 2; break;
                case WM_MBUTTONDOWN: action = "mouse-down"; button = 1; break;
                case WM_MBUTTONUP: action = "mouse-up"; button = 1; break;
                case WM_XBUTTONDOWN: action = "mouse-down"; button = (HIWORD(m.mouseData) == XBUTTON1) ? 3 : 4; break;
                case WM_XBUTTONUP: action = "mouse-up"; button = (HIWORD(m.mouseData) == XBUTTON1) ? 3 : 4; break;
                case WM_MOUSEWHEEL: action = "mouse-wheel"; button = 0; flag = (GET_WHEEL_DELTA_WPARAM(m.mouseData) > 0) ? 1 : -1; break;
                case WM_MOUSEHWHEEL: action = "mouse-wheel"; button = 1; flag = (GET_WHEEL_DELTA_WPARAM(m.mouseData) > 0) ? 1 : -1; break;
                default: break;
            }
            downPos = lastMouseDownPos_;
            upPos = lastMouseUpPos_;
            lastUpPos = lastLastMouseUpPos_;
        }

        // A retrieval that has been running far longer than any legitimate one is stuck in a
        // third-party call. `Watchdog` cancels it AND reopens the gate (`busy_`), because a
        // provider that never returns would otherwise keep every later gesture dropped — the
        // "selection stops working, only a restart fixes it" symptom. If the call is wedged for
        // good, the worker thread itself is respawned.
        worker_.Watchdog();
        if (worker_.RespawnPending())
            worker_.Recover();

        if (shouldDetect && !worker_.Busy())
        {
            HWND fg = GetForegroundWindow();
            if (fg)
            {
                SelectionRequest req;
                req.sequence = sequence_.fetch_add(1) + 1;
                req.retrievalHwnd = fg;
                req.detectionType = detection;
                req.mouseDownPos = downPos;
                req.mouseUpPos = upPos;
                req.previousMouseUpPos = lastUpPos;
                req.config = BuildConfig(false);
                bool ok = worker_.Enqueue(req);
                SHDBG("dispatch: enqueue detection=%d hwnd=%p ok=%d", (int)detection, (void*)fg, (int)ok);
            }
            else
                SHDBG("dispatch: no foreground window");
        }
        else if (shouldDetect)
            SHDBG("dispatch: skipped, worker busy");

        if (action && onMouse_)
        {
            SMouseEvent out;
            out.action = (strcmp(action, "mouse-down") == 0) ? SH_MOUSE_DOWN
                         : (strcmp(action, "mouse-up") == 0) ? SH_MOUSE_UP
                         : (strcmp(action, "mouse-wheel") == 0) ? SH_MOUSE_WHEEL
                                                                : SH_MOUSE_MOVE;
            out.x = pos.x;
            out.y = pos.y;
            out.button = button;
            out.flag = flag;
            onMouse_(&out, user_);
        }
    }

    void EnableDpiAwareness()
    {
        HMODULE user32 = GetModuleHandleW(L"user32.dll");
        if (user32)
        {
            typedef BOOL(WINAPI * SetProcessDpiAwarenessContextFn)(HANDLE);
            auto fn = (SetProcessDpiAwarenessContextFn)GetProcAddress(user32, "SetProcessDpiAwarenessContext");
            if (fn)
            {
                fn((HANDLE)-4);  // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
                return;
            }
        }
        SetProcessDPIAware();
    }

    // ---- state ----
  public:
    /// The active engine, read from the hook callbacks. Atomic because `sh_create`/`sh_destroy`
    /// write it on a different thread than the hook procedures that read it.
    static std::atomic<SelHook*> instance_;

  private:

    std::atomic<bool> running_{false};
    /// True while an asynchronous stop is in progress, so a second request does not start a
    /// concurrent teardown of the same threads.
    std::atomic<bool> stopping_{false};
    /// The helper thread that runs `Stop` for `StopAsync`. A member (not a detached thread) so
    /// the destructor and a restart can join it instead of freeing the object under it.
    std::thread stopThread_;
    SSelectionCb onSel_ = nullptr;
    SMouseCb onMouse_ = nullptr;
    SKeyCb onKey_ = nullptr;
    void* user_ = nullptr;

    std::thread hookThread_;
    std::thread dispatchThread_;
    HANDLE stopEvent_ = nullptr;
    HANDLE readyEvent_ = nullptr;
    /// Signalled by the dispatch thread when it suspects the hooks were removed; the hook
    /// thread reinstalls them, because it owns the message queue they are pumped from.
    HANDLE reinstallEvent_ = nullptr;
    /// Atomic: written by the hook thread after installing the hooks, read by `Start`.
    std::atomic<HHOOK> mouseHook_{nullptr};
    std::atomic<HHOOK> keyboardHook_{nullptr};

    std::mutex queueMutex_;
    std::condition_variable dispatchCv_;
    std::deque<QueuedEvent> queue_;
    std::atomic<bool> dispatchStop_{false};

    Worker worker_;

    // gesture state
    //
    // Written by the dispatch thread, read by `RequestSelection` (app thread) and
    // `BuildConfig`. The members are plain values, so every access takes `gestureMutex_`;
    // without it a Ctrl-triggered request could read a torn POINT or a half-updated sequence.
    mutable std::mutex gestureMutex_;
    std::atomic<DWORD> buttonFlag_{0};
    POINT lastMouseDownPos_{0, 0};
    DWORD lastMouseDownTime_ = 0;
    POINT lastMouseUpPos_{0, 0};
    POINT lastLastMouseUpPos_{0, 0};
    DWORD lastMouseUpTime_ = 0;
    bool isLastValidClick_ = false;
    HWND lastWindowHandler_ = nullptr;
    RECT lastWindowRect_{0, 0, 0, 0};
    bool hasLastWindowRect_ = false;
    HCURSOR mouseDownCursor_ = nullptr;
    HCURSOR mouseUpCursor_ = nullptr;
    DWORD clipboardSequence_ = 0;

    std::atomic<bool> passiveMode_{false};
    std::atomic<bool> clipboardEnabled_{true};
    std::atomic<bool> mouseMoveEnabled_{false};

    mutable std::mutex configMutex_;
    FilterMode globalFilterMode_ = FilterMode::Default;
    std::vector<std::string> globalFilterList_;
    FilterMode clipboardFilterMode_ = FilterMode::Default;
    std::vector<std::string> clipboardFilterList_;
    std::vector<std::string> ftlExcludeCursor_;
    std::vector<std::string> ftlIncludeDelay_;
    std::string lastError_;

    CONTROLTYPEID uiaControlType_ = UIA_WindowControlTypeId;
    std::atomic<bool> syncInFlight_{false};
    /// Last mouse position the hook actually reported. Compared against `GetCursorPos` by
    /// `CheckHooks` to detect a hook the system removed without telling anyone.
    POINT hookSeenPos_{0, 0};
    /// Consecutive `CheckHooks` ticks where the pointer moved but the hook stayed silent.
    int hookBlindTicks_ = 0;
    /// Request serial. Written by both the dispatch thread and the app thread (`request_selection`).
    std::atomic<uint64_t> sequence_{0};

  public:
    // ---- zero-I/O diagnostics (safe to touch from the hook callback) ----
    std::atomic<int32_t> statDown_{0};
    std::atomic<int32_t> statUp_{0};
    std::atomic<int32_t> statMove_{0};
    std::atomic<int32_t> statWheel_{0};

    struct RawEv
    {
        unsigned msg;
        unsigned long time;
        long x, y;
        char tag[16];
    };

    /// Record a raw hook event without any I/O. Ring buffer, last 64 events.
    ///
    /// The mutex is uncontended in normal use (only a diagnostic dump takes it from another
    /// thread), and holding it here is what makes the dump a consistent snapshot instead of a
    /// torn read of an entry being rewritten.
    void RecordRaw(unsigned msg, unsigned long time, long x, long y, const char* tag)
    {
        std::lock_guard<std::mutex> lk(rawMutex_);
        const uint32_t i = rawCount_.fetch_add(1);
        RawEv* e = &raw_[i % RAW_CAP];
        e->msg = msg;
        e->time = time;
        e->x = x;
        e->y = y;
        size_t n = 0;
        for (; tag[n] && n < sizeof(e->tag) - 1; ++n)
            e->tag[n] = tag[n];
        e->tag[n] = 0;
    }

    /// Copy the ring buffer under the same lock `RecordRaw` uses.
    void SnapshotRaw(std::vector<RawEv>& out) const
    {
        std::lock_guard<std::mutex> lk(rawMutex_);
        const uint32_t total = rawCount_.load();
        const uint32_t start = total > RAW_CAP ? total - RAW_CAP : 0;
        out.clear();
        out.reserve(total - start);
        for (uint32_t i = start; i < total; ++i)
            out.push_back(raw_[i % RAW_CAP]);
    }

    static constexpr uint32_t RAW_CAP = 64;
    RawEv raw_[RAW_CAP];
    mutable std::mutex rawMutex_;
    std::atomic<uint32_t> rawCount_{0};
};

std::atomic<SelHook*> SelHook::instance_{nullptr};

//============================================================================
// C ABI
//============================================================================
extern "C" {

void* sh_create(void)
{
    SelHook* h = new (std::nothrow) SelHook();
    if (h)
        SelHook::instance_.store(h);
    return h;
}

void sh_destroy(void* handle)
{
    SelHook* h = (SelHook*)handle;
    if (!h)
        return;
    SelHook* expected = h;
    SelHook::instance_.compare_exchange_strong(expected, nullptr);
    // The destructor joins an in-progress async stop before deleting anything, so a teardown
    // still running on the helper thread cannot touch freed memory.
    delete h;
}

int32_t sh_start(void* handle, SSelectionCb onSel, SMouseCb onMouse, SKeyCb onKey, void* user)
{
    SelHook* h = (SelHook*)handle;
    if (!h)
        return 0;
    return h->Start(onSel, onMouse, onKey, user);
}

void sh_stop_async(void* handle)
{
    if (handle)
        ((SelHook*)handle)->StopAsync();
}

void sh_stop(void* handle)
{
    if (handle)
        ((SelHook*)handle)->Stop();
}

int32_t sh_is_running(void* handle)
{
    return handle && ((SelHook*)handle)->IsRunning() ? 1 : 0;
}

void sh_set_passive_mode(void* handle, int32_t passive)
{
    if (handle)
        ((SelHook*)handle)->SetPassive(passive != 0);
}

void sh_set_clipboard_enabled(void* handle, int32_t enabled)
{
    if (handle)
        ((SelHook*)handle)->SetClipboardEnabled(enabled != 0);
}

void sh_enable_mouse_move(void* handle, int32_t enable)
{
    if (handle)
        ((SelHook*)handle)->EnableMouseMove(enable != 0);
}

static std::vector<std::string> ToList(const char* const* list, int32_t count)
{
    std::vector<std::string> v;
    for (int32_t i = 0; i < count && list; ++i)
        if (list[i])
            v.emplace_back(list[i]);
    return v;
}

void sh_set_global_filter(void* handle, int32_t mode, const char* const* list, int32_t count)
{
    if (handle)
        ((SelHook*)handle)->SetGlobalFilter(mode, ToList(list, count));
}

void sh_set_clipboard_filter(void* handle, int32_t mode, const char* const* list, int32_t count)
{
    if (handle)
        ((SelHook*)handle)->SetClipboardFilter(mode, ToList(list, count));
}

void sh_set_fine_tuned(void* handle, int32_t listType, const char* const* list, int32_t count)
{
    if (handle)
        ((SelHook*)handle)->SetFineTuned(listType, ToList(list, count));
}

int32_t sh_request_selection(void* handle, int32_t triggeredByUser)
{
    SelHook* h = (SelHook*)handle;
    if (!h)
        return 0;
    return h->RequestSelection(triggeredByUser != 0) ? 1 : 0;
}

int32_t sh_get_current_selection(void* handle, SSelectionOut* out)
{
    SelHook* h = (SelHook*)handle;
    if (!h || !out)
        return 0;
    TextSelectionInfo info;
    if (!h->GetCurrentSelection(info))
        return 0;
    // Reuse the emission path to fill the struct; static storage keeps the strings alive.
    static thread_local std::string sText;
    static thread_local std::string sProg;
    sText = WideToUtf8(info.text);
    sProg = WideToUtf8(info.programName);
    memset(out, 0, sizeof(*out));
    out->text = sText.c_str();
    out->programName = sProg.c_str();
    out->startTop = {info.startTop.x, info.startTop.y};
    out->startBottom = {info.startBottom.x, info.startBottom.y};
    out->endTop = {info.endTop.x, info.endTop.y};
    out->endBottom = {info.endBottom.x, info.endBottom.y};
    out->mousePosStart = {info.mousePosStart.x, info.mousePosStart.y};
    out->mousePosEnd = {info.mousePosEnd.x, info.mousePosEnd.y};
    out->method = (int)info.method;
    out->posLevel = (int)info.posLevel;
    return 1;
}

int32_t sh_write_clipboard(void* handle, const char* utf8)
{
    SelHook* h = (SelHook*)handle;
    if (!h)
        return 0;
    return h->WriteClipboard(Utf8ToWide(utf8)) ? 1 : 0;
}

const char* sh_read_clipboard(void* handle)
{
    SelHook* h = (SelHook*)handle;
    if (!h)
        return nullptr;
    static thread_local std::string s;
    std::wstring w;
    if (!h->ReadClipboard(w))
        return nullptr;
    s = WideToUtf8(w);
    return s.c_str();
}

const char* sh_last_error(void* handle)
{
    SelHook* h = (SelHook*)handle;
    if (!h)
        return "invalid handle";
    // `LastError()` returns a copy; keep it in thread-local storage so the pointer stays valid
    // until this thread's next call. Returning a reference to the member let another thread
    // overwrite the string while the caller was still reading it.
    static thread_local std::string s;
    s = h->LastError();
    return s.c_str();
}

void sh_stats(void* handle, int32_t* down, int32_t* up, int32_t* move, int32_t* wheel)
{
    SelHook* h = (SelHook*)handle;
    if (!h)
        return;
    if (down) *down = h->statDown_.load();
    if (up) *up = h->statUp_.load();
    if (move) *move = h->statMove_.load();
    if (wheel) *wheel = h->statWheel_.load();
}

void sh_worker_health(void* handle, int32_t* busy, int32_t* timedOut, int32_t* recovered)
{
    SelHook* h = (SelHook*)handle;
    if (!h)
    {
        if (busy) *busy = 0;
        if (timedOut) *timedOut = 0;
        if (recovered) *recovered = 0;
        return;
    }
    h->WorkerHealth(busy, timedOut, recovered);
}

int32_t sh_reinstall_hooks(void* handle)
{
    SelHook* h = (SelHook*)handle;
    if (!h)
        return 0;
    return h->ReinstallHooks();
}

int32_t sh_dump_events(void* handle, char* buf, int32_t buflen)
{
    SelHook* h = (SelHook*)handle;
    if (!h || !buf || buflen <= 0)
        return 0;
    std::vector<SelHook::RawEv> events;
    h->SnapshotRaw(events);
    int32_t used = 0;
    for (const SelHook::RawEv& e : events)
    {
        int n = snprintf(buf + used, (size_t)(buflen - used), "%s@%lu(%ld,%ld) ", e.tag, e.time, e.x, e.y);
        if (n < 0 || n >= buflen - used)
            break;
        used += n;
    }
    buf[used < buflen ? used : buflen - 1] = 0;
    return used;
}

}  // extern "C"
