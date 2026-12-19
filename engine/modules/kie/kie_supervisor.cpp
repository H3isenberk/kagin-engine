/**************************************************************************/
/*  kie_supervisor.cpp                                                    */
/*  Kagin Engine: lifecycle of the T3 Code agent server.                  */
/**************************************************************************/

#include "kie_supervisor.h"

#include "core/io/dir_access.h"
#include "core/io/file_access.h"
#include "core/io/json.h"
#include "core/io/stream_peer_tcp.h"
#include "core/io/tcp_server.h"
#include "core/object/callable_mp.h"
#include "core/object/class_db.h"
#include "core/os/time.h"
#include "editor/settings/editor_settings.h"

#ifdef UNIX_ENABLED
#include <signal.h>
#endif

KieSupervisor *KieSupervisor::singleton = nullptr;

KieSupervisor::KieSupervisor() {
	singleton = this;
	set_name("KieSupervisor");
}

KieSupervisor::~KieSupervisor() {
	_terminate(true);
	if (singleton == this) {
		singleton = nullptr;
	}
}

String KieSupervisor::get_kie_root() {
	String env = OS::get_singleton()->get_environment("KIE_ROOT");
	if (!env.is_empty()) {
		return env;
	}
	// Development layout: <root>/upstream/godot/bin/<editor binary>.
	String exe_dir = OS::get_singleton()->get_executable_path().get_base_dir();
	String candidate = exe_dir.path_join("../../..").simplify_path();
	if (FileAccess::exists(candidate.path_join("upstream/PINS"))) {
		return candidate;
	}
	// Packaged layout (macOS app bundle or flat folder): resources next to the binary.
	candidate = exe_dir.path_join("../Resources/kie").simplify_path();
	if (DirAccess::exists(candidate)) {
		return candidate;
	}
	return exe_dir.path_join("kie");
}

void KieSupervisor::ensure_tool_path() {
#ifndef WINDOWS_ENABLED
	// An app opened from Finder or the Dock does not get the shell's PATH, so `node` (needed by
	// the t3 launcher, the kie CLI and KIE's MCP server) would not be found. Append the usual
	// install locations once; every process the editor starts inherits it.
	String path = OS::get_singleton()->get_environment("PATH");
	bool changed = false;
	for (const char *dir : { "/usr/local/bin", "/opt/homebrew/bin" }) {
		if (!path.split(":").has(dir) && DirAccess::exists(dir)) {
			path += String(path.is_empty() ? "" : ":") + dir;
			changed = true;
		}
	}
	if (changed) {
		OS::get_singleton()->set_environment("PATH", path);
	}
#endif
}

String KieSupervisor::get_kie_home() {
	String env = OS::get_singleton()->get_environment("KIE_HOME");
	if (!env.is_empty()) {
		return env;
	}
	return OS::get_singleton()->get_environment("HOME").path_join(".kie");
}

String KieSupervisor::get_state_name() const {
	switch (state) {
		case STATE_STOPPED:
			return "stopped";
		case STATE_STARTING:
			return "starting";
		case STATE_RUNNING:
			return "running";
		case STATE_BACKOFF:
			return "restarting";
		case STATE_FAILED:
			return "failed";
		case STATE_UNCONFIGURED:
			return "not configured";
	}
	return "unknown";
}

void KieSupervisor::_set_state(State p_state) {
	if (state != p_state) {
		state = p_state;
		state_since_msec = OS::get_singleton()->get_ticks_msec();
		emit_signal(SNAME("state_changed"), get_state_name());
	}
}

bool KieSupervisor::_port_open() const {
	if (port <= 0) {
		return false;
	}
	Ref<StreamPeerTCP> peer;
	peer.instantiate();
	if (peer->connect_to_host(IPAddress("127.0.0.1"), port) != OK) {
		return false;
	}
	// Loopback connects resolve within a few polls.
	for (int i = 0; i < 20; i++) {
		peer->poll();
		StreamPeerTCP::Status st = peer->get_status();
		if (st == StreamPeerTCP::STATUS_CONNECTED) {
			peer->disconnect_from_host();
			return true;
		}
		if (st == StreamPeerTCP::STATUS_ERROR || st == StreamPeerTCP::STATUS_NONE) {
			return false;
		}
		OS::get_singleton()->delay_usec(2000);
	}
	peer->disconnect_from_host();
	return false;
}

