// Included by the CEF sidecar. CEF UI callbacks and the input pipe run on the main thread.
#pragma once

static uint64_t pageNavigation;
static NSString *pendingAddress;
static NSString *lastPageTitle;
static NSString *lastPageURL;
static uint64_t lastPageNavigation;
static UnderlayTitle latestPage;
static NSData *latestAddress;
static BOOL titleScheduled;

static NSString *takeCEFString(cef_string_userfree_t value) {
    if (!value) return @"";
    NSString *result = [[NSString alloc] initWithCharacters:(const unichar *)value->str length:value->length];
    cef_string_userfree_free(value);
    return result;
}

static void schedulePageTitle() {
    if (titleScheduled) return;
    titleScheduled = YES;
    // Coalesce rapid changes and keep the newest snapshot if frames fill the port.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        titleScheduled = NO;
        UnderlayTitle message = latestPage;
        message.header.msgh_bits = MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND, 0) | MACH_MSGH_BITS_COMPLEX;
        message.body.msgh_descriptor_count = 1;
        message.address.type = MACH_MSG_OOL_DESCRIPTOR;
        message.address.copy = MACH_MSG_VIRTUAL_COPY;
        message.address.address = (void *)latestAddress.bytes;
        message.address.size = (mach_msg_size_t)latestAddress.length;
        message.header.msgh_remote_port = destination.machPort;
        message.header.msgh_id = UnderlayTitleId;
        if (mach_msg(&message.header, MACH_SEND_MSG | MACH_SEND_TIMEOUT, sizeof(message), 0,
                     MACH_PORT_NULL, 0, MACH_PORT_NULL) == MACH_SEND_TIMED_OUT)
            schedulePageTitle();
    });
}

static void readPageTitle(cef_browser_t *browser, bool committed) {
    if (pendingAddress && !committed) return;
    cef_browser_host_t *host = browser->get_host(browser);
    cef_navigation_entry_t *entry = host->get_visible_navigation_entry(host);
    host->base.release(&host->base);
    if (!entry) return;
    if (!entry->is_valid(entry)) {
        entry->base.release(&entry->base);
        return;
    }
    NSString *url = takeCEFString(entry->get_url(entry));
    NSString *original = pendingAddress ? takeCEFString(entry->get_original_url(entry)) : nil;
    NSString *title = takeCEFString(entry->get_title(entry));
    entry->base.release(&entry->base);
    // The original URL identifies the address-bar request even across HTTP redirects.
    if (pendingAddress && ![url isEqual:pendingAddress] && ![original isEqual:pendingAddress]) return;
    pendingAddress = nil;
    if (!([url hasPrefix:@"https://"] || [url hasPrefix:@"http://"])) return;
    if (pageNavigation == lastPageNavigation && [lastPageTitle isEqual:title] && [lastPageURL isEqual:url]) return;
    const NSUInteger titleCapacity = sizeof(latestPage.title) / sizeof(latestPage.title[0]);
    NSUInteger length = MIN(title.length, titleCapacity);
    if (length < title.length && length && CFStringIsSurrogateHighCharacter([title characterAtIndex:length - 1]))
        --length;
    latestPage.navigation = pageNavigation;
    latestPage.titleLength = (uint16_t)length;
    [title getCharacters:latestPage.title range:NSMakeRange(0, length)];
    lastPageTitle = title;
    if (![lastPageURL isEqual:url]) {
        latestAddress = [url lengthOfBytesUsingEncoding:NSUTF8StringEncoding] <= UnderlayPageURLLimit
            ? [url dataUsingEncoding:NSUTF8StringEncoding] : nil;
    }
    lastPageURL = url;
    lastPageNavigation = pageNavigation;
    schedulePageTitle();
}

static void installPageTitleCallbacks() {
    display.api.on_title_change = [](cef_display_handler_t *, cef_browser_t *b, const cef_string_t *) {
        // Read the title set by the page. Chromium's display-title callback may supply a URL fallback.
        readPageTitle(b, false);
        releaseBrowser(b);
    };
    display.api.on_address_change = [](cef_display_handler_t *, cef_browser_t *b, cef_frame_t *f,
                                       const cef_string_t *) {
        if (f->is_main(f)) readPageTitle(b, true);
        f->base.release(&f->base);
        releaseBrowser(b);
    };
    static Handler<cef_load_handler_t> load;
    load.api.on_load_start = [](cef_load_handler_t *, cef_browser_t *b, cef_frame_t *f, cef_transition_type_t) {
        if (f->is_main(f)) readPageTitle(b, true);
        f->base.release(&f->base);
        releaseBrowser(b);
    };
    client.api.get_load_handler = [](cef_client_t *) { return load.retain(); };
}
