/**************************************************************************/
/*  kie_bridge.cpp                                                        */
/*  Kagin Engine: Engine Intelligence Bridge.                             */
/**************************************************************************/

#include "kie_bridge.h"

#include "core/config/project_settings.h"
#include "core/io/dir_access.h"
#include "core/io/file_access.h"
#include "core/io/json.h"
#include "core/io/resource_loader.h"
#include "core/io/resource_saver.h"
#include "core/object/class_db.h"
#include "core/os/os.h"
#include "core/object/callable_mp.h"
#include "core/object/class_db.h"
#include "core/os/time.h"
#include "core/variant/variant_utility.h"
#include "core/version.h"
#include "editor/editor_interface.h"
#include "editor/editor_node.h"
#include "editor/editor_undo_redo_manager.h"
#include "editor/file_system/editor_file_system.h"
#include "editor/run/editor_run_bar.h"
#include "main/performance.h"
#include "editor/themes/editor_scale.h"
#include "scene/3d/node_3d.h"
#include "scene/gui/dialogs.h"
#include "scene/main/viewport.h"
#include "scene/resources/packed_scene.h"
#include "servers/display/display_server.h"

KieBridge *KieBridge::singleton = nullptr;

static const int RPC_ERR_PARSE = -32700;
static const int RPC_ERR_INVALID_REQUEST = -32600;
static const int RPC_ERR_METHOD_NOT_FOUND = -32601;
static const int RPC_ERR_INVALID_PARAMS = -32602;
static const int RPC_ERR_TOOL_FAILED = -32000;
static const int RPC_ERR_UNAUTHORIZED = -32001;
static const int RPC_ERR_DENIED = -32002;

static const int MAX_LINE_BYTES = 4 * 1024 * 1024;
static const int MAX_CLIENTS = 8;

static String _risk_name(KieBridge::Risk p_risk) {
	switch (p_risk) {
		case KieBridge::RISK_READ:
			return "read";
		case KieBridge::RISK_WRITE:
			return "write";
		case KieBridge::RISK_EXECUTE:
			return "execute";
		case KieBridge::RISK_DESTRUCTIVE:
			return "destructive";
	}
	return "unknown";
}

static String _decision_name(KieBridge::Decision p_decision) {
	switch (p_decision) {
		case KieBridge::DECISION_ALLOW:
			return "allow";
		case KieBridge::DECISION_ASK:
			return "ask";
		case KieBridge::DECISION_DENY:
			return "deny";
	}
	return "deny";
}

static bool _is_headless() {
	return DisplayServer::get_singleton() && DisplayServer::get_singleton()->get_name() == "headless";
}

/* Construction, tool registry, policy */

KieBridge::KieBridge() {
	singleton = this;
	set_name("KieBridge");
	_register_tools();

	error_handler.errfunc = _error_handler;
	error_handler.userdata = this;
	add_error_handler(&error_handler);
}

KieBridge::~KieBridge() {
	remove_error_handler(&error_handler);
	stop();
	if (singleton == this) {
		singleton = nullptr;
	}
}

void KieBridge::_add_tool(const String &p_name, Risk p_risk, const String &p_description, const Dictionary &p_params) {
	ToolInfo info;
	info.name = p_name;
	info.risk = p_risk;
	info.description = p_description;
	info.params = p_params;
	tools[p_name] = info;
	tool_order.push_back(p_name);
}

void KieBridge::_register_tools() {
	Dictionary none;
	_add_tool("bridge.info", RISK_READ, "Engine version, project, bridge protocol and counters.", none);
	_add_tool("bridge.tools", RISK_READ, "List bridge tools with risk level and current permission decision.", none);

	_add_tool("scene.current", RISK_READ, "Path of the scene open in the editor, and the open scene tabs.", none);
	{
		Dictionary d;
		d["path"] = "?Node path relative to the scene root. Default: root.";
		d["depth"] = "?Max depth to expand. Default 3.";
		d["limit"] = "?Max nodes returned. Default 200.";
		_add_tool("scene.tree", RISK_READ, "Node tree of the edited scene: name, type, path, script, child count.", d);
	}
	{
		Dictionary d;
		d["path"] = "res:// path of a .tscn or .scn file.";
		_add_tool("scene.open", RISK_READ, "Open a scene in the editor and make it the edited scene.", d);
	}
	_add_tool("scene.save", RISK_WRITE, "Save the edited scene to its file.", none);
	{
		Dictionary d;
		d["path"] = "res:// path for the new .tscn file. Must not exist.";
		d["root_type"] = "?Class of the root node. Default Node2D.";
		d["root_name"] = "?Name of the root node. Default: file name.";
		d["open"] = "?Open it after creating. Default true.";
		_add_tool("scene.create", RISK_WRITE, "Create and save a new scene file with one root node.", d);
	}
	{
		Dictionary d;
		d["path"] = "Node path relative to the scene root ('.' for root).";
		d["properties"] = "?List of property names. Default: all editor-visible properties.";
		_add_tool("node.get", RISK_READ, "Read a node's properties. Non-JSON values come back in Godot text syntax.", d);
	}
	{
		Dictionary d;
		d["type"] = "?Class name; subclasses match.";
		d["name"] = "?Name pattern with * and ? wildcards.";
		d["group"] = "?Group name.";
		d["limit"] = "?Max results. Default 100.";
		_add_tool("node.find", RISK_READ, "Find nodes in the edited scene by type, name pattern or group.", d);
	}
	{
		Dictionary d;
		d["path"] = "Node path relative to the scene root.";
		d["property"] = "Property name, e.g. position or modulate.";
		d["value"] = "?JSON value. Arrays map to vectors and colors.";
		d["godot"] = "?Value in Godot text syntax, e.g. Vector2(10, 20). Overrides value.";
		_add_tool("node.set", RISK_WRITE, "Set a node property through the editor's undo history.", d);
	}
	{
		Dictionary d;
		d["parent"] = "Parent node path ('.' for root).";
		d["type"] = "Class name to instantiate (Node subclass).";
		d["name"] = "?Node name.";
		d["properties"] = "?Object of property -> JSON value to set on creation.";
		_add_tool("node.create", RISK_WRITE, "Create a node in the edited scene through the undo history.", d);
	}
	{
		Dictionary d;
		d["path"] = "Node path relative to the scene root. The root cannot be deleted.";
		_add_tool("node.delete", RISK_DESTRUCTIVE, "Delete a node and its children (undoable in the editor).", d);
	}
	{
		Dictionary d;
		d["path"] = "Node path relative to the scene root.";
		d["script"] = "res:// path of an existing script.";
		_add_tool("node.attach_script", RISK_WRITE, "Attach an existing script to a node through the undo history.", d);
	}
	{
		Dictionary d;
		d["dir"] = "?res:// directory. Default res://.";
		d["extensions"] = "?List of extensions without dot, e.g. [\"tscn\",\"gd\"].";
		d["type"] = "?Resource type filter, e.g. PackedScene.";
		d["limit"] = "?Max results. Default 500.";
		_add_tool("resource.list", RISK_READ, "List project files known to the editor filesystem, with resource types.", d);
	}
	{
		Dictionary d;
		d["path"] = "res:// path.";
		_add_tool("resource.info", RISK_READ, "Resource type and direct dependencies of a project file.", d);
	}
	{
		Dictionary d;
		d["scene"] = "?res:// scene to run. Default: main scene.";
		_add_tool("project.run", RISK_EXECUTE, "Run the project (or one scene) from the editor.", d);
	}
	_add_tool("project.stop", RISK_READ, "Stop the running project.", none);
	_add_tool("project.status", RISK_READ, "Whether the project is running, which scene and which process.", none);
	{
		Dictionary d;
		d["since"] = "?Only errors with seq greater than this.";
		d["limit"] = "?Max entries. Default 50.";
		d["types"] = "?Filter, any of error, warning, script, shader.";
		_add_tool("diag.errors", RISK_READ, "Structured errors and warnings captured in the editor process.", d);
	}
	_add_tool("diag.clear", RISK_READ, "Clear the captured error buffer.", none);
	_add_tool("perf.monitors", RISK_READ, "Editor process performance monitors (frame time, memory, objects, draw calls).", none);
	{
		Dictionary d;
		d["viewport"] = "?2d or 3d. Default: the one matching the edited scene root.";
		_add_tool("editor.screenshot", RISK_READ, "Save a PNG of the editor viewport and return its path. Not available headless.", d);
	}
	_add_tool("editor.undo", RISK_WRITE, "Undo the last action in the editor's undo history.", none);
}

