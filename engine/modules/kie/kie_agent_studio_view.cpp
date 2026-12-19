/**************************************************************************/
/*  kie_agent_studio_view.cpp                                             */
/**************************************************************************/

#include "kie_agent_studio_view.h"

#include "kie_supervisor.h"
#include "kie_web_view.h"

#include "core/object/callable_mp.h"
#include "core/os/os.h"
#include "editor/docks/editor_dock_manager.h"
#include "editor/editor_node.h"
#include "scene/gui/box_container.h"
#include "scene/gui/button.h"
#include "scene/gui/label.h"

KieAgentStudioView::KieAgentStudioView() {
	set_name("Agents");
	set_icon_name("Script");
	set_available_layouts(EditorDock::DOCK_LAYOUT_MAIN_SCREEN | EditorDock::DOCK_LAYOUT_FLOATING);
	set_default_slot(EditorDock::DOCK_SLOT_MAIN_SCREEN);

	VBoxContainer *vb = memnew(VBoxContainer);
	add_child(vb);

	HBoxContainer *bar = memnew(HBoxContainer);
	vb->add_child(bar);
	status = memnew(Label);
	status->set_h_size_flags(Control::SIZE_EXPAND_FILL);
	status->set_text_overrun_behavior(TextServer::OVERRUN_TRIM_ELLIPSIS);
	bar->add_child(status);
	reload_button = memnew(Button);
	reload_button->set_text("Reload");
	reload_button->set_tooltip_text("Reloads the agent workspace page.");
	reload_button->connect(SceneStringName(pressed), callable_mp(this, &KieAgentStudioView::_on_reload));
	bar->add_child(reload_button);
	browser_button = memnew(Button);
	browser_button->set_text("Open in Browser");
	browser_button->set_tooltip_text("Opens the same workspace in your browser with a one-time pairing link.");
	browser_button->connect(SceneStringName(pressed), callable_mp(this, &KieAgentStudioView::_on_open_browser));
	bar->add_child(browser_button);

	web = memnew(KieWebView);
	web->set_v_size_flags(Control::SIZE_EXPAND_FILL);
	web->connect("page_event", callable_mp(this, &KieAgentStudioView::_on_page_event));
	vb->add_child(web);

	placeholder = memnew(Label);
	placeholder->set_horizontal_alignment(HORIZONTAL_ALIGNMENT_CENTER);
	placeholder->set_vertical_alignment(VERTICAL_ALIGNMENT_CENTER);
	placeholder->set_autowrap_mode(TextServer::AUTOWRAP_WORD_SMART);
	placeholder->set_anchors_and_offsets_preset(Control::PRESET_FULL_RECT);
	web->add_child(placeholder);
}

KieAgentStudioView::~KieAgentStudioView() {
	if (pair_thread.is_started()) {
		pair_thread.wait_to_finish();
	}
}

void KieAgentStudioView::_notification(int p_what) {
	switch (p_what) {
		case NOTIFICATION_READY: {
			KieSupervisor *sup = KieSupervisor::get_singleton();
			if (sup) {
				sup->connect("state_changed", callable_mp(this, &KieAgentStudioView::_on_state_changed));
			}
			_update();
		} break;
		case NOTIFICATION_VISIBILITY_CHANGED: {
			if (is_inside_tree()) {
				_update();
			}
		} break;
	}
}

void KieAgentStudioView::_on_state_changed(const String &p_state) {
	_update();
}

