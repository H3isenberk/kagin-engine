/**************************************************************************/
/*  kie_editor_plugin.cpp                                                 */
/**************************************************************************/

#include "kie_editor_plugin.h"

#include "kie_agent_studio_view.h"
#include "kie_asset_catalog.h"
#include "kie_bridge.h"
#include "kie_lab_dock.h"
#include "kie_supervisor.h"

#include "core/object/callable_mp.h"
#include "core/os/os.h"
#include "editor/editor_node.h"
#include "editor/settings/editor_settings.h"
#include "editor/themes/editor_scale.h"
#include "scene/gui/box_container.h"
#include "scene/gui/button.h"
#include "scene/gui/label.h"
#include "scene/gui/text_edit.h"
#include "scene/main/timer.h"
#include "servers/display/display_server.h"

/* Agent Studio dock */

KieAgentStudioDock::KieAgentStudioDock() {
	set_name("Agent Studio");
	set_icon_name("Script");
	set_default_slot(EditorDock::DOCK_SLOT_RIGHT_BL);

	VBoxContainer *vb = memnew(VBoxContainer);
	add_child(vb);

	server_status = memnew(Label);
	server_status->set_text("Agent server: stopped");
	vb->add_child(server_status);

	server_detail = memnew(Label);
	server_detail->set_autowrap_mode(TextServer::AUTOWRAP_WORD_SMART);
	server_detail->add_theme_color_override("font_color", Color(0.7, 0.7, 0.7));
	vb->add_child(server_detail);

	HBoxContainer *hb = memnew(HBoxContainer);
	vb->add_child(hb);
	start_button = memnew(Button);
	start_button->set_text("Start");
	start_button->connect(SceneStringName(pressed), callable_mp(this, &KieAgentStudioDock::_on_start));
	hb->add_child(start_button);
	stop_button = memnew(Button);
	stop_button->set_text("Stop");
	stop_button->connect(SceneStringName(pressed), callable_mp(this, &KieAgentStudioDock::_on_stop));
	hb->add_child(stop_button);
	restart_button = memnew(Button);
	restart_button->set_text("Restart");
	restart_button->connect(SceneStringName(pressed), callable_mp(this, &KieAgentStudioDock::_on_restart));
	hb->add_child(restart_button);

	open_button = memnew(Button);
	open_button->set_text("Open Agent Studio");
	open_button->set_tooltip_text("Shows the agent workspace (threads, terminals, Git, diffs) in the Agents tab of the editor.");
	open_button->connect(SceneStringName(pressed), callable_mp(this, &KieAgentStudioDock::_on_open_studio));
	vb->add_child(open_button);

	bridge_status = memnew(Label);
	bridge_status->set_autowrap_mode(TextServer::AUTOWRAP_WORD_SMART);
	vb->add_child(bridge_status);

	audit_button = memnew(Button);
	audit_button->set_text("Show engine tool audit log");
	audit_button->connect(SceneStringName(pressed), callable_mp(this, &KieAgentStudioDock::_on_open_audit));
	vb->add_child(audit_button);

	log_view = memnew(TextEdit);
	log_view->set_editable(false);
	log_view->set_v_size_flags(Control::SIZE_EXPAND_FILL);
	log_view->set_custom_minimum_size(Size2(0, 160) * EDSCALE);
	log_view->set_line_wrapping_mode(TextEdit::LINE_WRAPPING_BOUNDARY);
	vb->add_child(log_view);

	refresh_timer = memnew(Timer);
	refresh_timer->set_wait_time(1.0);
	refresh_timer->connect("timeout", callable_mp(this, &KieAgentStudioDock::_refresh));
	add_child(refresh_timer);
}

void KieAgentStudioDock::_notification(int p_what) {
	switch (p_what) {
		case NOTIFICATION_READY:
		case NOTIFICATION_VISIBILITY_CHANGED: {
			// Refresh only while visible: no polling cost when the dock is hidden.
			// Visibility can change before the dock is in the tree; the timer needs the tree.
			if (!is_inside_tree() || !refresh_timer->is_inside_tree()) {
				break;
			}
			if (is_visible_in_tree()) {
				_refresh();
				refresh_timer->start();
			} else {
				refresh_timer->stop();
			}
		} break;
	}
}

