/**************************************************************************/
/*  kie_bridge.h                                                          */
/*  Kagin Engine: Engine Intelligence Bridge.                             */
/*                                                                        */
/*  A loopback-only, token-authenticated JSON-RPC 2.0 server inside the   */
/*  editor. Agents reach it through the `kie mcp` stdio server, which     */
/*  turns these methods into MCP tools. Editor-only: never compiled into  */
/*  export templates (see config.py).                                     */
/**************************************************************************/

#pragma once

#include "core/error/error_macros.h"
#include "core/io/stream_peer_tcp.h"
#include "core/io/tcp_server.h"
#include "core/os/mutex.h"
#include "core/templates/hash_map.h"
#include "core/templates/list.h"
#include "scene/main/node.h"

class ConfirmationDialog;

class KieBridge : public Node {
	GDCLASS(KieBridge, Node);

public:
	static constexpr const char *PROTOCOL = "kie-bridge/1";

	enum Risk {
		RISK_READ, // Inspects state only.
		RISK_WRITE, // Changes the edited scene through the editor's undo history.
		RISK_EXECUTE, // Runs project code (play the game).
		RISK_DESTRUCTIVE, // Removes data or writes files outside the undo history.
	};

	enum Decision {
		DECISION_ALLOW,
		DECISION_ASK,
		DECISION_DENY,
	};

	struct ToolInfo {
		String name;
		Risk risk = RISK_READ;
		String description;
		Dictionary params; // name -> short description, "?" prefix marks optional.
	};

private:
	struct Client {
		int id = 0;
		Ref<StreamPeerTCP> peer;
		PackedByteArray buffer;
		bool authenticated = false;
		uint64_t connected_msec = 0;
	};

	struct Pending {
		int client_id = 0;
		Variant rpc_id;
		String method;
		Dictionary params;
	};

	struct CapturedError {
		uint64_t seq = 0;
		String time;
		String type;
		String function;
		String file;
		int line = 0;
		String error;
		String message;
	};

	static KieBridge *singleton;

	Ref<TCPServer> server;
	List<Client> clients;
	int next_client_id = 1;
	String token;
	int port = 0;
	String discovery_path;
	String audit_path;
	String default_approval_mode; // allow | ask | deny, for RISK_EXECUTE and RISK_DESTRUCTIVE.
	Dictionary policy_overrides; // tool name -> "allow" | "ask" | "deny"
	HashMap<String, ToolInfo> tools;
	Vector<String> tool_order;

	// Approval queue: one dialog at a time.
	List<Pending> approvals;
	bool approval_open = false;
	ConfirmationDialog *approval_dialog = nullptr;

	// Error capture, written from any thread.
	ErrorHandlerList error_handler;
	Mutex errors_mutex;
	Vector<CapturedError> errors;
	uint64_t error_seq = 0;
	static constexpr int MAX_ERRORS = 500;
	static void _error_handler(void *p_self, const char *p_func, const char *p_file, int p_line, const char *p_error, const char *p_message, bool p_editor_notify, ErrorHandlerType p_type);

	uint64_t requests_served = 0;
	uint64_t requests_denied = 0;

	void _register_tools();
	void _add_tool(const String &p_name, Risk p_risk, const String &p_description, const Dictionary &p_params);
	void _load_policy();
	Decision _decide(const ToolInfo &p_tool) const;

	void _poll();
	void _process_client(Client &p_client);
	void _handle_line(Client &p_client, const String &p_line);
	void _send(int p_client_id, const Dictionary &p_message);
	void _send_result(int p_client_id, const Variant &p_id, const Variant &p_result);
	void _send_error(int p_client_id, const Variant &p_id, int p_code, const String &p_message, const Variant &p_data = Variant());
	void _execute(int p_client_id, const Variant &p_id, const String &p_method, const Dictionary &p_params, const String &p_approval);
	void _audit(const String &p_method, const Dictionary &p_params, const String &p_outcome, const String &p_approval, const String &p_detail = String());

	void _show_next_approval();
	void _on_approval_confirmed();
	void _on_approval_canceled();
	void _resolve_approval(bool p_approved);

	void _write_discovery();
	void _remove_discovery();

	// Tool implementations. Each returns a result Variant, or sets r_error.
	Node *_scene_root(String &r_error) const;
	Node *_resolve_node(const String &p_path, String &r_error) const;
	Dictionary _describe_node(Node *p_node, Node *p_root, int p_depth, int p_max_depth, int &r_budget) const;
	static Variant _to_json(const Variant &p_value);
	static Variant _from_json(const Variant &p_json, Variant::Type p_type, String &r_error);

	Variant _t_info(const Dictionary &p, String &r_error);
	Variant _t_tools(const Dictionary &p, String &r_error);
	Variant _t_scene_current(const Dictionary &p, String &r_error);
	Variant _t_scene_tree(const Dictionary &p, String &r_error);
	Variant _t_scene_open(const Dictionary &p, String &r_error);
	Variant _t_scene_save(const Dictionary &p, String &r_error);
	Variant _t_scene_create(const Dictionary &p, String &r_error);
	Variant _t_node_get(const Dictionary &p, String &r_error);
	Variant _t_node_find(const Dictionary &p, String &r_error);
	Variant _t_node_set(const Dictionary &p, String &r_error);
	Variant _t_node_create(const Dictionary &p, String &r_error);
	Variant _t_node_delete(const Dictionary &p, String &r_error);
	Variant _t_node_attach_script(const Dictionary &p, String &r_error);
	Variant _t_resource_list(const Dictionary &p, String &r_error);
	Variant _t_resource_info(const Dictionary &p, String &r_error);
	Variant _t_project_run(const Dictionary &p, String &r_error);
	Variant _t_project_stop(const Dictionary &p, String &r_error);
	Variant _t_project_status(const Dictionary &p, String &r_error);
	Variant _t_diag_errors(const Dictionary &p, String &r_error);
	Variant _t_diag_clear(const Dictionary &p, String &r_error);
	Variant _t_perf_monitors(const Dictionary &p, String &r_error);
	Variant _t_editor_screenshot(const Dictionary &p, String &r_error);
	Variant _t_editor_undo(const Dictionary &p, String &r_error);

protected:
	void _notification(int p_what);
	static void _bind_methods();

public:
	static KieBridge *get_singleton() { return singleton; }

	Error start();
	void stop();
	bool is_listening() const;
	int get_port() const { return port; }
	String get_discovery_path() const { return discovery_path; }
	String get_audit_path() const { return audit_path; }
	int get_client_count() const { return clients.size(); }
	int get_pending_approvals() const { return approvals.size(); }
	uint64_t get_requests_served() const { return requests_served; }
	uint64_t get_requests_denied() const { return requests_denied; }

	KieBridge();
	~KieBridge();
};