void KieBridge::_load_policy() {
	policy_overrides.clear();
	String env_mode = OS::get_singleton()->get_environment("KIE_BRIDGE_APPROVAL").to_lower();
	if (env_mode == "allow" || env_mode == "ask" || env_mode == "deny") {
		default_approval_mode = env_mode;
	} else {
		// Nobody can answer a dialog in a headless editor, so the safe default there is deny.
		default_approval_mode = _is_headless() ? "deny" : "ask";
	}

	String policy_file = ProjectSettings::get_singleton()->globalize_path("res://.kie/policy.json");
	if (!FileAccess::exists(policy_file)) {
		return;
	}
	String text = FileAccess::get_file_as_string(policy_file);
	JSON json;
	if (json.parse(text) != OK || json.get_data().get_type() != Variant::DICTIONARY) {
		print_line(vformat("KIE bridge: ignoring invalid policy file %s", policy_file));
		return;
	}
	Dictionary policy = json.get_data();
	if (policy.has("approval")) {
		String mode = String(policy["approval"]).to_lower();
		if ((mode == "allow" || mode == "ask" || mode == "deny") && env_mode.is_empty()) {
			default_approval_mode = mode;
		}
	}
	if (policy.has("tools") && policy["tools"].get_type() == Variant::DICTIONARY) {
		policy_overrides = policy["tools"];
	}
}

KieBridge::Decision KieBridge::_decide(const ToolInfo &p_tool) const {
	String mode;
	if (policy_overrides.has(p_tool.name)) {
		mode = String(policy_overrides[p_tool.name]).to_lower();
	} else if (p_tool.risk == RISK_READ || p_tool.risk == RISK_WRITE) {
		mode = "allow";
	} else {
		mode = default_approval_mode;
	}
	Decision d = DECISION_DENY;
	if (mode == "allow") {
		d = DECISION_ALLOW;
	} else if (mode == "ask") {
		d = DECISION_ASK;
	}
	if (d == DECISION_ASK && _is_headless()) {
		String env_mode = OS::get_singleton()->get_environment("KIE_BRIDGE_APPROVAL").to_lower();
		d = env_mode == "allow" ? DECISION_ALLOW : DECISION_DENY;
	}
	return d;
}

/* Lifecycle */

Error KieBridge::start() {
	if (server.is_valid() && server->is_listening()) {
		return OK;
	}
	_load_policy();

	uint8_t raw[24];
	if (OS::get_singleton()->get_entropy(raw, sizeof(raw)) != OK) {
		return ERR_CANT_CREATE;
	}
	token = String::hex_encode_buffer(raw, sizeof(raw));

	int requested_port = OS::get_singleton()->get_environment("KIE_BRIDGE_PORT").to_int();
	server.instantiate();
	Error err = server->listen(requested_port > 0 ? requested_port : 0, IPAddress("127.0.0.1"));
	if (err != OK) {
		server.unref();
		return err;
	}
	port = server->get_local_port();

	String dir = ProjectSettings::get_singleton()->globalize_path("res://.godot/kie");
	DirAccess::make_dir_recursive_absolute(dir);
	discovery_path = dir.path_join("bridge.json");
	audit_path = dir.path_join("audit.jsonl");
	_write_discovery();
	print_line(vformat("KIE bridge listening on 127.0.0.1:%d (%s), approval mode: %s", port, PROTOCOL, default_approval_mode));
	_audit("bridge.start", Dictionary(), "ok", "n/a", vformat("port %d", port));
	set_process(true);
	return OK;
}

void KieBridge::stop() {
	set_process(false);
	for (Client &c : clients) {
		if (c.peer.is_valid()) {
			c.peer->disconnect_from_host();
		}
	}
	clients.clear();
	if (server.is_valid()) {
		server->stop();
		server.unref();
		_audit("bridge.stop", Dictionary(), "ok", "n/a");
	}
	_remove_discovery();
}

bool KieBridge::is_listening() const {
	return server.is_valid() && server->is_listening();
}

void KieBridge::_write_discovery() {
	Dictionary d;
	d["protocol"] = PROTOCOL;
	d["host"] = "127.0.0.1";
	d["port"] = port;
	d["token"] = token;
	d["pid"] = OS::get_singleton()->get_process_id();
	d["project"] = ProjectSettings::get_singleton()->get_resource_path();
	d["engine"] = GODOT_VERSION_FULL_CONFIG;
	d["started"] = Time::get_singleton()->get_datetime_string_from_system(true);
	// The token grants editor control: make the file private to this user BEFORE the token is
	// written, so it is never readable by others, even briefly.
	{
		Ref<FileAccess> empty = FileAccess::open(discovery_path, FileAccess::WRITE);
		if (empty.is_null()) {
			return;
		}
	}
	FileAccess::set_unix_permissions(discovery_path, 0600);
	Ref<FileAccess> f = FileAccess::open(discovery_path, FileAccess::WRITE);
	if (f.is_null()) {
		return;
	}
	f->store_string(JSON::stringify(d, "  "));
	f->close();
}