int KieSupervisor::_pick_port() const {
	int fixed = OS::get_singleton()->get_environment("KIE_T3_PORT").to_int();
	if (fixed > 0) {
		return fixed;
	}
	// Reuse the last port while it is free: the workspace page keeps its browser-side state
	// (layout, theme, drafts) per origin, and the origin includes the port.
	String port_file = get_kie_home().path_join("agent-server.port");
	Ref<TCPServer> probe;
	probe.instantiate();
	int last = FileAccess::exists(port_file) ? FileAccess::get_file_as_string(port_file).strip_edges().to_int() : 0;
	if (last >= 1024 && last <= 65535 && probe->listen(last, IPAddress("127.0.0.1")) == OK) {
		probe->stop();
		return last;
	}
	if (probe->listen(0, IPAddress("127.0.0.1")) != OK) {
		return 0;
	}
	int p = probe->get_local_port();
	probe->stop();
	Ref<FileAccess> f = FileAccess::open(port_file, FileAccess::WRITE);
	if (f.is_valid()) {
		f->store_string(itos(p));
	}
	return p;
}

String KieSupervisor::_resolve_command() {
	String env = OS::get_singleton()->get_environment("KIE_T3_COMMAND");
	if (!env.is_empty()) {
		return env;
	}
	if (EditorSettings::get_singleton()) {
		String setting = EDITOR_GET("kie/agent_server/t3_command");
		if (!setting.is_empty()) {
			return setting;
		}
	}
	// A T3 build inside the KIE tree (tools/build-t3.sh) wins over the user's PATH,
	// so KIE always runs the pinned T3 version.
	// A source build (tools/build-t3.sh on hosts the npm launcher has no runtime for) comes first.
	String built = get_kie_root().path_join("build/out/t3/bin/t3");
	if (FileAccess::exists(built)) {
		return built;
	}
	String bundled = get_kie_root().path_join("build/out/t3/node_modules/.bin/t3");
	if (FileAccess::exists(bundled)) {
		return bundled;
	}
	return "t3";
}

Error KieSupervisor::register_mcp_server() {
	String settings_dir = home_dir.path_join("userdata");
	DirAccess::make_dir_recursive_absolute(settings_dir);
	String settings_path = settings_dir.path_join("settings.json");
	Dictionary settings;
	if (FileAccess::exists(settings_path)) {
		JSON json;
		if (json.parse(FileAccess::get_file_as_string(settings_path)) != OK || json.get_data().get_type() != Variant::DICTIONARY) {
			last_error = "KIE's T3 settings.json is not valid JSON; not touching it.";
			return ERR_PARSE_ERROR;
		}
		settings = json.get_data();
	}
	Dictionary servers = settings.get("mcpServers", Dictionary());
	String cli = get_kie_root().path_join("tools/kie/bin/kie.mjs");
	Dictionary entry;
	entry["command"] = "node";
	Array args;
	args.push_back(cli);
	args.push_back("mcp");
	entry["args"] = args;
	// The MCP server finds the project from the agent's working directory.
	if (servers.has("kie") && Dictionary(servers["kie"]).get("args", Array()) == args) {
		return OK;
	}
	servers["kie"] = entry;
	settings["mcpServers"] = servers;
	Ref<FileAccess> f = FileAccess::open(settings_path, FileAccess::WRITE);
	if (f.is_null()) {
		return ERR_CANT_OPEN;
	}
	f->store_string(JSON::stringify(settings, "  "));
	return OK;
}

