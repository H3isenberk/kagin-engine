/**************************************************************************/
/*  kie_web_view.h                                                        */
/*  Kagin Engine: a system web view placed over a Control.                */
/*                                                                        */
/*  macOS: a WKWebView added as a subview of the editor window's content  */
/*  view and kept on top of this Control's rectangle. Other platforms:    */
/*  not supported (is_supported() is false, callers fall back to the      */
/*  browser). Only loopback pages are shown; every other link opens in    */
/*  the person's browser.                                                 */
/**************************************************************************/

#pragma once

#include "scene/gui/control.h"

class KieWebView : public Control {
	GDCLASS(KieWebView, Control);

	void *native = nullptr; // Retained KieWebViewHost (Objective-C), macOS only.
	bool page_requested = false;
	bool suspended = false;
	bool exiting = false;
	bool last_shown = false;
	Rect2 last_rect;

	void _sync();
	void _destroy_native();

protected:
	void _notification(int p_what);
	static void _bind_methods();

public:
	static bool is_supported();

	void load_url(const String &p_url);
	void reload();
	void clear();
	bool has_page() const { return page_requested; }
	// Hides the native view without unloading the page (for example while a dialog covers it).
	void set_suspended(bool p_suspended);

	// Called by the native side.
	void _native_event(const String &p_event, const String &p_detail);

	KieWebView();
	~KieWebView();
};
