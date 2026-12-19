/**************************************************************************/
/*  kie_web_view.mm                                                       */
/*  macOS implementation of KieWebView (WKWebView).                       */
/**************************************************************************/

#include "kie_web_view.h"

#include "core/object/callable_mp.h"
#include "core/object/class_db.h"
#include "core/os/os.h"
#include "scene/main/window.h"
#include "servers/display/display_server.h"

// CoreText declares its own FontVariation, which collides with Godot's class of that name.
#define FontVariation __CTFontVariation
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#undef FontVariation

// KIE keeps its web data (cookies, local storage of the agent workspace) apart from every
// other app that shares the editor's bundle identifier.
static NSString *const KIE_DATA_STORE_UUID = @"6B1E0C52-7C0B-4E0E-9A54-4B49452D5733";

static bool _kie_is_loopback(NSURL *p_url) {
	if (!p_url) {
		return false;
	}
	NSString *scheme = p_url.scheme.lowercaseString;
	if ([scheme isEqualToString:@"about"] || [scheme isEqualToString:@"blob"] || [scheme isEqualToString:@"data"]) {
		return true;
	}
	if (![scheme isEqualToString:@"http"] && ![scheme isEqualToString:@"https"] && ![scheme isEqualToString:@"ws"] && ![scheme isEqualToString:@"wss"]) {
		return false;
	}
	NSString *host = p_url.host.lowercaseString;
	return [host isEqualToString:@"127.0.0.1"] || [host isEqualToString:@"localhost"] || [host isEqualToString:@"::1"] || [host isEqualToString:@"[::1]"];
}

// The editor has no Edit menu, so the standard editing shortcuts never reach a web view
// through the menu. Send them to the responder chain while the web view has keyboard focus.
@interface KieWKWebView : WKWebView
@end

@implementation KieWKWebView

- (BOOL)performKeyEquivalent:(NSEvent *)event {
	NSResponder *fr = self.window.firstResponder;
	BOOL focused = [fr isKindOfClass:[NSView class]] && [(NSView *)fr isDescendantOf:self];
	if (focused && event.type == NSEventTypeKeyDown) {
		NSEventModifierFlags flags = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
		NSString *key = event.charactersIgnoringModifiers.lowercaseString;
		SEL action = nil;
		if (flags == NSEventModifierFlagCommand) {
			if ([key isEqualToString:@"c"]) {
				action = @selector(copy:);
			} else if ([key isEqualToString:@"v"]) {
				action = @selector(paste:);
			} else if ([key isEqualToString:@"x"]) {
				action = @selector(cut:);
			} else if ([key isEqualToString:@"a"]) {
				action = @selector(selectAll:);
			} else if ([key isEqualToString:@"z"]) {
				action = NSSelectorFromString(@"undo:");
			}
		} else if (flags == (NSEventModifierFlagCommand | NSEventModifierFlagShift) && [key isEqualToString:@"z"]) {
			action = NSSelectorFromString(@"redo:");
		}
		if (action && [NSApp sendAction:action to:nil from:self]) {
			return YES;
		}
	}
	return [super performKeyEquivalent:event];
}

@end

@interface KieWebViewHost : NSObject <WKNavigationDelegate, WKUIDelegate>
@property(nonatomic, strong) KieWKWebView *webView;
@property(nonatomic, assign) uint64_t ownerId;
@end

@implementation KieWebViewHost

