#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <CEFPane.h>
#import <CoreImage/CoreImage.h>
#import <IOSurface/IOSurface.h>

extern void aurqis_mac_did_drain(void);

// The v1 SDK places one rendering view immediately below the front WKWebView.
@interface AURQISBrowserTab : NSObject
@property CEFPane *pane;
@property NSView *surface;
@property BOOL closing;
@property BOOL capturing;
@end
@implementation AURQISBrowserTab
@end

@interface AURQISPaneHost : NSObject <WKScriptMessageHandler, WKScriptMessageHandlerWithReply>
@property NSURL *origin;
@property NSURL *executable;
@property (weak) WKWebView *webView;
@property NSMutableDictionary<NSNumber *, AURQISBrowserTab *> *tabs;
@property NSNumber *visibleSession;
@property (weak) WKUserContentController *controller;
@property NSMutableArray<NSDictionary *> *pending;
@property NSString *document;
@property BOOL draining;
@property BOOL traceEvents;
@property NSMutableSet<NSNumber *> *openedSessions;
- (void)receive:(NSDictionary *)message;
- (void)finishTabs;
@end

// All access is on AppKit's main thread. Only the main document owns a pane.
static AURQISPaneHost *host;

@implementation AURQISPaneHost
- (BOOL)acceptsMessage:(WKScriptMessage *)msg {
    WKSecurityOrigin *origin = msg.frameInfo.securityOrigin;
    return msg.frameInfo.mainFrame && [origin.protocol isEqual:_origin.scheme] &&
        [origin.host isEqual:_origin.host] && origin.port == _origin.port.integerValue &&
        [msg.body isKindOfClass:NSDictionary.class];
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)msg {
    if (![self acceptsMessage:msg]) return;
    if (_webView) [self receive:msg.body];
    else [_pending addObject:msg.body];
}

// Encode the immutable IOSurface already displayed by this tab. Screen and sibling
// windows are never involved, and encoding does not block the AppKit event loop.
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)msg
                 replyHandler:(void (^)(id, NSString *))reply {
    if (![self acceptsMessage:msg] || !_document || ![_document isEqual:msg.body[@"document"]]) {
        reply(nil, @"The browser document changed");
        return;
    }
    NSNumber *session = msg.body[@"session"];
    AURQISBrowserTab *tab = [session isKindOfClass:NSNumber.class] ? _tabs[session] : nil;
    if (!tab || tab.closing || tab.capturing || ![_visibleSession isEqual:session]) {
        reply(nil, @"The browser tab is not available");
        return;
    }
    IOSurfaceRef surface = NULL;
    for (CALayer *layer in tab.surface.layer.sublayers) {
        CFTypeRef contents = (__bridge CFTypeRef)layer.contents;
        if (contents && CFGetTypeID(contents) == IOSurfaceGetTypeID()) {
            surface = (IOSurfaceRef)CFRetain(contents);
            break;
        }
    }
    if (!surface) {
        reply(nil, @"The browser has not presented a frame");
        return;
    }
    tab.capturing = YES;
    NSString *document = _document;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        @autoreleasepool {
            CIImage *image = [CIImage imageWithIOSurface:surface];
            CGFloat longest = MAX(image.extent.size.width, image.extent.size.height);
            if (longest > 2048) {
                CGFloat scale = 2048 / longest;
                image = [image imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)];
            }
            static CIContext *context;
            static dispatch_once_t once;
            dispatch_once(&once, ^{ context = [CIContext contextWithOptions:nil]; });
            CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
            NSData *png = image ? [context PNGRepresentationOfImage:image format:kCIFormatRGBA8 colorSpace:space options:@{}] : nil;
            CGColorSpaceRelease(space);
            CFRelease(surface);
            NSString *base64 = png.length && png.length <= 20 * 1024 * 1024 ? [png base64EncodedStringWithOptions:0] : nil;
            dispatch_async(dispatch_get_main_queue(), ^{
                tab.capturing = NO;
                if (self.tabs[session] != tab || tab.closing || ![self.document isEqual:document]) reply(nil, @"The browser tab closed");
                else if (base64) reply(base64, nil);
                else reply(nil, @"The browser frame could not be encoded");
            });
        }
    });
}