void KieAgentStudioDock::_refresh() {
	KieSupervisor *sup = KieSupervisor::get_singleton();
	if (sup) {
		server_status->set_text("Agent server: " + sup->get_state_name());
		String detail;
		if (sup->get_state() == KieSupervisor::STATE_RUNNING || sup->get_state() == KieSupervisor::STATE_STARTING) {
			detail = vformat("pid %d, http://127.0.0.1:%d, restarts %d", sup->get_pid(), sup->get_server_port(), sup->get_restarts());
		}
		if (sup->get_state() == KieSupervisor::STATE_UNCONFIGURED) {
			detail = "T3 Code was not found. Run tools/build-t3.sh, put `t3` on PATH, or set Editor Settings > KIE > Agent Server > T3 Command.";
		}
		if (!sup->get_last_error().is_empty()) {
			detail += (detail.is_empty() ? "" : "\n") + sup->get_last_error();
		}
		server_detail->set_text(detail);
		bool running = sup->get_state() == KieSupervisor::STATE_RUNNING;
		open_button->set_disabled(!running);
		start_button->set_disabled(running || sup->get_state() == KieSupervisor::STATE_STARTING);
		stop_button->set_disabled(sup->get_state() == KieSupervisor::STATE_STOPPED);
		log_view->set_text(sup->read_log_tail(40));
		log_view->set_caret_line(log_view->get_line_count());
	}
	KieBridge *br = KieBridge::get_singleton();
	if (br) {
		if (br->is_listening()) {
			bridge_status->set_text(vformat("Engine bridge: 127.0.0.1:%d, %d client(s), %d call(s), %d denied, %d awaiting approval", br->get_port(), br->get_client_count(), (int64_t)br->get_requests_served(), (int64_t)br->get_requests_denied(), br->get_pending_approvals()));
		} else {
			bridge_status->set_text("Engine bridge: not listening");
		}
	}
}

void KieAgentStudioDock::_on_start() {
	KieSupervisor::get_singleton()->start();
	_refresh();
}

void KieAgentStudioDock::_on_stop() {
	KieSupervisor::get_singleton()->stop();
	_refresh();
}

void KieAgentStudioDock::_on_restart() {
	KieSupervisor::get_singleton()->restart();
	_refresh();
}

void KieAgentStudioDock::_on_open_studio() {
	if (studio_view) {
		// The Agents tab inside the editor; it falls back to the browser where no web view exists.
		studio_view->open_studio();
		return;
	}
	String err;
	String url = KieSupervisor::get_singleton()->create_pairing_url(err);
	if (url.is_empty()) {
		EditorNode::get_singleton()->show_warning(err);
		return;
	}
	OS::get_singleton()->shell_open(url);
}

void KieAgentStudioDock::_on_open_audit() {
	KieBridge *br = KieBridge::get_singleton();
	if (br && !br->get_audit_path().is_empty()) {
		OS::get_singleton()->shell_show_in_file_manager(br->get_audit_path(), true);
	}
}

/* Plugin */

KieEditorPlugin::KieEditorPlugin() {
	EDITOR_DEF("kie/agent_server/t3_command", "");
	EDITOR_DEF("kie/agent_server/autostart", true);
	EDITOR_DEF("kie/bridge/enabled", true);

	KieSupervisor::ensure_tool_path();

	bridge = memnew(KieBridge);
	supervisor = memnew(KieSupervisor);
	EditorNode::get_singleton()->add_child(bridge);
	EditorNode::get_singleton()->add_child(supervisor);

	bool headless = DisplayServer::get_singleton()->get_name() == "headless";
	if (!headless) {
		dock = memnew(KieAgentStudioDock);
		add_dock(dock);
		lab_dock = memnew(KieLabDock);
		add_dock(lab_dock);
		studio_view = memnew(KieAgentStudioView);
		studio_view->set_v_size_flags(Control::SIZE_EXPAND_FILL);
		add_dock(studio_view);
		studio_view->set_anchors_and_offsets_preset(Control::PRESET_FULL_RECT);
		studio_view->hide();
		dock->set_studio_view(studio_view);
		asset_catalog = memnew(KieAssetCatalog);
		asset_catalog->set_v_size_flags(Control::SIZE_EXPAND_FILL);
		add_dock(asset_catalog);
		asset_catalog->set_anchors_and_offsets_preset(Control::PRESET_FULL_RECT);
		asset_catalog->hide();
	}
}

KieEditorPlugin::~KieEditorPlugin() {
	if (dock) {
		remove_dock(dock);
		memdelete(dock);
	}
	if (lab_dock) {
		remove_dock(lab_dock);
		memdelete(lab_dock);
	}
	if (asset_catalog) {
		remove_dock(asset_catalog);
		memdelete(asset_catalog);
	}
	if (studio_view) {
		remove_dock(studio_view);
		memdelete(studio_view);
	}
}

void KieEditorPlugin::_notification(int p_what) {
	switch (p_what) {
		case NOTIFICATION_READY: {
			String bridge_env = OS::get_singleton()->get_environment("KIE_BRIDGE");
			bool bridge_on = bridge_env.is_empty() ? (bool)EDITOR_GET("kie/bridge/enabled") : bridge_env != "0";
			if (bridge_on) {
				Error err = bridge->start();
				if (err != OK) {
					WARN_PRINT(vformat("KIE bridge failed to start (error %d).", err));
				}
			}
			String auto_env = OS::get_singleton()->get_environment("KIE_AGENT_SERVER");
			bool autostart = auto_env.is_empty() ? (bool)EDITOR_GET("kie/agent_server/autostart") : auto_env != "0";
			if (autostart) {
				supervisor->start();
			}
		} break;
	}
}