- (instancetype)initWithOwner:(uint64_t)ownerId {
	self = [super init];
	if (self) {
		_ownerId = ownerId;
		WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
		if (@available(macOS 14.0, *)) {
			config.websiteDataStore = [WKWebsiteDataStore dataStoreForIdentifier:[[NSUUID alloc] initWithUUIDString:KIE_DATA_STORE_UUID]];
		}
		if (OS::get_singleton()->has_environment("KIE_WEBVIEW_DEBUG")) {
			[config.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
		}
		_webView = [[KieWKWebView alloc] initWithFrame:NSMakeRect(0, 0, 100, 100) configuration:config];
		_webView.navigationDelegate = self;
		_webView.UIDelegate = self;
		_webView.hidden = YES;
		_webView.autoresizingMask = NSViewNotSizable;
		// No white flash on the dark editor before the page paints.
		@try {
			[_webView setValue:@NO forKey:@"drawsBackground"];
		} @catch (NSException *e) {
		}
	}
	return self;
}

- (void)notify:(NSString *)event detail:(NSString *)detail {
	KieWebView *owner = ObjectDB::get_instance<KieWebView>(ObjectID(_ownerId));
	if (owner) {
		callable_mp(owner, &KieWebView::_native_event).call_deferred(String::utf8(event.UTF8String), String::utf8((detail ?: @"").UTF8String));
	}
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
	NSURL *url = action.request.URL;
	if (_kie_is_loopback(url)) {
		decisionHandler(WKNavigationActionPolicyAllow);
		return;
	}
	// Anything that is not the local agent server belongs in the person's browser.
	if (action.navigationType == WKNavigationTypeLinkActivated || action.targetFrame == nil || action.targetFrame.isMainFrame) {
		NSString *scheme = url.scheme.lowercaseString;
		if ([scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"] || [scheme isEqualToString:@"mailto"]) {
			[[NSWorkspace sharedWorkspace] openURL:url];
		}
	}
	decisionHandler(WKNavigationActionPolicyCancel);
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)windowFeatures {
	NSURL *url = action.request.URL;
	if (_kie_is_loopback(url)) {
		[webView loadRequest:action.request];
	} else if (url && ([url.scheme.lowercaseString isEqualToString:@"http"] || [url.scheme.lowercaseString isEqualToString:@"https"])) {
		[[NSWorkspace sharedWorkspace] openURL:url];
	}
	return nil;
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
	// Path only: the pairing link carries a one-time token in its query or fragment.
	[self notify:@"finished" detail:webView.URL.path];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
	if (error.code == NSURLErrorCancelled) {
		return;
	}
	[self notify:@"failed" detail:error.localizedDescription];
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
	if (error.code == NSURLErrorCancelled) {
		return;
	}
	[self notify:@"failed" detail:error.localizedDescription];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
	[self notify:@"crashed" detail:@"The web content process stopped."];
}

- (void)webView:(WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))completionHandler {
	NSAlert *alert = [[NSAlert alloc] init];
	alert.messageText = @"Agent Studio";
	alert.informativeText = message ?: @"";
	[alert runModal];
	completionHandler();
}

- (void)webView:(WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completionHandler {
	NSAlert *alert = [[NSAlert alloc] init];
	alert.messageText = @"Agent Studio";
	alert.informativeText = message ?: @"";
	[alert addButtonWithTitle:@"OK"];
	[alert addButtonWithTitle:@"Cancel"];
	completionHandler([alert runModal] == NSAlertFirstButtonReturn);
}

- (void)webView:(WKWebView *)webView runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))completionHandler {
	NSOpenPanel *panel = [NSOpenPanel openPanel];
	panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
	panel.canChooseDirectories = parameters.allowsDirectories;
	panel.canChooseFiles = YES;
	completionHandler([panel runModal] == NSModalResponseOK ? panel.URLs : nil);
}

@end

static KieWebViewHost *_host(void *p_native) {
	return (__bridge KieWebViewHost *)p_native;
}

bool KieWebView::is_supported() {
	return DisplayServer::get_singleton() && DisplayServer::get_singleton()->get_name() == "macOS";
}

void KieWebView::load_url(const String &p_url) {
	if (!is_supported()) {
		return;
	}
	if (!native) {
		KieWebViewHost *host = [[KieWebViewHost alloc] initWithOwner:(uint64_t)get_instance_id()];
		native = (void *)CFBridgingRetain(host);
	}
	NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:p_url.utf8().get_data()]];
	if (!url || !_kie_is_loopback(url)) {
		_native_event("failed", "Only pages of the local agent server are shown here.");
		return;
	}
	page_requested = true;
	[_host(native).webView loadRequest:[NSURLRequest requestWithURL:url]];
	_sync();
}

