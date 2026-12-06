// The SDK owns one CEF browser in each worker. In the pinned CEF build
// CefBrowserInfoManager assigns the first browser identifier 1. Read the
// navigation entry on the SDK's CEF UI thread, where this API is supported.
#pragma once
#include "include/capi/cef_browser_capi.h"
#include <algorithm>
#include <string>

using TitleCallback = void (*)(void*, const char16_t*, size_t, const char16_t*, size_t,
                              const char16_t*, size_t, int64_t);

namespace {
template<class T> struct CefReference {
    T* value;
    ~CefReference() { if (value) value->base.release(&value->base); }
};

std::u16string readEntryString(cef_string_userfree_t text, size_t limit = std::u16string::npos) {
    if (!text) return {};
    std::u16string result;
    if (text->str) result.assign(text->str, std::min(text->length, limit));
    cef_string_userfree_free(text);
    return result;
}

void pollTitle(TitleCallback report, void* context) {
    CefReference<cef_browser_t> browser{cef_browser_host_get_browser_by_identifier(1)};
    if (!browser.value || !browser.value->is_valid(browser.value)) return;
    CefReference<cef_browser_host_t> host{browser.value->get_host(browser.value)};
    if (!host.value) return;
    CefReference<cef_navigation_entry_t> entry{host.value->get_visible_navigation_entry(host.value)};
    if (!entry.value || !entry.value->is_valid(entry.value)) return;
    const auto committed = entry.value->get_completion_time(entry.value).val;
    if (!committed) return; // A pending visible entry can still refer to the previous document.
    auto title = readEntryString(entry.value->get_title(entry.value), 512);
    auto url = readEntryString(entry.value->get_url(entry.value));
    static int64_t previousCommit = 0;
    static std::u16string previousTitle, previousUrl;
    if (committed == previousCommit && title == previousTitle && url == previousUrl) return;
    auto original = readEntryString(entry.value->get_original_url(entry.value));
    report(context, title.data(), title.size(), url.data(), url.size(),
           original.data(), original.size(), committed);
    previousCommit = committed;
    previousTitle = std::move(title);
    previousUrl = std::move(url);
}
}