- (void)resumeWhenDrained {
    if (_draining && !_tabs.count) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (host == self && self.draining && !self.tabs.count)
                aurqis_mac_did_drain();
        });
    }
}

- (void)finishTabs {
    NSArray<AURQISBrowserTab *> *tabs = _tabs.allValues;
    [_tabs removeAllObjects];
    _visibleSession = nil;
    // Start all shutdowns before waiting for any individual sidecar.
    for (AURQISBrowserTab *tab in tabs) [tab.pane frontDocumentWillChange];
    for (AURQISBrowserTab *tab in tabs) [tab.pane finish];
}

- (AURQISBrowserTab *)attachTabForSession:(NSNumber *)session {
    WKWebView *front = _webView;
    CEFPane *pane = [[CEFPane alloc] initWithWebView:front executable:_executable];
    NSArray<NSView *> *siblings = front.superview.subviews;
    NSUInteger index = [siblings indexOfObjectIdenticalTo:front];
    if (pane && index != NSNotFound && index > 0) {
        AURQISBrowserTab *tab = [AURQISBrowserTab new];
        tab.pane = pane;
        tab.surface = siblings[index - 1];
        [pane handleMessage:@{@"type": @"underlay.document", @"document": _document}];
        return tab;
    }
    [pane finish];
    [front callAsyncJavaScript:@"if (window.__underlayDocument === token) {"
        "for(const type of ['pane.error','pane.closed']) window.dispatchEvent(new CustomEvent(type,"
        "{detail:{type,version:1,session,error:'attach',message:'Cannot attach the browser view'}}));}"
        arguments:@{@"token": _document, @"session": session} inFrame:nil inContentWorld:WKContentWorld.pageWorld
        completionHandler:nil];
    return nil;
}

- (void)receive:(NSDictionary *)message {
    NSString *type = message[@"type"];
    NSNumber *session = message[@"session"];
    if (_traceEvents && ([@[@"aurqis.closedObserved", @"pane.open", @"pane.close", @"pane.navigate",
                            @"key.enter", @"ime.commit", @"key.arrow", @"mouse.wheel"] containsObject:type ?: @""])) {
        NSLog(@"AURQIS underlay %@ session=%@", type, session);
    }
    if ([type isEqual:@"underlay.document"]) {
        NSString *token = message[@"document"];
        if (![token isKindOfClass:NSString.class] || !token.length) return;
        if (![_document isEqual:token]) {
            _document = token;
            [_openedSessions removeAllObjects];
            [self finishTabs];
            [self resumeWhenDrained];
        }
        return;
    }
    if (![session isKindOfClass:NSNumber.class]) return;
    AURQISBrowserTab *tab = _tabs[session];
    if ([type isEqual:@"aurqis.closedObserved"]) {
        if (tab && [_document isEqual:message[@"document"]]) {
            [_tabs removeObjectForKey:session];
            if ([_visibleSession isEqual:session]) _visibleSession = nil;
            [tab.pane finish];
            [self resumeWhenDrained];
        }
        return;
    }
    if (![message[@"version"] isEqual:@1] || !_document) return;
    if ([type isEqual:@"pane.open"]) {
        // IDs are unique within a front document. A smaller ID can open later
        // when its tab first gets a visible, nonzero rectangle.
        if (_draining || [_openedSessions containsObject:session]) return;
        double number = session.doubleValue;
        if (!(number >= 1 && number <= 9007199254740991. && trunc(number) == number)) return;
        [_openedSessions addObject:session];
        tab = [self attachTabForSession:session];
        if (!tab) return;
        _tabs[session] = tab;
    }
    if (!tab || tab.closing || _draining) return;
    if ([type isEqual:@"pane.open"] || [type isEqual:@"pane.resize"]) {
        BOOL visible = !message[@"visible"] || [message[@"visible"] boolValue];
        if (visible) {
            if (_visibleSession && ![_visibleSession isEqual:session]) _tabs[_visibleSession].surface.hidden = YES;
            _visibleSession = session;
        } else if ([_visibleSession isEqual:session]) {
            _visibleSession = nil;
        }
        tab.surface.hidden = !visible;
    } else if ([type isEqual:@"pane.close"]) {
        tab.closing = YES;
        tab.surface.hidden = YES;
        if ([_visibleSession isEqual:session]) _visibleSession = nil;
    } else if (![_visibleSession isEqual:session] && ![type isEqual:@"pane.navigate"]) {
        return;
    }
    [tab.pane handleMessage:message];
}
@end