void KieWebView::reload() {
	if (native && page_requested) {
		[_host(native).webView reload];
	}
}

void KieWebView::clear() {
	page_requested = false;
	if (native) {
		[_host(native).webView stopLoading];
		[_host(native).webView loadHTMLString:@"" baseURL:nil];
	}
	_sync();
}

void KieWebView::set_suspended(bool p_suspended) {
	suspended = p_suspended;
	_sync();
}

void KieWebView::_destroy_native() {
	if (native) {
		KieWebViewHost *host = (KieWebViewHost *)CFBridgingRelease(native);
		native = nullptr;
		host.ownerId = 0;
		host.webView.navigationDelegate = nil;
		host.webView.UIDelegate = nil;
		[host.webView stopLoading];
		[host.webView removeFromSuperview];
	}
}

void KieWebView::_sync() {
	if (!native) {
		return;
	}
	WKWebView *wv = _host(native).webView;
	bool shown = page_requested && !suspended && !exiting && is_inside_tree() && is_visible_in_tree();
	NSView *parent = nil;
	if (shown) {
		Window *win = get_window();
		DisplayServerEnums::WindowID wid = win ? win->get_window_id() : DisplayServerEnums::INVALID_WINDOW_ID;
		if (wid != DisplayServerEnums::INVALID_WINDOW_ID) {
			parent = (__bridge NSView *)(void *)DisplayServer::get_singleton()->window_get_native_handle(DisplayServerEnums::WINDOW_VIEW, wid);
		}
		shown = parent != nil;
	}
	if (!shown) {
		if (last_shown) {
			// Give the keyboard back to the editor before the web view disappears.
			NSResponder *fr = wv.window.firstResponder;
			if ([fr isKindOfClass:[NSView class]] && [(NSView *)fr isDescendantOf:wv]) {
				[wv.window makeFirstResponder:wv.superview];
			}
			wv.hidden = YES;
			last_shown = false;
		}
		return;
	}
	if (wv.superview != parent) {
		[wv removeFromSuperview];
		[parent addSubview:wv];
		last_rect = Rect2();
	}
	// Control rectangle in window pixels -> view points (AppKit's origin is bottom-left).
	Rect2 px = (get_viewport_transform() * get_global_transform()).xform(Rect2(Point2(), get_size()));
	if (px != last_rect || !last_shown) {
		NSRect r = [parent convertRectFromBacking:NSMakeRect(px.position.x, px.position.y, px.size.x, px.size.y)];
		if (!parent.isFlipped) {
			r.origin.y = parent.bounds.size.height - r.origin.y - r.size.height;
		}
		wv.frame = NSIntegralRect(r);
		last_rect = px;
	}
	if (!last_shown) {
		wv.hidden = NO;
		last_shown = true;
	}
}

void KieWebView::_native_event(const String &p_event, const String &p_detail) {
	emit_signal(SNAME("page_event"), p_event, p_detail);
}

void KieWebView::_notification(int p_what) {
	switch (p_what) {
		case NOTIFICATION_ENTER_TREE: {
			exiting = false;
			set_process(true);
		} break;
		case NOTIFICATION_PROCESS:
		case NOTIFICATION_VISIBILITY_CHANGED:
		case NOTIFICATION_RESIZED: {
			_sync();
		} break;
		case NOTIFICATION_EXIT_TREE: {
			exiting = true;
			_sync();
		} break;
		case NOTIFICATION_PREDELETE: {
			_destroy_native();
		} break;
	}
}

void KieWebView::_bind_methods() {
	ADD_SIGNAL(MethodInfo("page_event", PropertyInfo(Variant::STRING, "event"), PropertyInfo(Variant::STRING, "detail")));
}

KieWebView::KieWebView() {
	set_mouse_filter(MOUSE_FILTER_IGNORE);
}

KieWebView::~KieWebView() {
	_destroy_native();
}
