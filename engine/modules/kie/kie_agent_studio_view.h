/**************************************************************************/
/*  kie_agent_studio_view.h                                               */
/*  Kagin Engine: Agent Studio inside the editor window.                  */
/*                                                                        */
/*  A main-screen tab (next to 2D, 3D, Script) that shows the local agent */
/*  server's web workspace in a system web view. Where no web view is     */
/*  available, or when the person prefers it, the same workspace opens in */
/*  the browser.                                                          */
/**************************************************************************/

#pragma once

#include "core/os/thread.h"
#include "editor/docks/editor_dock.h"

class Button;
class Label;
class KieWebView;

class KieAgentStudioView : public EditorDock {
	GDCLASS(KieAgentStudioView, EditorDock);

	Label *status = nullptr;
	Button *reload_button = nullptr;
	Button *browser_button = nullptr;
	Label *placeholder = nullptr;
	KieWebView *web = nullptr;

	Thread pair_thread;
	bool pairing = false;
	bool pair_for_browser = false;
	String pair_command;
	String pair_home;
	int64_t loaded_pid = 0; // Agent server process the shown page belongs to.
	String page_error;

	void _update();
	void _start_pairing(bool p_for_browser);
	static void _pair_main(void *p_self);
	void _pair_done(const String &p_url, const String &p_error);
	void _on_state_changed(const String &p_state);
	void _on_page_event(const String &p_event, const String &p_detail);
	void _on_reload();
	void _on_open_browser();

protected:
	void _notification(int p_what);

public:
	// Shows the workspace: the embedded tab where supported, else the browser.
	void open_studio();

	KieAgentStudioView();
	~KieAgentStudioView();
};
