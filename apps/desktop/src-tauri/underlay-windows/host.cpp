#define WIN32_LEAN_AND_MEAN
#include <CompositionHost.h>
#include <objbase.h>
#include "cef_title.h"
#include "cef_devtools.h"

namespace host = underlay::windows;
namespace {
constexpr UINT_PTR pumpTimer = 0x4151;
constexpr UINT hideInput = WM_APP + 0x415;
bool ready = false;
bool stopping = false;
TitleCallback titleChanged = nullptr;
void* titleContext = nullptr;
ULONGLONG nextTitleCheck = 0;
HRESULT workerError = S_OK;

HRESULT registerClass(const wchar_t* name, WNDPROC proc) {
    WNDCLASSW cls{};
    cls.hInstance = GetModuleHandleW(nullptr);
    cls.lpszClassName = name;
    cls.lpfnWndProc = proc;
    cls.hCursor = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
    if (RegisterClassW(&cls) || GetLastError() == ERROR_CLASS_ALREADY_EXISTS) return S_OK;
    return HRESULT_FROM_WIN32(GetLastError());
}

// This container belongs to Tauri's UI thread. Hiding it is synchronous even
// when the embedded SDK process has not started its WebView2 message loop yet.
LRESULT CALLBACK containerProc(HWND window, UINT message, WPARAM w, LPARAM l) {
    if (message == WM_SIZE) {
        HWND child = GetWindow(window, GW_CHILD);
        RECT bounds{};
        if (child && GetClientRect(window, &bounds)) {
            SetWindowPos(child, nullptr, 0, 0, bounds.right, bounds.bottom,
                SWP_ASYNCWINDOWPOS | SWP_NOACTIVATE | SWP_NOZORDER);
        }
    }
    return DefWindowProcW(window, message, w, l);
}

void onWorkerError(HRESULT hr) { workerError = hr; }

LRESULT CALLBACK paneProc(HWND window, UINT message, WPARAM w, LPARAM l) {
    if (message == hideInput) {
        // A fast A→B→A may already have shown this HWND again.
        if (!IsWindowVisible(window)) {
            KillTimer(window, 3);
            HWND capture = GetCapture();
            if (capture == window || IsChild(window, capture)) ReleaseCapture();
            // The v1 host handles deactivation by cancelling IME composition and
            // giving up CEF keyboard ownership in its existing subclass.
            SendMessageW(window, WM_ACTIVATEAPP, FALSE, 0);
            HWND focus = GetFocus();
            if (focus == window || IsChild(window, focus)) SetFocus(GetParent(GetParent(window)));
        }
        return 0;
    }
    if (message == WM_TIMER && w == pumpTimer && ready) {
        // Only the app owns the write end. EOF also closes an orphaned worker.
        HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
        DWORD available = 0;
        if (!stopping && (FAILED(workerError) ||
            !PeekNamedPipe(input, nullptr, 0, nullptr, &available, nullptr))) {
            stopping = true;
            closeDevTools();
            host::BeginShutdown();
        }
        if (!stopping && available) pollDevToolsCalls(input, available);
        host::Pump();
        auto now = GetTickCount64();
        if (!stopping && now >= nextTitleCheck) {
            nextTitleCheck = now + 350;
            pollTitle(titleChanged, titleContext);
        }
        if (stopping && host::CanShutdown()) {
            KillTimer(window, pumpTimer);
            PostQuitMessage(0);
        }
        return 0;
    }
    return DefWindowProcW(window, message, w, l);
}
}

extern "C" int aurqis_cef_subprocess() {
    return host::ExecuteSubprocess(GetModuleHandleW(nullptr));
}

extern "C" HWND aurqis_pane_container(HWND parent) {
    if (GetCurrentThreadId() != GetWindowThreadProcessId(parent, nullptr)) return nullptr;
    constexpr auto name = L"AurqisUnderlayContainer";
    if (FAILED(registerClass(name, containerProc))) return nullptr;
    return CreateWindowExW(0, name, L"", WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
        0, 0, 1, 1, parent, nullptr, GetModuleHandleW(nullptr), nullptr);
}

