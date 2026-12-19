/**************************************************************************/
/*  kie_editor_plugin.h                                                   */
/*  Kagin Engine: editor integration (Agent Studio dock).                 */
/**************************************************************************/

#pragma once

#include "editor/docks/editor_dock.h"
#include "editor/plugins/editor_plugin.h"

class Button;
class Label;
class RichTextLabel;
class TextEdit;
class Timer;
class KieBridge;
class KieSupervisor;
class KieLabDock;
class KieAgentStudioView;
class KieAssetCatalog;

class KieAgentStudioDock : public EditorDock {
	GDCLASS(KieAgentStudioDock, EditorDock);

	Label *server_status = nullptr;
	Label *bridge_status = nullptr;
	Label *server_detail = nullptr;
	Button *start_button = nullptr;
	Button *stop_button = nullptr;
	Button *restart_button = nullptr;
	Button *open_button = nullptr;
	Button *audit_button = nullptr;
	TextEdit *log_view = nullptr;
	Timer *refresh_timer = nullptr;
	KieAgentStudioView *studio_view = nullptr;

	void _refresh();
	void _on_start();
	void _on_stop();
	void _on_restart();
	void _on_open_studio();
	void _on_open_audit();

protected:
	void _notification(int p_what);

public:
	void set_studio_view(KieAgentStudioView *p_view) { studio_view = p_view; }

	KieAgentStudioDock();
};

class KieEditorPlugin : public EditorPlugin {
	GDCLASS(KieEditorPlugin, EditorPlugin);

	KieBridge *bridge = nullptr;
	KieSupervisor *supervisor = nullptr;
	KieAgentStudioDock *dock = nullptr;
	KieLabDock *lab_dock = nullptr;
	KieAgentStudioView *studio_view = nullptr;
	KieAssetCatalog *asset_catalog = nullptr;

protected:
	void _notification(int p_what);

public:
	virtual String get_plugin_name() const override { return "KIE"; }

	KieEditorPlugin();
	~KieEditorPlugin();
};