Error KieSupervisor::_spawn() {
	command = _resolve_command();
	home_dir = get_kie_home().path_join("t3");
	DirAccess::make_dir_recursive_absolute(home_dir);
	String logs = get_kie_home().path_join("logs");
	DirAccess::make_dir_recursive_absolute(logs);
	log_path = logs.path_join("t3-server.log");
	register_mcp_server();

	port = _pick_port();
	if (port <= 0) {
		last_error = "No free loopback port.";
		return ERR_CANT_CREATE;
	}

	// Local-first defaults for KIE's own server. These apply to the editor's child processes only.
	OS::get_singleton()->set_environment("T3CODE_TELEMETRY_ENABLED", "false");
	OS::get_singleton()->set_environment("DO_NOT_TRACK", "1");
	// The t3 npm launcher keeps its downloaded runtime under T3CODE_HOME (default ~/.t3).
	// Point it at KIE's own folder so a person's existing T3 Code install is never touched.
	OS::get_singleton()->set_environment("T3CODE_HOME", home_dir);

	{
		// Header line, written before the server starts so it never races the server's output.
		Ref<FileAccess> f = FileAccess::open(log_path, FileAccess::READ_WRITE);
		if (f.is_null()) {
			f = FileAccess::open(log_path, FileAccess::WRITE);
		}
		if (f.is_valid()) {
			f->seek_end();
			f->store_string(vformat("\n[kie] %s starting %s on 127.0.0.1:%d\n", Time::get_singleton()->get_datetime_string_from_system(true), command, port));
			f.unref();
		}
#ifndef WINDOWS_ENABLED
		FileAccess::set_unix_permissions(log_path, 0600); // the server's output stays private
#endif
	}
	Vector<String> t3_args = { "serve", "--host", "127.0.0.1", "--port", itos(port), "--base-dir", home_dir, "--no-browser" };
	List<String> args;
#ifdef WINDOWS_ENABLED
	String line = "\"" + command + "\"";
	for (const String &a : t3_args) {
		line += " \"" + a + "\"";
	}
	line += " >> \"" + log_path + "\" 2>&1";
	args.push_back("/c");
	args.push_back(line);
	Error err = OS::get_singleton()->create_process("cmd.exe", args, &pid);
#else
	// t3 serve prints its pairing token, pairing URL and a QR code at startup. Those are
	// credentials, so the log goes through a redacting filter (via a FIFO, so `exec` keeps
	// t3's pid equal to the one we supervise) and is created private to the user.
	auto q = [](const String &v) { return "'" + v.replace("'", "'\\''") + "'"; };
	String fifo = get_kie_home().path_join("logs").path_join(".t3-server.fifo");
	// sed, not awk: mawk buffers its input and would hold lines back. GNU sed takes -u,
	// BSD/macOS sed takes -l for line-by-line output.
	String redact = "-e 's/token=[A-Za-z0-9_-]*/token=<redacted>/g' -e 's/token%3D[A-Za-z0-9_-]*/token%3D<redacted>/g' "
					"-e 's/^Token: .*/Token: <redacted>/' -e '/^[^[:alnum:][:punct:]]\\{10,\\}$/d'"; // last: QR code rows
	// An app started from Finder or the Dock does not get the shell's PATH, so `node` (which the
	// t3 launcher and KIE's MCP server need) would not be found. Append the usual install
	// locations; the agent server and the tools it starts inherit this PATH.
	String line = "PATH=\"$PATH:/usr/local/bin:/opt/homebrew/bin\"; export PATH; umask 077; rm -f " + q(fifo) + "; mkfifo " + q(fifo) + " || exit 1; " +
			"if sed -u q </dev/null >/dev/null 2>&1; then SF=-u; else SF=-l; fi; " +
			"sed $SF " + redact + " < " + q(fifo) + " >> " + q(log_path) + " & " +
			// Watchdog: if the editor dies without shutting us down (crash, SIGKILL), stop the
			// server too. After `exec`, this shell's pid ($$) is the server's pid.
			"KIE_EDITOR=$PPID; KIE_SELF=$$; ( while kill -0 $KIE_EDITOR 2>/dev/null; do sleep 2; done; kill -TERM $KIE_SELF 2>/dev/null ) </dev/null >/dev/null 2>&1 & " +
			"exec " + q(command);
	for (const String &a : t3_args) {
		line += " " + q(a);
	}
	line += " > " + q(fifo) + " 2>&1";
	args.push_back("-c");
	args.push_back(line);
	Error err = OS::get_singleton()->create_process("/bin/sh", args, &pid);
#endif
	if (err != OK) {
		last_error = "Could not start " + command;
		pid = 0;
		return err;
	}
	return OK;
}

void KieSupervisor::_terminate(bool p_graceful) {
	if (pid == 0) {
		return;
	}
	if (OS::get_singleton()->is_process_running(pid)) {
#ifdef UNIX_ENABLED
		if (p_graceful) {
			::kill(pid, SIGTERM);
			for (int i = 0; i < 30 && OS::get_singleton()->is_process_running(pid); i++) {
				OS::get_singleton()->delay_usec(100000);
			}
		}
#endif
		if (OS::get_singleton()->is_process_running(pid)) {
			OS::get_singleton()->kill(pid);
		}
	}
	pid = 0;
}

void KieSupervisor::start() {
	want_running = true;
	consecutive_failures = 0;
	if (state == STATE_RUNNING || state == STATE_STARTING) {
		return;
	}
	if (_spawn() != OK) {
		_set_state(command == "t3" ? STATE_UNCONFIGURED : STATE_FAILED);
		return;
	}
	_set_state(STATE_STARTING);
	set_process(true);
}

void KieSupervisor::stop() {
	want_running = false;
	_terminate(true);
	_set_state(STATE_STOPPED);
}

void KieSupervisor::restart() {
	_terminate(true);
	_set_state(STATE_STOPPED);
	start();
}

String KieSupervisor::create_pairing_url(String &r_error) {
	if (state != STATE_RUNNING) {
		r_error = "The agent server is not running.";
		return String();
	}
	return run_pairing(command, home_dir, r_error);
}