void KieBridge::_remove_discovery() {
	if (!discovery_path.is_empty() && FileAccess::exists(discovery_path)) {
		DirAccess::remove_absolute(discovery_path);
	}
}

void KieBridge::_notification(int p_what) {
	switch (p_what) {
		case NOTIFICATION_PROCESS: {
			_poll();
		} break;
		case NOTIFICATION_EXIT_TREE: {
			stop();
		} break;
	}
}

/* Networking */

void KieBridge::_poll() {
	if (server.is_null()) {
		return;
	}
	while (server->is_connection_available()) {
		Ref<StreamPeerTCP> peer = server->take_connection();
		if (peer.is_null()) {
			break;
		}
		if (clients.size() >= MAX_CLIENTS) {
			peer->disconnect_from_host();
			continue;
		}
		Client c;
		c.id = next_client_id++;
		c.peer = peer;
		c.connected_msec = OS::get_singleton()->get_ticks_msec();
		clients.push_back(c);
	}

	for (List<Client>::Element *E = clients.front(); E;) {
		List<Client>::Element *N = E->next();
		Client &c = E->get();
		c.peer->poll();
		StreamPeerTCP::Status st = c.peer->get_status();
		if (st == StreamPeerTCP::STATUS_ERROR || st == StreamPeerTCP::STATUS_NONE) {
			clients.erase(E);
		} else {
			_process_client(c);
			// Unauthenticated clients get 5 seconds to send the auth request.
			if (!c.authenticated && OS::get_singleton()->get_ticks_msec() - c.connected_msec > 5000) {
				c.peer->disconnect_from_host();
				clients.erase(E);
			}
		}
		E = N;
	}
}

void KieBridge::_process_client(Client &p_client) {
	int available = p_client.peer->get_available_bytes();
	while (available > 0) {
		uint8_t chunk[4096];
		int to_read = MIN(available, (int)sizeof(chunk));
		int received = 0;
		if (p_client.peer->get_partial_data(chunk, to_read, received) != OK || received <= 0) {
			break;
		}
		int old = p_client.buffer.size();
		p_client.buffer.resize(old + received);
		memcpy(p_client.buffer.ptrw() + old, chunk, received);
		available -= received;
	}
	if (p_client.buffer.size() > MAX_LINE_BYTES) {
		_send_error(p_client.id, Variant(), RPC_ERR_INVALID_REQUEST, "Request too large.");
		p_client.buffer.clear();
		return;
	}
	// Handle every complete line.
	while (true) {
		const uint8_t *r = p_client.buffer.ptr();
		int n = p_client.buffer.size();
		int nl = -1;
		for (int i = 0; i < n; i++) {
			if (r[i] == '\n') {
				nl = i;
				break;
			}
		}
		if (nl < 0) {
			break;
		}
		String line = String::utf8((const char *)r, nl).strip_edges();
		PackedByteArray rest;
		rest.resize(n - nl - 1);
		if (rest.size()) {
			memcpy(rest.ptrw(), r + nl + 1, rest.size());
		}
		p_client.buffer = rest;
		if (!line.is_empty()) {
			_handle_line(p_client, line);
		}
	}
}

void KieBridge::_send(int p_client_id, const Dictionary &p_message) {
	for (Client &c : clients) {
		if (c.id == p_client_id) {
			CharString utf8 = (JSON::stringify(p_message, "", false) + "\n").utf8();
			c.peer->put_data((const uint8_t *)utf8.get_data(), utf8.length());
			return;
		}
	}
}

void KieBridge::_send_result(int p_client_id, const Variant &p_id, const Variant &p_result) {
	Dictionary msg;
	msg["jsonrpc"] = "2.0";
	msg["id"] = p_id;
	msg["result"] = p_result;
	_send(p_client_id, msg);
}

void KieBridge::_send_error(int p_client_id, const Variant &p_id, int p_code, const String &p_message, const Variant &p_data) {
	Dictionary err;
	err["code"] = p_code;
	err["message"] = p_message;
	if (p_data.get_type() != Variant::NIL) {
		err["data"] = p_data;
	}
	Dictionary msg;
	msg["jsonrpc"] = "2.0";
	msg["id"] = p_id;
	msg["error"] = err;
	_send(p_client_id, msg);
}

void KieBridge::_handle_line(Client &p_client, const String &p_line) {
	JSON json;
	if (json.parse(p_line) != OK || json.get_data().get_type() != Variant::DICTIONARY) {
		_send_error(p_client.id, Variant(), RPC_ERR_PARSE, "Invalid JSON.");
		return;
	}
	Dictionary req = json.get_data();
	Variant id = req.get("id", Variant());
	if (!req.has("method") || req["method"].get_type() != Variant::STRING) {
		_send_error(p_client.id, id, RPC_ERR_INVALID_REQUEST, "Missing method.");
		return;
	}
	String method = req["method"];
	Dictionary params;
	if (req.has("params")) {
		if (req["params"].get_type() != Variant::DICTIONARY) {
			_send_error(p_client.id, id, RPC_ERR_INVALID_PARAMS, "params must be an object.");
			return;
		}
		params = req["params"];
	}

	if (method == "auth") {
		String given = params.get("token", "");
		// Constant-time comparison.
		bool ok = given.length() == token.length();
		int diff = 0;
		for (int i = 0; i < token.length(); i++) {
			diff |= (i < given.length() ? given[i] : 0) ^ token[i];
		}
		ok = ok && diff == 0;
		if (!ok) {
			_audit("auth", Dictionary(), "rejected", "n/a");
			_send_error(p_client.id, id, RPC_ERR_UNAUTHORIZED, "Invalid token.");
			return;
		}
		p_client.authenticated = true;
		Dictionary res;
		res["protocol"] = PROTOCOL;
		res["engine"] = GODOT_VERSION_FULL_CONFIG;
		_send_result(p_client.id, id, res);
		return;
	}
	if (!p_client.authenticated) {
		_send_error(p_client.id, id, RPC_ERR_UNAUTHORIZED, "Send auth first.");
		return;
	}
	if (!tools.has(method)) {
		_send_error(p_client.id, id, RPC_ERR_METHOD_NOT_FOUND, "Unknown method: " + method);
		return;
	}
	const ToolInfo &tool = tools[method];
	Decision d = _decide(tool);
	if (d == DECISION_DENY) {
		requests_denied++;
		_audit(method, params, "denied", "policy");
		_send_error(p_client.id, id, RPC_ERR_DENIED, vformat("%s is a %s tool and the current policy denies it. Ask the user to approve it in the editor or change .kie/policy.json.", method, _risk_name(tool.risk)));
		return;
	}
	if (d == DECISION_ASK) {
		Pending p;
		p.client_id = p_client.id;
		p.rpc_id = id;
		p.method = method;
		p.params = params;
		approvals.push_back(p);
		_show_next_approval();
		return;
	}
	_execute(p_client.id, id, method, params, "policy");
}