void *aurqis_mac_create_config(const char *origin) {
    host = [AURQISPaneHost new];
    host.origin = [NSURL URLWithString:[NSString stringWithUTF8String:origin]];
    host.tabs = [NSMutableDictionary dictionary];
    host.openedSessions = [NSMutableSet set];
    host.pending = [NSMutableArray array];
    host.traceEvents = [NSProcessInfo.processInfo.environment[@"AURQIS_UNDERLAY_TRACE_EVENTS"] boolValue];
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    [CEFPane prepareFrontConfiguration:config];
    host.controller = config.userContentController;
    [host.controller addScriptMessageHandler:host name:@"probe"];
    [host.controller addScriptMessageHandlerWithReply:host contentWorld:WKContentWorld.pageWorld name:@"aurqisBrowserScreenshot"];
    // Defer acknowledgement until the app's session subscribers have all run.
    NSString *script = @"window.addEventListener('pane.closed', e => {"
        "const s=e.detail?.session, document=window.__underlayDocument;"
        "queueMicrotask(()=>window.webkit.messageHandlers.probe.postMessage("
        "{type:'aurqis.closedObserved',session:s,document}));});";
    [host.controller addUserScript:[[WKUserScript alloc] initWithSource:script
        injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    return (__bridge_retained void *)config;
}

bool aurqis_mac_attach(void *view, const char *devExecutable) {
    NSBundle *bundle = NSBundle.mainBundle;
    NSURL *exe = nil;
    if ([bundle.bundleURL.pathExtension isEqual:@"app"])
        exe = [bundle.bundleURL URLByAppendingPathComponent:@"Contents/Helpers/Sidecar.app/Contents/MacOS/Sidecar"];
    else if (devExecutable)
        exe = [NSURL fileURLWithPath:[NSString stringWithUTF8String:devExecutable]];
    if (!exe || ![NSFileManager.defaultManager isExecutableFileAtPath:exe.path]) return false;
    WKWebView *front = (__bridge WKWebView *)view;
    if (!front.superview) return false;
    host.webView = front;
    host.executable = exe;
    for (NSDictionary *msg in host.pending) [host receive:msg];
    host.pending = nil;
    return true;
}

bool aurqis_mac_defer_close(void) {
    if (!host.tabs.count) return false;
    if (!host.draining) {
        host.draining = YES;
        for (AURQISBrowserTab *tab in host.tabs.allValues) [tab.pane close];
        // A crashed web content process cannot acknowledge a close. Bound that path.
        AURQISPaneHost *closing = host;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            if (host == closing && closing.draining && closing.tabs.count) {
                NSLog(@"AURQIS underlay: window closed without a WebKit acknowledgement");
                [closing finishTabs];
                [closing resumeWhenDrained];
            }
        });
    }
    return true;
}

void aurqis_mac_finish(void) {
    [host.controller removeScriptMessageHandlerForName:@"probe"];
    [host.controller removeScriptMessageHandlerForName:@"aurqisBrowserScreenshot" contentWorld:WKContentWorld.pageWorld];
    [host finishTabs];
    host = nil;
}
