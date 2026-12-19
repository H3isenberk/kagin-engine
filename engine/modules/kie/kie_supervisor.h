/**************************************************************************/
/*  kie_supervisor.h                                                      */
/*  Kagin Engine: lifecycle of the T3 Code agent server.                  */
/*                                                                        */
/*  Starts `t3 serve` on loopback with KIE's own home directory, watches  */
/*  it, restarts it with backoff after a crash, and stops it when the     */
/*  editor quits. Registers the `kie` MCP server in that T3 home so every */
/*  agent gets the engine tools.                                          */
/**************************************************************************/

#pragma once

#include "core/os/os.h"
#include "scene/main/node.h"

class KieSupervisor : public Node {
	GDCLASS(KieSupervisor, Node);

public:
	enum State {
		STATE_STOPPED,
		STATE_STARTING,
		STATE_RUNNING,
		STATE_BACKOFF,
		STATE_FAILED,
		STATE_UNCONFIGURED,
	};

private:
	static KieSupervisor *singleton;

	State state = STATE_STOPPED;
	ProcessID pid = 0;
	int port = 0;
	int restarts = 0;
	int consecutive_failures = 0;
	uint64_t state_since_msec = 0;
	uint64_t next_attempt_msec = 0;
	uint64_t last_check_msec = 0;
	bool want_running = false;
	String last_error;
	String command; // Resolved t3 launcher.
	String home_dir; // KIE's T3 home, never ~/.t3.
	String log_path;

	static constexpr int MAX_CONSECUTIVE_FAILURES = 5;
	static constexpr uint64_t STARTUP_TIMEOUT_MSEC = 60000;
	static constexpr uint64_t CHECK_INTERVAL_MSEC = 1000;

	void _set_state(State p_state);
	bool _port_open() const;
	int _pick_port() const;
	String _resolve_command();
	Error _spawn();
	void _terminate(bool p_graceful);
	void _tick();

protected:
	void _notification(int p_what);
	static void _bind_methods();

public:
	static KieSupervisor *get_singleton() { return singleton; }

	static String get_kie_root();
	static String get_kie_home();
	static void ensure_tool_path();
	Error register_mcp_server();

	void start();
	void stop();
	void restart();
	String create_pairing_url(String &r_error);
	// Runs `t3 pair`; safe to call from a worker thread (uses only its arguments).
	static String run_pairing(const String &p_command, const String &p_home_dir, String &r_error);

	State get_state() const { return state; }
	String get_state_name() const;
	ProcessID get_pid() const { return pid; }
	int get_server_port() const { return port; }
	int get_restarts() const { return restarts; }
	String get_last_error() const { return last_error; }
	String get_log_path() const { return log_path; }
	String get_home_dir() const { return home_dir; }
	String get_command() const { return command; }
	String read_log_tail(int p_lines) const;

	KieSupervisor();
	~KieSupervisor();
};