void KieAgentStudioView::_update() {
	KieSupervisor *sup = KieSupervisor::get_singleton();
	if (!sup) {
		return;
	}
	bool running = sup->get_state() == KieSupervisor::STATE_RUNNING;
	bool embedded = KieWebView::is_supported();
	reload_button->set_disabled(!running || !embedded);
	browser_button->set_disabled(!running || pairing);

	if (!running) {
		if (web->has_page()) {
			web->clear();
		}
		loaded_pid = 0;
		page_error = String();
		status->set_text("Agent server: " + sup->get_state_name());
		String text;
		switch (sup->get_state()) {
			case KieSupervisor::STATE_STARTING:
			case KieSupervisor::STATE_BACKOFF:
				text = "The agent server is starting...";
				break;
			case KieSupervisor::STATE_UNCONFIGURED:
				text = "T3 Code was not found. Run tools/build-t3.sh, then press Start in the Agent Studio dock.";
				break;
			case KieSupervisor::STATE_FAILED:
				text = "The agent server failed to start.\n" + sup->get_last_error();
				break;
			default:
				text = "The agent server is stopped. Press Start in the Agent Studio dock.";
				break;
		}
		placeholder->set_text(text);
		return;
	}

	status->set_text(vformat("Agent server: running, http://127.0.0.1:%d", sup->get_server_port()));
	if (!embedded) {
		placeholder->set_text("The embedded view is available on macOS only. Use Open in Browser.");
		return;
	}
	if (!page_error.is_empty()) {
		placeholder->set_text("The workspace page could not be shown: " + page_error + "\nPress Reload, or use Open in Browser.");
		return;
	}
	// Load once per server process, and only when somebody is looking.
	if (loaded_pid != (int64_t)sup->get_pid() && is_visible_in_tree() && !pairing) {
		placeholder->set_text("Opening the agent workspace...");
		_start_pairing(false);
	}
}

void KieAgentStudioView::_start_pairing(bool p_for_browser) {
	KieSupervisor *sup = KieSupervisor::get_singleton();
	if (pairing || !sup || sup->get_state() != KieSupervisor::STATE_RUNNING) {
		return;
	}
	if (pair_thread.is_started()) {
		pair_thread.wait_to_finish();
	}
	pairing = true;
	pair_for_browser = p_for_browser;
	pair_command = sup->get_command();
	pair_home = sup->get_home_dir();
	browser_button->set_disabled(true);
	// `t3 pair` starts Node (about a second); keep the editor responsive meanwhile.
	pair_thread.start(&KieAgentStudioView::_pair_main, this);
}

void KieAgentStudioView::_pair_main(void *p_self) {
	KieAgentStudioView *self = static_cast<KieAgentStudioView *>(p_self);
	String error;
	String url = KieSupervisor::run_pairing(self->pair_command, self->pair_home, error);
	callable_mp(self, &KieAgentStudioView::_pair_done).call_deferred(url, error);
}

void KieAgentStudioView::_pair_done(const String &p_url, const String &p_error) {
	pairing = false;
	KieSupervisor *sup = KieSupervisor::get_singleton();
	bool running = sup && sup->get_state() == KieSupervisor::STATE_RUNNING;
	browser_button->set_disabled(!running);
	if (p_url.is_empty()) {
		if (pair_for_browser) {
			EditorNode::get_singleton()->show_warning(p_error);
		} else {
			page_error = p_error;
			_update();
		}
		return;
	}
	if (pair_for_browser) {
		OS::get_singleton()->shell_open(p_url);
		return;
	}
	if (!running) {
		_update();
		return;
	}
	loaded_pid = (int64_t)sup->get_pid();
	page_error = String();
	web->load_url(p_url);
}

void KieAgentStudioView::_on_page_event(const String &p_event, const String &p_detail) {
	if (p_event == "finished") {
		page_error = String();
		print_verbose("KIE Agent Studio: page loaded (" + p_detail + ")");
	} else {
		// The page is gone or never arrived: show the reason instead of an empty view.
		page_error = p_detail;
		web->clear();
		_update();
	}
}

void KieAgentStudioView::_on_reload() {
	if (web->has_page() && page_error.is_empty()) {
		web->reload();
		return;
	}
	// After a failure: pair again and load from scratch.
	page_error = String();
	loaded_pid = 0;
	_update();
}

void KieAgentStudioView::_on_open_browser() {
	_start_pairing(true);
}

void KieAgentStudioView::open_studio() {
	if (KieWebView::is_supported()) {
		EditorDockManager::get_singleton()->focus_dock(this);
	} else {
		_start_pairing(true);
	}
}