/* Approvals */

void KieBridge::_show_next_approval() {
	if (approval_open || approvals.is_empty()) {
		return;
	}
	EditorNode *en = EditorNode::get_singleton();
	if (!en) {
		_resolve_approval(false);
		return;
	}
	if (!approval_dialog) {
		approval_dialog = memnew(ConfirmationDialog);
		approval_dialog->set_title("KIE: agent requests approval");
		approval_dialog->set_ok_button_text("Approve");
		approval_dialog->set_cancel_button_text("Deny");
		approval_dialog->connect("confirmed", callable_mp(this, &KieBridge::_on_approval_confirmed));
		approval_dialog->connect("canceled", callable_mp(this, &KieBridge::_on_approval_canceled));
		en->get_gui_base()->add_child(approval_dialog);
	}
	const Pending &p = approvals.front()->get();
	const ToolInfo &tool = tools[p.method];
	approval_dialog->set_text(vformat("An agent wants to run %s (%s).\n\n%s\n\nArguments:\n%s", p.method, _risk_name(tool.risk), tool.description, JSON::stringify(p.params, "  ").left(1200)));
	approval_open = true;
	approval_dialog->popup_centered(Size2i(520, 260) * EDSCALE);
}

void KieBridge::_on_approval_confirmed() {
	_resolve_approval(true);
}

void KieBridge::_on_approval_canceled() {
	_resolve_approval(false);
}

void KieBridge::_resolve_approval(bool p_approved) {
	approval_open = false;
	if (approvals.is_empty()) {
		return;
	}
	Pending p = approvals.front()->get();
	approvals.pop_front();
	if (p_approved) {
		_execute(p.client_id, p.rpc_id, p.method, p.params, "user");
	} else {
		requests_denied++;
		_audit(p.method, p.params, "denied", "user");
		_send_error(p.client_id, p.rpc_id, RPC_ERR_DENIED, "The user denied " + p.method + ".");
	}
	callable_mp(this, &KieBridge::_show_next_approval).call_deferred();
}

/* Dispatch and audit */

void KieBridge::_execute(int p_client_id, const Variant &p_id, const String &p_method, const Dictionary &p_params, const String &p_approval) {
	String error;
	Variant result;
	const String &m = p_method;
	if (m == "bridge.info") {
		result = _t_info(p_params, error);
	} else if (m == "bridge.tools") {
		result = _t_tools(p_params, error);
	} else if (m == "scene.current") {
		result = _t_scene_current(p_params, error);
	} else if (m == "scene.tree") {
		result = _t_scene_tree(p_params, error);
	} else if (m == "scene.open") {
		result = _t_scene_open(p_params, error);
	} else if (m == "scene.save") {
		result = _t_scene_save(p_params, error);
	} else if (m == "scene.create") {
		result = _t_scene_create(p_params, error);
	} else if (m == "node.get") {
		result = _t_node_get(p_params, error);
	} else if (m == "node.find") {
		result = _t_node_find(p_params, error);
	} else if (m == "node.set") {
		result = _t_node_set(p_params, error);
	} else if (m == "node.create") {
		result = _t_node_create(p_params, error);
	} else if (m == "node.delete") {
		result = _t_node_delete(p_params, error);
	} else if (m == "node.attach_script") {
		result = _t_node_attach_script(p_params, error);
	} else if (m == "resource.list") {
		result = _t_resource_list(p_params, error);
	} else if (m == "resource.info") {
		result = _t_resource_info(p_params, error);
	} else if (m == "project.run") {
		result = _t_project_run(p_params, error);
	} else if (m == "project.stop") {
		result = _t_project_stop(p_params, error);
	} else if (m == "project.status") {
		result = _t_project_status(p_params, error);
	} else if (m == "diag.errors") {
		result = _t_diag_errors(p_params, error);
	} else if (m == "diag.clear") {
		result = _t_diag_clear(p_params, error);
	} else if (m == "perf.monitors") {
		result = _t_perf_monitors(p_params, error);
	} else if (m == "editor.screenshot") {
		result = _t_editor_screenshot(p_params, error);
	} else if (m == "editor.undo") {
		result = _t_editor_undo(p_params, error);
	} else {
		error = "Not implemented: " + m;
	}
	requests_served++;
	if (!error.is_empty()) {
		_audit(m, p_params, "error", p_approval, error);
		_send_error(p_client_id, p_id, RPC_ERR_TOOL_FAILED, error);
		return;
	}
	// Reads are frequent and harmless; only state-changing calls are audited.
	if (tools[m].risk != RISK_READ || m == "project.stop") {
		_audit(m, p_params, "ok", p_approval);
	}
	_send_result(p_client_id, p_id, result);
}

void KieBridge::_audit(const String &p_method, const Dictionary &p_params, const String &p_outcome, const String &p_approval, const String &p_detail) {
	if (audit_path.is_empty()) {
		return;
	}
	Dictionary e;
	e["time"] = Time::get_singleton()->get_datetime_string_from_system(true);
	e["method"] = p_method;
	e["outcome"] = p_outcome;
	e["approval"] = p_approval;
	if (tools.has(p_method)) {
		e["risk"] = _risk_name(tools[p_method].risk);
	}
	if (!p_params.is_empty()) {
		e["params"] = p_params;
	}
	if (!p_detail.is_empty()) {
		e["detail"] = p_detail;
	}
	Ref<FileAccess> f = FileAccess::open(audit_path, FileAccess::READ_WRITE);
	if (f.is_null()) {
		f = FileAccess::open(audit_path, FileAccess::WRITE);
	}
	if (f.is_null()) {
		return;
	}
	f->seek_end();
	f->store_string(JSON::stringify(e, "", false) + "\n");
}

/* Error capture */

void KieBridge::_error_handler(void *p_self, const char *p_func, const char *p_file, int p_line, const char *p_error, const char *p_message, bool p_editor_notify, ErrorHandlerType p_type) {
	KieBridge *self = (KieBridge *)p_self;
	CapturedError e;
	switch (p_type) {
		case ERR_HANDLER_ERROR:
			e.type = "error";
			break;
		case ERR_HANDLER_WARNING:
			e.type = "warning";
			break;
		case ERR_HANDLER_SCRIPT:
			e.type = "script";
			break;
		case ERR_HANDLER_SHADER:
			e.type = "shader";
			break;
	}
	e.function = String::utf8(p_func);
	e.file = String::utf8(p_file);
	e.line = p_line;
	e.error = String::utf8(p_error);
	e.message = String::utf8(p_message);
	MutexLock lock(self->errors_mutex);
	e.seq = ++self->error_seq;
	if (self->errors.size() >= MAX_ERRORS) {
		self->errors.remove_at(0);
	}
	self->errors.push_back(e);
}

