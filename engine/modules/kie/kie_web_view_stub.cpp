/**************************************************************************/
/*  kie_web_view_stub.cpp                                                 */
/*  Platforms without an embedded web view: callers use the browser.      */
/**************************************************************************/

#include "kie_web_view.h"

#include "core/object/class_db.h"

bool KieWebView::is_supported() {
	return false;
}

void KieWebView::load_url(const String &p_url) {}
void KieWebView::reload() {}
void KieWebView::clear() {}
void KieWebView::set_suspended(bool p_suspended) {}
void KieWebView::_sync() {}
void KieWebView::_destroy_native() {}
void KieWebView::_native_event(const String &p_event, const String &p_detail) {}
void KieWebView::_notification(int p_what) {}

void KieWebView::_bind_methods() {
	ADD_SIGNAL(MethodInfo("page_event", PropertyInfo(Variant::STRING, "event"), PropertyInfo(Variant::STRING, "detail")));
}

KieWebView::KieWebView() {}
KieWebView::~KieWebView() {}
