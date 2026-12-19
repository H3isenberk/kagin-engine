/**************************************************************************/
/*  register_types.cpp                                                    */
/*  Kagin Engine editor module.                                           */
/**************************************************************************/

#include "register_types.h"

#include "core/object/class_db.h"

#ifdef TOOLS_ENABLED
#include "kie_agent_studio_view.h"
#include "kie_asset_catalog.h"
#include "kie_bridge.h"
#include "kie_editor_plugin.h"
#include "kie_supervisor.h"
#include "kie_web_view.h"

#include "editor/plugins/editor_plugin.h"
#endif

void initialize_kie_module(ModuleInitializationLevel p_level) {
#ifdef TOOLS_ENABLED
	if (p_level == MODULE_INITIALIZATION_LEVEL_EDITOR) {
		GDREGISTER_CLASS(KieBridge);
		GDREGISTER_CLASS(KieSupervisor);
		GDREGISTER_CLASS(KieAgentStudioDock);
		GDREGISTER_CLASS(KieWebView);
		GDREGISTER_CLASS(KieAgentStudioView);
		GDREGISTER_CLASS(KieAssetCatalog);
		GDREGISTER_CLASS(KieEditorPlugin);
		EditorPlugins::add_by_type<KieEditorPlugin>();
	}
#endif
}

void uninitialize_kie_module(ModuleInitializationLevel p_level) {
}