/* Helpers */

Node *KieBridge::_scene_root(String &r_error) const {
	Node *root = EditorInterface::get_singleton() ? EditorInterface::get_singleton()->get_edited_scene_root() : nullptr;
	if (!root) {
		r_error = "No scene is open in the editor. Use scene.open or scene.create first.";
	}
	return root;
}

Node *KieBridge::_resolve_node(const String &p_path, String &r_error) const {
	Node *root = _scene_root(r_error);
	if (!root) {
		return nullptr;
	}
	String path = p_path.strip_edges();
	if (path.is_empty() || path == "." || path == String(root->get_name())) {
		return root;
	}
	if (path.begins_with(String(root->get_name()) + "/")) {
		path = path.substr(String(root->get_name()).length() + 1);
	}
	Node *n = root->get_node_or_null(NodePath(path));
	if (!n) {
		r_error = "Node not found: " + p_path;
	}
	return n;
}

Variant KieBridge::_to_json(const Variant &p_value) {
	switch (p_value.get_type()) {
		case Variant::NIL:
		case Variant::BOOL:
		case Variant::INT:
		case Variant::FLOAT:
		case Variant::STRING:
			return p_value;
		case Variant::STRING_NAME:
		case Variant::NODE_PATH:
			return String(p_value);
		case Variant::OBJECT: {
			Object *o = p_value;
			if (!o) {
				return Variant();
			}
			Resource *r = Object::cast_to<Resource>(o);
			if (r && !r->get_path().is_empty() && !r->get_path().contains("::")) {
				return vformat("%s(\"%s\")", r->get_class(), r->get_path());
			}
			return vformat("<%s>", o->get_class());
		}
		default:
			return VariantUtilityFunctions::var_to_str(p_value);
	}
}

Variant KieBridge::_from_json(const Variant &p_json, Variant::Type p_type, String &r_error) {
	if (p_json.get_type() == Variant::ARRAY) {
		Array a = p_json;
		auto f = [&](int i) -> real_t { return i < a.size() ? (real_t)(double)a[i] : 0.0; };
		switch (p_type) {
			case Variant::VECTOR2:
				return Vector2(f(0), f(1));
			case Variant::VECTOR2I:
				return Vector2i(f(0), f(1));
			case Variant::VECTOR3:
				return Vector3(f(0), f(1), f(2));
			case Variant::VECTOR3I:
				return Vector3i(f(0), f(1), f(2));
			case Variant::VECTOR4:
				return Vector4(f(0), f(1), f(2), f(3));
			case Variant::COLOR:
				return Color(f(0), f(1), f(2), a.size() > 3 ? f(3) : 1.0);
			case Variant::RECT2:
				return Rect2(f(0), f(1), f(2), f(3));
			case Variant::ARRAY:
				return a;
			default:
				break;
		}
	}
	if (p_type == Variant::OBJECT && p_json.get_type() == Variant::STRING) {
		String s = p_json;
		if (s.begins_with("res://")) {
			Ref<Resource> res = ResourceLoader::load(s);
			if (res.is_null()) {
				r_error = "Could not load resource " + s;
				return Variant();
			}
			return res;
		}
	}
	if (p_type == Variant::NIL || p_json.get_type() == p_type) {
		return p_json;
	}
	if (p_type == Variant::INT && p_json.get_type() == Variant::FLOAT) {
		return (int64_t)(double)p_json;
	}
	if (p_type == Variant::COLOR && p_json.get_type() == Variant::STRING) {
		return Color::from_string(p_json, Color());
	}
	if (Variant::can_convert(p_json.get_type(), p_type)) {
		return VariantUtilityFunctions::type_convert(p_json, p_type);
	}
	r_error = vformat("Cannot convert %s to %s. Pass the value in Godot syntax with the \"godot\" parameter.", Variant::get_type_name(p_json.get_type()), Variant::get_type_name(p_type));
	return Variant();
}

Dictionary KieBridge::_describe_node(Node *p_node, Node *p_root, int p_depth, int p_max_depth, int &r_budget) const {
	Dictionary d;
	r_budget--;
	d["name"] = p_node->get_name();
	d["type"] = p_node->get_class();
	d["path"] = p_node == p_root ? String(".") : String(p_root->get_path_to(p_node));
	Ref<Script> s = p_node->get_script();
	if (s.is_valid()) {
		d["script"] = s->get_path();
	}
	if (!p_node->get_scene_file_path().is_empty() && p_node != p_root) {
		d["instance"] = p_node->get_scene_file_path();
	}
	int owned = 0;
	for (int i = 0; i < p_node->get_child_count(); i++) {
		Node *c = p_node->get_child(i);
		if (c->get_owner() == p_root || p_node == p_root || c->get_owner() == p_node->get_owner()) {
			owned++;
		}
	}
	d["child_count"] = owned;
	// Children of instanced sub-scenes are not expanded: their structure belongs to the sub-scene.
	bool expand = p_depth < p_max_depth && (p_node == p_root || p_node->get_scene_file_path().is_empty());
	if (expand && owned > 0) {
		Array children;
		for (int i = 0; i < p_node->get_child_count() && r_budget > 0; i++) {
			Node *c = p_node->get_child(i);
			if (c->get_owner() != p_root) {
				continue; // Internal or editor-only children.
			}
			children.push_back(_describe_node(c, p_root, p_depth + 1, p_max_depth, r_budget));
		}
		d["children"] = children;
		if (r_budget <= 0) {
			d["truncated"] = true;
		}
	}
	return d;
}

/* Tools */

Variant KieBridge::_t_info(const Dictionary &p, String &r_error) {
	Dictionary d;
	d["protocol"] = PROTOCOL;
	d["engine"] = GODOT_VERSION_FULL_CONFIG;
	d["project_name"] = GLOBAL_GET("application/config/name");
	d["project_path"] = ProjectSettings::get_singleton()->get_resource_path();
	d["main_scene"] = GLOBAL_GET("application/run/main_scene");
	d["headless"] = _is_headless();
	d["approval_mode"] = default_approval_mode;
	d["requests_served"] = (int64_t)requests_served;
	d["requests_denied"] = (int64_t)requests_denied;
	d["clients"] = clients.size();
	d["audit_log"] = audit_path;
	return d;
}

Variant KieBridge::_t_tools(const Dictionary &p, String &r_error) {
	Array out;
	for (const String &name : tool_order) {
		const ToolInfo &t = tools[name];
		Dictionary d;
		d["name"] = t.name;
		d["risk"] = _risk_name(t.risk);
		d["decision"] = _decision_name(_decide(t));
		d["description"] = t.description;
		d["params"] = t.params;
		out.push_back(d);
	}
	return out;
}