extern "C" bool aurqis_pane_bounds(HWND container, int left, int top, int right, int bottom, bool visible) {
    if (!SetWindowPos(container, visible ? HWND_TOP : nullptr, left, top, right - left, bottom - top,
        SWP_NOACTIVATE | (visible ? SWP_SHOWWINDOW : SWP_HIDEWINDOW | SWP_NOZORDER))) return false;
    if (!visible) {
        if (HWND pane = GetWindow(container, GW_CHILD)) PostMessageW(pane, hideInput, 0, 0);
        HWND focus = GetFocus();
        if (focus == container || IsChild(container, focus)) SetFocus(GetParent(container));
    }
    return true;
}

extern "C" void aurqis_pane_destroy(HWND container) { DestroyWindow(container); }

extern "C" HANDLE aurqis_pane_job(HANDLE process) {
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (!job) return nullptr;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) &&
        AssignProcessToJobObject(job, process)) return job;
    CloseHandle(job);
    return nullptr;
}

// Duplicate only the metadata writer into this waiting worker. Its CEF
// renderer processes never inherit the pipe or receive a parent IPC channel.
extern "C" HANDLE aurqis_pane_metadata_writer(HANDLE process, HANDLE writer) {
    HANDLE childHandle = nullptr;
    if (!DuplicateHandle(GetCurrentProcess(), writer, process, &childHandle, 0, FALSE,
                         DUPLICATE_SAME_ACCESS)) return nullptr;
    return childHandle;
}

extern "C" void aurqis_pane_kill(HANDLE job) { TerminateJobObject(job, 1); }
extern "C" void aurqis_pane_drain_job(HANDLE job) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
    auto active = [&]() {
        return QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting,
            sizeof(accounting), nullptr) && accounting.ActiveProcesses != 0;
    };
    if (active()) {
        TerminateJobObject(job, 1);
        const auto deadline = GetTickCount64() + 2000;
        while (active() && GetTickCount64() < deadline) Sleep(20);
    }
}
extern "C" void aurqis_pane_release_job(HANDLE job) { CloseHandle(job); }

// The v1 SDK owns one CEF instance, one composition controller and one keyboard
// hook per process. Run its message loop only in this tab's worker.
extern "C" int aurqis_pane_worker(HWND parent, DWORD parentPid, const wchar_t* page,
                                      TitleCallback report, DevToolsCallback reply, void* context) {
    titleChanged = report;
    titleContext = context;
    devToolsResult = reply;
    devToolsContext = context;
    DWORD owner = 0;
    wchar_t nameCheck[64]{};
    if (!GetWindowThreadProcessId(parent, &owner) || owner != parentPid ||
        !GetClassNameW(parent, nameCheck, 64) || lstrcmpW(nameCheck, L"AurqisUnderlayContainer"))
        return static_cast<int>(E_INVALIDARG);
    auto dpi = GetWindowDpiAwarenessContext(parent);
    if (!dpi || !SetThreadDpiAwarenessContext(dpi)) return 1;
    HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(hr)) return static_cast<int>(hr);
    constexpr auto name = L"AurqisUnderlayPaneV1";
    hr = registerClass(name, paneProc);
    RECT bounds{};
    HWND pane = nullptr;
    if (SUCCEEDED(hr) && GetClientRect(parent, &bounds)) {
        pane = CreateWindowExW(0, name, L"", WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
            0, 0, bounds.right, bounds.bottom, parent, nullptr, GetModuleHandleW(nullptr), nullptr);
    }
    if (!pane || !SetTimer(pane, pumpTimer, 10, nullptr)) {
        hr = E_FAIL;
    } else {
        // A resize can race the initial CreateWindowEx. Re-read after parenting.
        if (GetClientRect(parent, &bounds)) SetWindowPos(pane, nullptr, 0, 0, bounds.right, bounds.bottom,
            SWP_NOACTIVATE | SWP_NOZORDER);
        hr = host::Attach(pane, page, L"https://www.google.co.jp/", onWorkerError);
        if (SUCCEEDED(hr)) {
            ready = true;
            MSG msg{};
            int status;
            while ((status = GetMessageW(&msg, nullptr, 0, 0)) > 0) {
                // v1's delayed IME reclaim runs before our base window procedure.
                if (msg.hwnd == pane && msg.message == WM_TIMER && msg.wParam == 3 && !IsWindowVisible(pane)) {
                    KillTimer(pane, 3);
                    continue;
                }
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            if (status < 0 || !stopping || !host::CanShutdown()) hr = E_FAIL;
            else {
                host::Shutdown();
                hr = workerError;
            }
        }
    }
    if (pane) DestroyWindow(pane);
    CoUninitialize();
    return static_cast<int>(hr);
}
