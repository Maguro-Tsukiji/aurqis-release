// Relays DevTools protocol calls from the app to this worker's only CEF browser.
// Each line on stdin is one JSON call, and each result goes back through the
// metadata pipe. No debugging port is opened, and the page never sees either end.
#pragma once
#include "cef_title.h"
#include "include/capi/cef_devtools_message_observer_capi.h"
#include "include/capi/cef_registration_capi.h"

using DevToolsCallback = void (*)(void*, const char*, size_t);

namespace {
DevToolsCallback devToolsResult = nullptr;
void* devToolsContext = nullptr;
cef_registration_t* devToolsRegistration = nullptr;
std::string devToolsInput;
constexpr size_t maxDevToolsCall = 256 * 1024;

int CEF_CALLBACK onDevToolsMessage(cef_dev_tools_message_observer_t*, cef_browser_t* browser,
                                   const void* message, size_t size) {
    CefReference<cef_browser_t> owned{browser};
    if (devToolsResult) devToolsResult(devToolsContext, static_cast<const char*>(message), size);
    return 1;
}

// The observer is static, so CEF's reference counting never frees it.
cef_dev_tools_message_observer_t* devToolsObserver() {
    static cef_dev_tools_message_observer_t observer = [] {
        cef_dev_tools_message_observer_t value{};
        value.base.size = sizeof(value);
        value.base.add_ref = [](cef_base_ref_counted_t*) {};
        value.base.release = [](cef_base_ref_counted_t*) { return 0; };
        value.base.has_one_ref = [](cef_base_ref_counted_t*) { return 0; };
        value.base.has_at_least_one_ref = [](cef_base_ref_counted_t*) { return 1; };
        value.on_dev_tools_message = onDevToolsMessage;
        return value;
    }();
    return &observer;
}

void sendDevToolsCall(const std::string& call) {
    CefReference<cef_browser_t> browser{cef_browser_host_get_browser_by_identifier(1)};
    if (!browser.value || !browser.value->is_valid(browser.value)) return;
    CefReference<cef_browser_host_t> host{browser.value->get_host(browser.value)};
    if (!host.value) return;
    if (!devToolsRegistration)
        devToolsRegistration = host.value->add_dev_tools_message_observer(host.value, devToolsObserver());
    host.value->send_dev_tools_message(host.value, call.data(), call.size());
}

void pollDevToolsCalls(HANDLE input, DWORD available) {
    char buffer[4096];
    while (available) {
        DWORD read = 0;
        if (!ReadFile(input, buffer, std::min<DWORD>(available, sizeof(buffer)), &read, nullptr) || !read) return;
        available -= read;
        devToolsInput.append(buffer, read);
    }
    for (size_t end; (end = devToolsInput.find('\n')) != std::string::npos;) {
        sendDevToolsCall(devToolsInput.substr(0, end));
        devToolsInput.erase(0, end + 1);
    }
    if (devToolsInput.size() > maxDevToolsCall) devToolsInput.clear();
}

void closeDevTools() {
    devToolsResult = nullptr;
    if (devToolsRegistration) devToolsRegistration->base.release(&devToolsRegistration->base);
    devToolsRegistration = nullptr;
}
}