Variant KieBridge::_t_scene_current(const Dictionary &p, String &r_error) {
	Dictionary d;
	Node *root = EditorInterface::get_singleton()->get_edited_scene_root();
	d["path"] = root ? root->get_scene_file_path() : String();
	d["root_type"] = root ? root->get_class() : String();
	d["open_scenes"] = EditorInterface::get_singleton()->get_open_scenes();
	d["unsaved"] = root ? EditorUndoRedoManager::get_singleton()->is_history_unsaved(EditorUndoRedoManager::get_singleton()->get_history_id_for_object(root)) : false;
	return d;
}

Variant KieBridge::_t_scene_tree(const Dictionary &p, String &r_error) {
	Node *root = _scene_root(r_error);
	if (!root) {
		return Variant();
	}
	Node *start = _resolve_node(p.get("path", "."), r_error);
	if (!start) {
		return Variant();
	}
	int depth = CLAMP((int)p.get("depth", 3), 0, 64);
	int budget = CLAMP((int)p.get("limit", 200), 1, 5000);
	Dictionary d;
	d["scene"] = root->get_scene_file_path();
	d["tree"] = _describe_node(start, root, 0, depth, budget);
	return d;
}

Variant KieBridge::_t_scene_open(const Dictionary &p, String &r_error) {
	String path = p.get("path", "");
	if (!path.begins_with("res://") || !FileAccess::exists(path)) {
		r_error = "Scene not found: " + path;
		return Variant();
	}
	EditorInterface::get_singleton()->open_scene_from_path(path);
	Node *root = EditorInterface::get_singleton()->get_edited_scene_root();
	if (!root || root->get_scene_file_path() != path) {
		r_error = "The editor could not open " + path;
		return Variant();
	}
	Dictionary d;
	d["path"] = path;
	d["root_type"] = root->get_class();
	return d;
}

Variant KieBridge::_t_scene_save(const Dictionary &p, String &r_error) {
	Node *root = _scene_root(r_error);
	if (!root) {
		return Variant();
	}
	if (root->get_scene_file_path().is_empty()) {
		r_error = "The edited scene has no file yet.";
		return Variant();
	}
	Error err = EditorInterface::get_singleton()->save_scene();
	if (err != OK) {
		r_error = vformat("Saving failed (error %d).", err);
		return Variant();
	}
	Dictionary d;
	d["path"] = root->get_scene_file_path();
	return d;
}

Variant KieBridge::_t_scene_create(const Dictionary &p, String &r_error) {
	String path = p.get("path", "");
	if (!path.begins_with("res://") || (!path.ends_with(".tscn") && !path.ends_with(".scn"))) {
		r_error = "path must be a res:// .tscn or .scn file.";
		return Variant();
	}
	if (FileAccess::exists(path)) {
		r_error = "File already exists: " + path;
		return Variant();
	}
	String type = p.get("root_type", "Node2D");
	if (!ClassDB::class_exists(type) || !ClassDB::is_parent_class(type, "Node") || !ClassDB::can_instantiate(type)) {
		r_error = "Not an instantiable Node class: " + type;
		return Variant();
	}
	Node *root = Object::cast_to<Node>(ClassDB::instantiate(type));
	root->set_name(p.get("root_name", path.get_file().get_basename().to_pascal_case()));
	Ref<PackedScene> ps;
	ps.instantiate();
	Error err = ps->pack(root);
	memdelete(root);
	if (err != OK) {
		r_error = "Packing the scene failed.";
		return Variant();
	}
	DirAccess::make_dir_recursive_absolute(ProjectSettings::get_singleton()->globalize_path(path.get_base_dir()));
	err = ResourceSaver::save(ps, path);
	if (err != OK) {
		r_error = vformat("Saving %s failed (error %d).", path, err);
		return Variant();
	}
	EditorFileSystem::get_singleton()->update_file(path);
	if ((bool)p.get("open", true)) {
		EditorInterface::get_singleton()->open_scene_from_path(path);
	}
	Dictionary d;
	d["path"] = path;
	d["root_type"] = type;
	return d;
}

Variant KieBridge::_t_node_get(const Dictionary &p, String &r_error) {
	Node *n = _resolve_node(p.get("path", "."), r_error);
	if (!n) {
		return Variant();
	}
	Dictionary props;
	if (p.has("properties") && p["properties"].get_type() == Variant::ARRAY) {
		Array names = p["properties"];
		for (int i = 0; i < names.size(); i++) {
			bool valid = false;
			Variant v = n->get(names[i], &valid);
			props[names[i]] = valid ? _to_json(v) : Variant("<no such property>");
		}
	} else {
		List<PropertyInfo> plist;
		n->get_property_list(&plist);
		for (const PropertyInfo &pi : plist) {
			if (!(pi.usage & PROPERTY_USAGE_EDITOR) || pi.type == Variant::NIL || pi.name.begins_with("metadata/")) {
				continue;
			}
			props[pi.name] = _to_json(n->get(pi.name));
		}
	}
	Dictionary d;
	d["path"] = p.get("path", ".");
	d["type"] = n->get_class();
	d["properties"] = props;
	return d;
}

Variant KieBridge::_t_node_find(const Dictionary &p, String &r_error) {
	Node *root = _scene_root(r_error);
	if (!root) {
		return Variant();
	}
	String type = p.get("type", "");
	String name = p.get("name", "");
	String group = p.get("group", "");
	int limit = CLAMP((int)p.get("limit", 100), 1, 5000);
	Array out;
	List<Node *> stack;
	stack.push_back(root);
	while (!stack.is_empty() && out.size() < limit) {
		Node *n = stack.front()->get();
		stack.pop_front();
		bool match = true;
		if (!type.is_empty() && !ClassDB::is_parent_class(n->get_class(), type)) {
			match = false;
		}
		if (match && !name.is_empty() && !String(n->get_name()).matchn(name)) {
			match = false;
		}
		if (match && !group.is_empty() && !n->is_in_group(group)) {
			match = false;
		}
		if (match) {
			Dictionary d;
			d["path"] = n == root ? String(".") : String(root->get_path_to(n));
			d["type"] = n->get_class();
			out.push_back(d);
		}
		for (int i = 0; i < n->get_child_count(); i++) {
			Node *c = n->get_child(i);
			if (c->get_owner() == root) {
				stack.push_back(c);
			}
		}
	}
	return out;
}