String KieSupervisor::run_pairing(const String &p_command, const String &p_home_dir, String &r_error) {
	List<String> args;
	args.push_back("pair");
	args.push_back("--base-dir");
	args.push_back(p_home_dir);
	args.push_back("--label");
	args.push_back("KIE Agent Studio");
	String out;
	int code = -1;
	Error err = OS::get_singleton()->execute(p_command, args, &out, &code, true);
	if (err != OK || code != 0) {
		r_error = "t3 pair failed: " + out.strip_edges().right(300);
		return String();
	}
	for (const String &l : out.split("\n")) {
		String s = l.strip_edges();
		if (s.begins_with("Pairing URL:")) {
			return s.trim_prefix("Pairing URL:").strip_edges();
		}
	}
	r_error = "t3 pair printed no pairing URL.";
	return String();
}

String KieSupervisor::read_log_tail(int p_lines) const {
	if (log_path.is_empty() || !FileAccess::exists(log_path)) {
		return String();
	}
	Ref<FileAccess> f = FileAccess::open(log_path, FileAccess::READ);
	if (f.is_null()) {
		return String();
	}
	uint64_t len = f->get_length();
	uint64_t from = len > 16384 ? len - 16384 : 0;
	f->seek(from);
	PackedByteArray buf = f->get_buffer(len - from);
	String text = String::utf8((const char *)buf.ptr(), buf.size());
	PackedStringArray lines = text.split("\n");
	int start = MAX(0, lines.size() - p_lines);
	return String("\n").join(lines.slice(start));
}

void KieSupervisor::_tick() {
	uint64_t now = OS::get_singleton()->get_ticks_msec();
	if (now - last_check_msec < CHECK_INTERVAL_MSEC) {
		return;
	}
	last_check_msec = now;

	switch (state) {
		case STATE_STARTING: {
			if (!OS::get_singleton()->is_process_running(pid)) {
				last_error = "The agent server exited during startup. See " + log_path;
				pid = 0;
				consecutive_failures++;
				next_attempt_msec = now + (1000ULL << MIN(consecutive_failures, 5));
				_set_state(consecutive_failures >= MAX_CONSECUTIVE_FAILURES ? STATE_FAILED : STATE_BACKOFF);
			} else if (_port_open()) {
				consecutive_failures = 0;
				last_error = String();
				_set_state(STATE_RUNNING);
			} else if (now - state_since_msec > STARTUP_TIMEOUT_MSEC) {
				last_error = "The agent server did not open its port within 60 s.";
				_terminate(false);
				consecutive_failures++;
				next_attempt_msec = now + (1000ULL << MIN(consecutive_failures, 5));
				_set_state(consecutive_failures >= MAX_CONSECUTIVE_FAILURES ? STATE_FAILED : STATE_BACKOFF);
			}
		} break;
		case STATE_RUNNING: {
			if (!OS::get_singleton()->is_process_running(pid)) {
				last_error = "The agent server stopped unexpectedly. Restarting.";
				pid = 0;
				consecutive_failures++;
				next_attempt_msec = now + (1000ULL << MIN(consecutive_failures, 5));
				_set_state(STATE_BACKOFF);
			}
		} break;
		case STATE_BACKOFF: {
			if (want_running && now >= next_attempt_msec) {
				if (_spawn() == OK) {
					restarts++;
					_set_state(STATE_STARTING);
				} else {
					consecutive_failures++;
					next_attempt_msec = now + (1000ULL << MIN(consecutive_failures, 5));
					if (consecutive_failures >= MAX_CONSECUTIVE_FAILURES) {
						_set_state(STATE_FAILED);
					}
				}
			}
		} break;
		default:
			break;
	}
}

void KieSupervisor::_notification(int p_what) {
	switch (p_what) {
		case NOTIFICATION_PROCESS: {
			_tick();
		} break;
		case NOTIFICATION_WM_CLOSE_REQUEST:
		case NOTIFICATION_EXIT_TREE: {
			_terminate(true);
		} break;
	}
}

void KieSupervisor::_bind_methods() {
	ADD_SIGNAL(MethodInfo("state_changed", PropertyInfo(Variant::STRING, "state")));
	ClassDB::bind_method(D_METHOD("start"), &KieSupervisor::start);
	ClassDB::bind_method(D_METHOD("stop"), &KieSupervisor::stop);
	ClassDB::bind_method(D_METHOD("restart"), &KieSupervisor::restart);
	ClassDB::bind_method(D_METHOD("get_state_name"), &KieSupervisor::get_state_name);
	ClassDB::bind_method(D_METHOD("get_server_port"), &KieSupervisor::get_server_port);
}