Variant KieBridge::_t_node_set(const Dictionary &p, String &r_error) {
	Node *n = _resolve_node(p.get("path", ""), r_error);
	if (!n) {
		return Variant();
	}
	StringName prop = String(p.get("property", ""));
	bool valid = false;
	Variant old = n->get(prop, &valid);
	if (!valid) {
		r_error = vformat("%s has no property %s.", n->get_class(), prop);
		return Variant();
	}
	Variant value;
	if (p.has("godot")) {
		value = VariantUtilityFunctions::str_to_var(p["godot"]);
		if (value.get_type() == Variant::NIL && String(p["godot"]) != "null") {
			r_error = "Could not parse the godot value.";
			return Variant();
		}
	} else if (p.has("value")) {
		value = _from_json(p["value"], old.get_type(), r_error);
		if (!r_error.is_empty()) {
			return Variant();
		}
	} else {
		r_error = "Pass value or godot.";
		return Variant();
	}
	EditorUndoRedoManager *ur = EditorUndoRedoManager::get_singleton();
	ur->create_action(vformat("KIE agent: set %s.%s", n->get_name(), prop), UndoRedo::MERGE_DISABLE, n);
	ur->add_do_property(n, prop, value);
	ur->add_undo_property(n, prop, old);
	ur->commit_action();
	Dictionary d;
	d["path"] = p.get("path", "");
	d["property"] = prop;
	d["old"] = _to_json(old);
	d["new"] = _to_json(n->get(prop));
	return d;
}

Variant KieBridge::_t_node_create(const Dictionary &p, String &r_error) {
	Node *root = _scene_root(r_error);
	if (!root) {
		return Variant();
	}
	Node *parent = _resolve_node(p.get("parent", "."), r_error);
	if (!parent) {
		return Variant();
	}
	String type = p.get("type", "");
	if (!ClassDB::class_exists(type) || !ClassDB::is_parent_class(type, "Node") || !ClassDB::can_instantiate(type)) {
		r_error = "Not an instantiable Node class: " + type;
		return Variant();
	}
	Node *n = Object::cast_to<Node>(ClassDB::instantiate(type));
	String name = p.get("name", type);
	n->set_name(name);
	if (p.has("properties") && p["properties"].get_type() == Variant::DICTIONARY) {
		Dictionary props = p["properties"];
		for (const Variant *k = props.next(nullptr); k; k = props.next(k)) {
			bool valid = false;
			Variant cur = n->get(*k, &valid);
			if (!valid) {
				memdelete(n);
				r_error = vformat("%s has no property %s.", type, *k);
				return Variant();
			}
			Variant v = _from_json(props[*k], cur.get_type(), r_error);
			if (!r_error.is_empty()) {
				memdelete(n);
				return Variant();
			}
			n->set(*k, v);
		}
	}
	EditorUndoRedoManager *ur = EditorUndoRedoManager::get_singleton();
	ur->create_action(vformat("KIE agent: create %s", name), UndoRedo::MERGE_DISABLE, root);
	ur->add_do_method(parent, "add_child", n, true);
	ur->add_do_method(n, "set_owner", root);
	ur->add_do_reference(n);
	ur->add_undo_method(parent, "remove_child", n);
	ur->commit_action();
	Dictionary d;
	d["path"] = String(root->get_path_to(n));
	d["type"] = type;
	d["name"] = n->get_name();
	return d;
}

Variant KieBridge::_t_node_delete(const Dictionary &p, String &r_error) {
	Node *root = _scene_root(r_error);
	if (!root) {
		return Variant();
	}
	Node *n = _resolve_node(p.get("path", ""), r_error);
	if (!n) {
		return Variant();
	}
	if (n == root) {
		r_error = "The scene root cannot be deleted.";
		return Variant();
	}
	Node *parent = n->get_parent();
	int idx = n->get_index();
	String path = String(root->get_path_to(n));
	EditorUndoRedoManager *ur = EditorUndoRedoManager::get_singleton();
	ur->create_action(vformat("KIE agent: delete %s", n->get_name()), UndoRedo::MERGE_DISABLE, root);
	ur->add_do_method(parent, "remove_child", n);
	ur->add_undo_method(parent, "add_child", n, true);
	ur->add_undo_method(parent, "move_child", n, idx);
	ur->add_undo_reference(n);
	ur->commit_action();
	Dictionary d;
	d["deleted"] = path;
	return d;
}

Variant KieBridge::_t_node_attach_script(const Dictionary &p, String &r_error) {
	Node *n = _resolve_node(p.get("path", ""), r_error);
	if (!n) {
		return Variant();
	}
	String script_path = p.get("script", "");
	Ref<Script> s = ResourceLoader::load(script_path);
	if (s.is_null()) {
		r_error = "Could not load script " + script_path;
		return Variant();
	}
	if (!s->get_instance_base_type().is_empty() && !ClassDB::is_parent_class(n->get_class(), s->get_instance_base_type())) {
		r_error = vformat("Script extends %s but the node is %s.", s->get_instance_base_type(), n->get_class());
		return Variant();
	}
	EditorUndoRedoManager *ur = EditorUndoRedoManager::get_singleton();
	ur->create_action(vformat("KIE agent: attach %s", script_path.get_file()), UndoRedo::MERGE_DISABLE, n);
	ur->add_do_method(n, "set_script", s);
	ur->add_undo_method(n, "set_script", n->get_script());
	ur->commit_action();
	Dictionary d;
	d["path"] = p.get("path", "");
	d["script"] = script_path;
	return d;
}

Variant KieBridge::_t_resource_list(const Dictionary &p, String &r_error) {
	EditorFileSystem *efs = EditorFileSystem::get_singleton();
	EditorFileSystemDirectory *dir = efs->get_filesystem_path(p.get("dir", "res://"));
	if (!dir) {
		r_error = "Directory not found in the editor filesystem: " + String(p.get("dir", "res://"));
		return Variant();
	}
	PackedStringArray exts;
	if (p.has("extensions") && p["extensions"].get_type() == Variant::ARRAY) {
		Array a = p["extensions"];
		for (int i = 0; i < a.size(); i++) {
			exts.push_back(String(a[i]).to_lower().trim_prefix("."));
		}
	}
	String type = p.get("type", "");
	int limit = CLAMP((int)p.get("limit", 500), 1, 20000);
	Array out;
	List<EditorFileSystemDirectory *> stack;
	stack.push_back(dir);
	bool truncated = false;
	while (!stack.is_empty()) {
		EditorFileSystemDirectory *d = stack.front()->get();
		stack.pop_front();
		for (int i = 0; i < d->get_file_count(); i++) {
			String fp = d->get_file_path(i);
			if (!exts.is_empty() && !exts.has(fp.get_extension().to_lower())) {
				continue;
			}
			String ft = d->get_file_type(i);
			if (!type.is_empty() && !ClassDB::is_parent_class(ft, type)) {
				continue;
			}
			if (out.size() >= limit) {
				truncated = true;
				break;
			}
			Dictionary e;
			e["path"] = fp;
			e["type"] = ft;
			out.push_back(e);
		}
		for (int i = 0; i < d->get_subdir_count(); i++) {
			stack.push_back(d->get_subdir(i));
		}
	}
	Dictionary res;
	res["files"] = out;
	res["truncated"] = truncated;
	return res;
}

Variant KieBridge::_t_resource_info(const Dictionary &p, String &r_error) {
	String path = p.get("path", "");
	if (!path.begins_with("res://") || !FileAccess::exists(path)) {
		r_error = "File not found: " + path;
		return Variant();
	}
	List<String> deps;
	ResourceLoader::get_dependencies(path, &deps, true);
	Array deps_out;
	for (const String &dep : deps) {
		// With types requested, Godot 4 returns "<uid>::<Type>::<path>" (uid may be empty);
		// older formats return "<path>::<Type>". Verified against 4.8 by tests/editor.integration.
		PackedStringArray parts = dep.split("::");
		Dictionary e;
		if (parts.size() >= 3) {
			if (!parts[0].is_empty()) {
				e["uid"] = parts[0];
			}
			e["type"] = parts[1];
			e["path"] = parts[2];
		} else if (parts.size() == 2) {
			e["path"] = parts[0];
			e["type"] = parts[1];
		} else {
			e["path"] = dep;
		}
		deps_out.push_back(e);
	}
	Dictionary d;
	d["path"] = path;
	d["type"] = EditorFileSystem::get_singleton()->get_file_type(path);
	d["size_bytes"] = (int64_t)FileAccess::get_size(path);
	d["dependencies"] = deps_out;
	return d;
}

Variant KieBridge::_t_project_run(const Dictionary &p, String &r_error) {
	String scene = p.get("scene", "");
	if (!scene.is_empty()) {
		if (!FileAccess::exists(scene)) {
			r_error = "Scene not found: " + scene;
			return Variant();
		}
		EditorInterface::get_singleton()->play_custom_scene(scene);
	} else {
		if (String(GLOBAL_GET("application/run/main_scene")).is_empty()) {
			r_error = "The project has no main scene. Pass scene.";
			return Variant();
		}
		EditorInterface::get_singleton()->play_main_scene();
	}
	return _t_project_status(p, r_error);
}

Variant KieBridge::_t_project_stop(const Dictionary &p, String &r_error) {
	EditorInterface::get_singleton()->stop_playing_scene();
	Dictionary d;
	d["running"] = false;
	return d;
}

Variant KieBridge::_t_project_status(const Dictionary &p, String &r_error) {
	Dictionary d;
	d["running"] = EditorInterface::get_singleton()->is_playing_scene();
	d["scene"] = EditorInterface::get_singleton()->get_playing_scene();
	if (EditorRunBar::get_singleton()) {
		d["pid"] = (int64_t)EditorRunBar::get_singleton()->get_current_process();
	}
	return d;
}

Variant KieBridge::_t_diag_errors(const Dictionary &p, String &r_error) {
	uint64_t since = (uint64_t)(int64_t)p.get("since", 0);
	int limit = CLAMP((int)p.get("limit", 50), 1, MAX_ERRORS);
	PackedStringArray types;
	if (p.has("types") && p["types"].get_type() == Variant::ARRAY) {
		Array a = p["types"];
		for (int i = 0; i < a.size(); i++) {
			types.push_back(a[i]);
		}
	}
	Array out;
	uint64_t last = 0;
	MutexLock lock(errors_mutex);
	for (int i = errors.size() - 1; i >= 0 && out.size() < limit; i--) {
		const CapturedError &e = errors[i];
		if (e.seq <= since) {
			break;
		}
		if (!types.is_empty() && !types.has(e.type)) {
			continue;
		}
		Dictionary d;
		d["seq"] = (int64_t)e.seq;
		d["type"] = e.type;
		d["error"] = e.error;
		if (!e.message.is_empty()) {
			d["message"] = e.message;
		}
		d["where"] = vformat("%s:%d %s", e.file, e.line, e.function);
		out.push_front(d);
	}
	last = error_seq;
	Dictionary res;
	res["errors"] = out;
	res["last_seq"] = (int64_t)last;
	return res;
}

Variant KieBridge::_t_diag_clear(const Dictionary &p, String &r_error) {
	MutexLock lock(errors_mutex);
	errors.clear();
	Dictionary d;
	d["cleared"] = true;
	d["last_seq"] = (int64_t)error_seq;
	return d;
}

Variant KieBridge::_t_perf_monitors(const Dictionary &p, String &r_error) {
	Performance *perf = Performance::get_singleton();
	Dictionary d;
	for (int i = 0; i < Performance::MONITOR_MAX; i++) {
		d[perf->get_monitor_name(Performance::Monitor(i))] = perf->get_monitor(Performance::Monitor(i));
	}
	Dictionary res;
	res["process"] = "editor";
	res["monitors"] = d;
	return res;
}

Variant KieBridge::_t_editor_screenshot(const Dictionary &p, String &r_error) {
	if (_is_headless()) {
		r_error = "Screenshots need a rendering editor; this editor runs headless.";
		return Variant();
	}
	String which = p.get("viewport", "");
	if (which.is_empty()) {
		Node *root = EditorInterface::get_singleton()->get_edited_scene_root();
		which = (root && Object::cast_to<Node3D>(root)) ? "3d" : "2d";
	}
	SubViewport *vp = which == "3d" ? EditorInterface::get_singleton()->get_editor_viewport_3d(0) : EditorInterface::get_singleton()->get_editor_viewport_2d();
	if (!vp || vp->get_texture().is_null()) {
		r_error = "Editor viewport unavailable.";
		return Variant();
	}
	Ref<Image> img = vp->get_texture()->get_image();
	if (img.is_null() || img->is_empty()) {
		r_error = "The viewport returned no image.";
		return Variant();
	}
	String dir = ProjectSettings::get_singleton()->globalize_path("res://.godot/kie/shots");
	DirAccess::make_dir_recursive_absolute(dir);
	String file = dir.path_join(vformat("editor-%s-%d.png", which, (int64_t)Time::get_singleton()->get_unix_time_from_system()));
	if (img->save_png(file) != OK) {
		r_error = "Saving the PNG failed.";
		return Variant();
	}
	Dictionary d;
	d["file"] = file;
	d["width"] = img->get_width();
	d["height"] = img->get_height();
	return d;
}

Variant KieBridge::_t_editor_undo(const Dictionary &p, String &r_error) {
	bool done = EditorUndoRedoManager::get_singleton()->undo();
	Dictionary d;
	d["undone"] = done;
	return d;
}

void KieBridge::_bind_methods() {
	ClassDB::bind_method(D_METHOD("is_listening"), &KieBridge::is_listening);
	ClassDB::bind_method(D_METHOD("get_port"), &KieBridge::get_port);
	ClassDB::bind_method(D_METHOD("get_discovery_path"), &KieBridge::get_discovery_path);
}
