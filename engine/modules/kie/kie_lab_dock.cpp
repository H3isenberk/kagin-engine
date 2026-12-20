/**************************************************************************/
/*  kie_lab_dock.cpp                                                      */
/**************************************************************************/

#include "kie_lab_dock.h"

#include "kie_bridge.h"
#include "kie_supervisor.h"

#include "core/config/project_settings.h"
#include "core/io/dir_access.h"
#include "core/io/file_access.h"
#include "core/io/json.h"
#include "core/object/callable_mp.h"
#include "core/os/os.h"
#include "editor/themes/editor_scale.h"
#include "scene/gui/box_container.h"
#include "scene/gui/button.h"
#include "scene/gui/flow_container.h"
#include "scene/gui/label.h"
#include "scene/gui/line_edit.h"
#include "scene/gui/option_button.h"
#include "scene/gui/spin_box.h"
#include "scene/gui/tab_container.h"
#include "scene/gui/text_edit.h"
#include "scene/gui/tree.h"

static TextEdit *_make_output() {
	TextEdit *te = memnew(TextEdit);
	te->set_editable(false);
	te->set_v_size_flags(Control::SIZE_EXPAND_FILL);
	te->set_custom_minimum_size(Size2(0, 200) * EDSCALE);
	te->set_line_wrapping_mode(TextEdit::LINE_WRAPPING_BOUNDARY);
	return te;
}

KieLabDock::KieLabDock() {
	set_name("KIE Lab");
	set_icon_name("Debug");
	// Bottom panel by default: nine tabs and wide outputs do not fit a side dock. The layout key is
	// new so layouts saved while the dock lived on the right do not pin it there.
	set_default_slot(EditorDock::DOCK_SLOT_BOTTOM);
	set_layout_key("kie_lab_bottom");
	set_available_layouts(EditorDock::DOCK_LAYOUT_VERTICAL | EditorDock::DOCK_LAYOUT_HORIZONTAL | EditorDock::DOCK_LAYOUT_FLOATING);

	VBoxContainer *root = memnew(VBoxContainer);
	add_child(root);
	job_status = memnew(Label);
	job_status->set_text("Idle.");
	job_status->set_autowrap_mode(TextServer::AUTOWRAP_WORD_SMART);
	root->add_child(job_status);

	tabs = memnew(TabContainer);
	tabs->set_v_size_flags(Control::SIZE_EXPAND_FILL);
	root->add_child(tabs);

	// Simulations
	{
		VBoxContainer *vb = memnew(VBoxContainer);
		vb->set_name("Simulations");
		tabs->add_child(vb);
		HBoxContainer *hb = memnew(HBoxContainer);
		vb->add_child(hb);
		scenario_select = memnew(OptionButton);
		scenario_select->set_h_size_flags(Control::SIZE_EXPAND_FILL);
		hb->add_child(scenario_select);
		sim_run_button = memnew(Button);
		sim_run_button->set_text("Run");
		sim_run_button->set_tooltip_text("Runs `kie sim run <scenario>`: headless runs over the seed and parameter grid, with determinism, checks and baseline comparison.");
		sim_run_button->connect(SceneStringName(pressed), callable_mp(this, &KieLabDock::_on_sim_run));
		hb->add_child(sim_run_button);
		job_buttons.push_back(sim_run_button);
		sim_output = _make_output();
		vb->add_child(sim_output);
	}
	// Experiments
	{
		VBoxContainer *vb = memnew(VBoxContainer);
		vb->set_name("Experiments");
		tabs->add_child(vb);
		HBoxContainer *hb = memnew(HBoxContainer);
		vb->add_child(hb);
		experiment_select = memnew(OptionButton);
		experiment_select->set_h_size_flags(Control::SIZE_EXPAND_FILL);
		hb->add_child(experiment_select);
		lab_run_button = memnew(Button);
		lab_run_button->set_text("Run");
		lab_run_button->set_tooltip_text("Runs `kie lab run <experiment>` within its budget and shows the report. Verdicts are statistical, not proof of cause.");
		lab_run_button->connect(SceneStringName(pressed), callable_mp(this, &KieLabDock::_on_lab_run));
		hb->add_child(lab_run_button);
		job_buttons.push_back(lab_run_button);
		lab_output = _make_output();
		vb->add_child(lab_output);
	}
	// Tasks
	{
		VBoxContainer *vb = memnew(VBoxContainer);
		vb->set_name("Tasks");
		tabs->add_child(vb);
		task_tree = memnew(Tree);
		task_tree->set_columns(4);
		task_tree->set_column_titles_visible(true);
		task_tree->set_column_title(0, "Task");
		task_tree->set_column_title(1, "Status");
		task_tree->set_column_title(2, "Branch");
		task_tree->set_column_title(3, "Rounds");
		task_tree->set_hide_root(true);
		task_tree->set_v_size_flags(Control::SIZE_EXPAND_FILL);
		vb->add_child(task_tree);
		Label *note = memnew(Label);
		note->set_text("Finished tasks stay on their branch. Review and merge them yourself; KIE never merges.");
		note->set_autowrap_mode(TextServer::AUTOWRAP_WORD_SMART);
		vb->add_child(note);
	}
	// Memory review
	{
		VBoxContainer *vb = memnew(VBoxContainer);
		vb->set_name("Memory");
		tabs->add_child(vb);
		Label *note = memnew(Label);
		note->set_text("Decisions, rules and design notes written by agents wait here until you confirm them.");
		note->set_autowrap_mode(TextServer::AUTOWRAP_WORD_SMART);
		vb->add_child(note);
		memory_tree = memnew(Tree);
		memory_tree->set_columns(3);
		memory_tree->set_column_titles_visible(true);
		memory_tree->set_column_title(0, "Title");
		memory_tree->set_column_title(1, "Kind");
		memory_tree->set_column_title(2, "Status");
		memory_tree->set_hide_root(true);
		memory_tree->set_v_size_flags(Control::SIZE_EXPAND_FILL);
		vb->add_child(memory_tree);
		HBoxContainer *hb = memnew(HBoxContainer);
		vb->add_child(hb);
		confirm_button = memnew(Button);
		confirm_button->set_text("Confirm");
		confirm_button->connect(SceneStringName(pressed), callable_mp(this, &KieLabDock::_on_memory_action).bind("confirm"));
		hb->add_child(confirm_button);
		reject_button = memnew(Button);
		reject_button->set_text("Reject");
		reject_button->connect(SceneStringName(pressed), callable_mp(this, &KieLabDock::_on_memory_action).bind("reject"));
		hb->add_child(reject_button);
		lock_button = memnew(Button);
		lock_button->set_text("Lock");
		lock_button->set_tooltip_text("Locked entries can only be changed by a person.");
		lock_button->connect(SceneStringName(pressed), callable_mp(this, &KieLabDock::_on_memory_action).bind("lock"));
		hb->add_child(lock_button);
	}
	// Audit
	{
		VBoxContainer *vb = memnew(VBoxContainer);
		vb->set_name("Audit");
		tabs->add_child(vb);
		policy_label = memnew(Label);
		policy_label->set_autowrap_mode(TextServer::AUTOWRAP_WORD_SMART);
		vb->add_child(policy_label);
		audit_view = _make_output();
		vb->add_child(audit_view);
	}
	// Context
	{
		VBoxContainer *vb = memnew(VBoxContainer);
		vb->set_name("Context");
		tabs->add_child(vb);
		// The dock is often narrow: the task gets a row of its own, the controls wrap.
		context_task = memnew(LineEdit);
		context_task->set_placeholder("Describe a task, then press Enter");
		context_task->connect("text_submitted", callable_mp(this, &KieLabDock::_on_context_compile));
		vb->add_child(context_task);
		HFlowContainer *hb = memnew(HFlowContainer);
		vb->add_child(hb);
		context_budget = memnew(SpinBox);
		context_budget->set_min(500);
		context_budget->set_max(64000);
		context_budget->set_step(500);
		context_budget->set_value(8000);
		context_budget->set_suffix("tok");
		context_budget->set_custom_minimum_size(Size2(120, 0) * EDSCALE);
		context_budget->set_tooltip_text("Token budget of the context pack (estimated tokens).");
		hb->add_child(context_budget);
		_add_job_button(hb, "Compile", "Runs `kie context \"<task>\" --budget N`: the context pack an agent would get for this task, with the reason for every item.", callable_mp(this, &KieLabDock::_on_context_compile).bind(String()));
		context_output = _make_output();
		_add_job_button(hb, "Token report", "Runs `kie tokens`: tokens reported by Claude Code and Codex logs on this machine, and KIE tool calls.", callable_mp(this, &KieLabDock::_on_cli_button).bind("token report", PackedStringArray({ "tokens" }), context_output));
		_add_job_button(hb, "Architecture map", "Runs `kie map`: modules of this project and their dependencies.", callable_mp(this, &KieLabDock::_on_cli_button).bind("architecture map", PackedStringArray({ "map" }), context_output));
		vb->add_child(context_output);
	}
	// Health
	{
		VBoxContainer *vb = memnew(VBoxContainer);
		vb->set_name("Health");
		tabs->add_child(vb);
		HFlowContainer *hb = memnew(HFlowContainer);
		vb->add_child(hb);
		health_output = _make_output();
		_add_job_button(hb, "Health", "Runs `kie health`: read-only project health report.", callable_mp(this, &KieLabDock::_on_cli_button).bind("health", PackedStringArray({ "health" }), health_output));
		_add_job_button(hb, "Rules", "Runs `kie rules`: checks the Engineering Constitution (.kie/constitution.json).", callable_mp(this, &KieLabDock::_on_cli_button).bind("rules", PackedStringArray({ "rules" }), health_output));
		_add_job_button(hb, "Doctor", "Runs `kie doctor`: toolchain, agent server, skills and engine bridge.", callable_mp(this, &KieLabDock::_on_cli_button).bind("doctor", PackedStringArray({ "doctor" }), health_output));
		vb->add_child(health_output);
	}
	// Skills
	{
		VBoxContainer *vb = memnew(VBoxContainer);
		vb->set_name("Skills");
		tabs->add_child(vb);
		HBoxContainer *hb = memnew(HBoxContainer);
		vb->add_child(hb);
		skill_note = memnew(Label);
		skill_note->set_h_size_flags(Control::SIZE_EXPAND_FILL);
		skill_note->set_text_overrun_behavior(TextServer::OVERRUN_TRIM_ELLIPSIS);
		hb->add_child(skill_note);
		_add_job_button(hb, "Refresh", "Runs `kie skill list`.", callable_mp(this, &KieLabDock::_refresh_skills));
		skill_tree = memnew(Tree);
		skill_tree->set_columns(3);
		skill_tree->set_column_titles_visible(true);
		skill_tree->set_column_title(0, "Skill");
		skill_tree->set_column_title(1, "Version");
		skill_tree->set_column_title(2, "Tokens");
		skill_tree->set_column_expand(1, false);
		skill_tree->set_column_expand(2, false);
		skill_tree->set_column_clip_content(0, true);
		skill_tree->set_column_custom_minimum_width(1, 60 * EDSCALE);
		skill_tree->set_column_custom_minimum_width(2, 60 * EDSCALE);
		skill_tree->set_hide_root(true);
		skill_tree->set_v_size_flags(Control::SIZE_EXPAND_FILL);
		vb->add_child(skill_tree);
	}
	// Chronos
	{
		VBoxContainer *vb = memnew(VBoxContainer);
		vb->set_name("Chronos");
		tabs->add_child(vb);
		HFlowContainer *hb = memnew(HFlowContainer);
		vb->add_child(hb);
		chronos_seed = memnew(SpinBox);
		chronos_seed->set_min(0);
		chronos_seed->set_max(1000000);
		chronos_seed->set_value(1);
		chronos_seed->set_prefix("seed");
		chronos_seed->set_custom_minimum_size(Size2(110, 0) * EDSCALE);
		hb->add_child(chronos_seed);
		chronos_ticks = memnew(SpinBox);
		chronos_ticks->set_min(10);
		chronos_ticks->set_max(1000000);
		chronos_ticks->set_step(10);
		chronos_ticks->set_value(600);
		chronos_ticks->set_suffix("ticks");
		chronos_ticks->set_custom_minimum_size(Size2(120, 0) * EDSCALE);
		hb->add_child(chronos_ticks);
		_add_job_button(hb, "Record", "Runs `kie chronos record`: a timeline with state snapshots and hashes (needs \"chronos\" in .kie/twin.json).", callable_mp(this, &KieLabDock::_on_chronos_record).bind(String()));
		_add_job_button(hb, "Explain", "Runs `kie story`: finds the failure (the stop condition below, or \"failure\" in .kie/twin.json), tries every lever on the same world, compares the futures and opens the result as a page in your browser.", callable_mp(this, &KieLabDock::_on_chronos_explain));
		_add_job_button(hb, "Inspect", "Runs `kie chronos inspect <timeline> <last tick>` for the selected timeline.", callable_mp(this, &KieLabDock::_on_chronos_inspect));
		_add_job_button(hb, "Refresh", "Runs `kie chronos list`.", callable_mp(this, &KieLabDock::_refresh_chronos));
		chronos_break = memnew(LineEdit);
		chronos_break->set_placeholder("Optional stop condition, e.g. crises > 0 (Enter records)");
		chronos_break->connect("text_submitted", callable_mp(this, &KieLabDock::_on_chronos_record));
		vb->add_child(chronos_break);
		chronos_tree = memnew(Tree);
		chronos_tree->set_columns(4);
		chronos_tree->set_column_titles_visible(true);
		chronos_tree->set_column_title(0, "Timeline");
		chronos_tree->set_column_title(1, "Seed");
		chronos_tree->set_column_title(2, "Ticks");
		chronos_tree->set_column_title(3, "Snaps");
		chronos_tree->set_column_clip_content(0, true);
		for (int c = 1; c < 4; c++) {
			chronos_tree->set_column_expand(c, false);
			chronos_tree->set_column_custom_minimum_width(c, (c == 2 ? 70 : 50) * EDSCALE);
		}
		chronos_tree->set_hide_root(true);
		chronos_tree->set_custom_minimum_size(Size2(0, 90) * EDSCALE);
		chronos_tree->set_v_size_flags(Control::SIZE_EXPAND_FILL);
		vb->add_child(chronos_tree);
		chronos_output = _make_output();
		chronos_output->set_custom_minimum_size(Size2(0, 90) * EDSCALE);
		vb->add_child(chronos_output);
	}
	tabs->connect("tab_changed", callable_mp(this, &KieLabDock::_on_tab_changed));
}

String KieLabDock::_shell_safe(const String &p_text) {
	// CLI arguments travel as double-quoted shell words; keep them from ending the quotes.
	return p_text.strip_edges().replace("\\", " ").replace("\"", "'").replace("$", " ").replace("`", "'");
}

void KieLabDock::_refresh_chronos() {
	chronos_loaded = _run_cli("timeline list", { "chronos", "list" }, nullptr, "chronos");
}

void KieLabDock::_fill_chronos(const String &p_json) {
	chronos_tree->clear();
	TreeItem *root = chronos_tree->create_item();
	JSON json;
	if (json.parse(p_json) != OK || json.get_data().get_type() != Variant::ARRAY) {
		chronos_output->set_text(p_json);
		return;
	}
	Array lines = json.get_data();
	for (int i = lines.size() - 1; i >= 0; i--) {
		Dictionary tl = lines[i];
		Array ticks = tl.get("ticks", Array());
		int last_tick = ticks.size() >= 2 ? int(ticks[1]) : 0;
		TreeItem *it = chronos_tree->create_item(root);
		it->set_text(0, tl.get("id", ""));
		String tip = vformat("%s, %d bytes", String(tl.get("id", "")), int(tl.get("bytes", 0)));
		if (tl.get("parent", Variant()).get_type() == Variant::STRING) {
			tip += vformat("\nbranch of %s at tick %d", String(tl["parent"]), int(tl.get("branch_tick", 0)));
		}
		if (tl.get("break", Variant()).get_type() == Variant::STRING) {
			tip += "\nstop condition: " + String(tl["break"]);
		}
		it->set_tooltip_text(0, tip);
		it->set_text(1, itos(int(tl.get("seed", 0))));
		it->set_text(2, ticks.size() >= 2 ? vformat("%d..%d", int(ticks[0]), last_tick) : String());
		it->set_text(3, itos(int(tl.get("snapshots", 0))));
		it->set_metadata(0, tl.get("id", ""));
		it->set_metadata(1, last_tick);
	}
}

void KieLabDock::_on_chronos_record(const String &p_text) {
	Vector<String> args = { "chronos", "record", "--seed", itos((int)chronos_seed->get_value()), "--ticks", itos((int)chronos_ticks->get_value()) };
	String stop = _shell_safe(chronos_break->get_text());
	if (!stop.is_empty()) {
		args.push_back("--break");
		args.push_back(stop);
	}
	_run_cli("timeline record", args, chronos_output, "chronos-record");
}

void KieLabDock::_on_chronos_explain() {
	Vector<String> args = { "story", "--seed", itos((int)chronos_seed->get_value()), "--ticks", itos((int)chronos_ticks->get_value()) };
	String stop = _shell_safe(chronos_break->get_text());
	if (!stop.is_empty()) {
		args.push_back("--break");
		args.push_back(stop);
	}
	_run_cli("explain the failure", args, chronos_output, "story");
}

void KieLabDock::_on_chronos_inspect() {
	TreeItem *sel = chronos_tree->get_selected();
	if (!sel) {
		job_status->set_text("Select a timeline first.");
		return;
	}
	_run_cli("timeline inspect", { "chronos", "inspect", String(sel->get_metadata(0)), itos(int(sel->get_metadata(1))) }, chronos_output);
}

Button *KieLabDock::_add_job_button(Control *p_parent, const String &p_text, const String &p_tooltip, const Callable &p_pressed) {
	Button *b = memnew(Button);
	b->set_text(p_text);
	b->set_tooltip_text(p_tooltip);
	b->connect(SceneStringName(pressed), p_pressed);
	p_parent->add_child(b);
	job_buttons.push_back(b);
	return b;
}

void KieLabDock::_on_tab_changed(int p_tab) {
	// Cheap read-only reports load themselves the first time their tab is opened.
	Control *tab = tabs->get_tab_control(p_tab);
	if (!tab) {
		return;
	}
	if (tab->get_name() == StringName("Health") && !health_loaded) {
		health_loaded = _run_cli("health", { "health" }, health_output);
	} else if (tab->get_name() == StringName("Skills") && !skills_loaded) {
		_refresh_skills();
	} else if (tab->get_name() == StringName("Chronos") && !chronos_loaded) {
		_refresh_chronos();
	}
}

void KieLabDock::_on_context_compile(const String &p_text) {
	String task = context_task->get_text().strip_edges();
	if (task.is_empty()) {
		job_status->set_text("Describe the task first.");
		return;
	}
	task = _shell_safe(task);
	_run_cli("context pack", { "context", task, "--budget", itos((int)context_budget->get_value()) }, context_output);
}

void KieLabDock::_on_cli_button(const String &p_label, const PackedStringArray &p_args, TextEdit *p_target) {
	Vector<String> args;
	for (const String &a : p_args) {
		args.push_back(a);
	}
	_run_cli(p_label, args, p_target);
}

void KieLabDock::_refresh_skills() {
	skills_loaded = _run_cli("skill list", { "skill", "list" }, nullptr, "skills");
}

void KieLabDock::_fill_skills(const String &p_json) {
	skill_tree->clear();
	TreeItem *root = skill_tree->create_item();
	JSON json;
	if (json.parse(p_json) != OK || json.get_data().get_type() != Variant::ARRAY) {
		skill_note->set_text("Could not read the skill list.");
		return;
	}
	Array skills = json.get_data();
	int active = 0;
	for (int i = 0; i < skills.size(); i++) {
		Dictionary sk = skills[i];
		bool on = sk.get("active", false);
		active += on ? 1 : 0;
		TreeItem *it = skill_tree->create_item(root);
		it->set_text(0, sk.get("name", ""));
		it->set_tooltip_text(0, vformat("%s (%s%s)\n%s", String(sk.get("name", "")), String(sk.get("scope", "")), on ? "" : ", off for this project", String(sk.get("description", ""))));
		it->set_text(1, sk.get("version", ""));
		it->set_text(2, itos(int(sk.get("instruction_tokens_estimated", 0))));
		if (!on) {
			it->set_custom_color(0, Color(0.6, 0.6, 0.6));
		}
	}
	skill_note->set_text(skills.is_empty() ? String("No skills installed. Run tools/install-skills.sh.") : vformat("%d skill(s), %d active for this project.", skills.size(), active));
}

KieLabDock::~KieLabDock() {
	if (worker.is_started()) {
		worker.wait_to_finish();
	}
}

void KieLabDock::_notification(int p_what) {
	if ((p_what == NOTIFICATION_VISIBILITY_CHANGED || p_what == NOTIFICATION_READY) && is_inside_tree() && is_visible_in_tree()) {
		_refresh_all();
	}
}

String KieLabDock::_workspace() const {
	// Nearest folder with .kie/ or .git above the project, else the project folder (same rule as the CLI).
	// KIE's own data folder (~/.kie) does not make the home directory a workspace.
	String home = KieSupervisor::get_kie_home().simplify_path();
	String dir = ProjectSettings::get_singleton()->globalize_path("res://").trim_suffix("/");
	String d = dir;
	while (!d.is_empty() && d != "/") {
		if ((DirAccess::exists(d.path_join(".kie")) && d.path_join(".kie") != home) || DirAccess::exists(d.path_join(".git")) || FileAccess::exists(d.path_join(".git"))) {
			return d;
		}
		String up = d.get_base_dir();
		if (up == d) {
			break;
		}
		d = up;
	}
	return dir;
}

String KieLabDock::_read_text(const String &p_path, int p_tail_lines) const {
	if (!FileAccess::exists(p_path)) {
		return String();
	}
	String text = FileAccess::get_file_as_string(p_path);
	if (p_tail_lines <= 0) {
		return text;
	}
	Vector<String> lines = text.split("\n", false);
	int from = MAX(0, lines.size() - p_tail_lines);
	return String("\n").join(lines.slice(from));
}

Array KieLabDock::_read_json_dir(const String &p_dir, const String &p_file_in_subdir) const {
	Array out;
	Ref<DirAccess> da = DirAccess::open(p_dir);
	if (da.is_null()) {
		return out;
	}
	PackedStringArray names = p_file_in_subdir.is_empty() ? da->get_files() : da->get_directories();
	names.sort();
	for (const String &name : names) {
		String path = p_file_in_subdir.is_empty() ? p_dir.path_join(name) : p_dir.path_join(name).path_join(p_file_in_subdir);
		if (!path.ends_with(".json") || !FileAccess::exists(path)) {
			continue;
		}
		JSON json;
		if (json.parse(FileAccess::get_file_as_string(path)) == OK && json.get_data().get_type() == Variant::DICTIONARY) {
			out.push_back(json.get_data());
		}
	}
	return out;
}

void KieLabDock::_fill_select(OptionButton *p_select, const String &p_dir) {
	String current = p_select->get_selected() >= 0 ? p_select->get_item_text(p_select->get_selected()) : String();
	p_select->clear();
	Ref<DirAccess> da = DirAccess::open(p_dir);
	if (da.is_null()) {
		return;
	}
	PackedStringArray files = da->get_files();
	files.sort();
	for (const String &f : files) {
		if (f.ends_with(".json")) {
			p_select->add_item(f.get_basename());
			if (f.get_basename() == current) {
				p_select->select(p_select->get_item_count() - 1);
			}
		}
	}
}

void KieLabDock::_refresh_all() {
	String ws = _workspace();
	_fill_select(scenario_select, ws.path_join(".kie/scenarios"));
	_fill_select(experiment_select, ws.path_join(".kie/experiments"));
	_refresh_tasks();
	_refresh_memory();
	_refresh_audit();
}

void KieLabDock::_refresh_tasks() {
	task_tree->clear();
	TreeItem *root = task_tree->create_item();
	Array tasks = _read_json_dir(_workspace().path_join(".kie/tasks"), "state.json");
	for (int i = tasks.size() - 1; i >= 0; i--) {
		Dictionary t = tasks[i];
		TreeItem *it = task_tree->create_item(root);
		it->set_text(0, String(t.get("task", "")).substr(0, 120));
		it->set_tooltip_text(0, t.get("task", ""));
		it->set_text(1, t.get("status", ""));
		it->set_text(2, t.get("branch", ""));
		it->set_text(3, itos(int(t.get("round", 0))));
	}
}

void KieLabDock::_refresh_memory() {
	memory_tree->clear();
	TreeItem *root = memory_tree->create_item();
	Array entries = _read_json_dir(_workspace().path_join(".kie/knowledge"));
	for (int i = 0; i < entries.size(); i++) {
		Dictionary e = entries[i];
		String status = e.get("status", "");
		if (status != "proposed" && !bool(e.get("locked", false))) {
			continue;
		}
		TreeItem *it = memory_tree->create_item(root);
		it->set_text(0, e.get("title", ""));
		it->set_tooltip_text(0, e.get("body", ""));
		it->set_text(1, e.get("kind", ""));
		it->set_text(2, bool(e.get("locked", false)) ? status + ", locked" : status);
		it->set_metadata(0, e.get("id", ""));
	}
}

void KieLabDock::_refresh_audit() {
	KieBridge *br = KieBridge::get_singleton();
	String ws = _workspace();
	String policy = FileAccess::exists(ws.path_join(".kie/policy.json")) ? ".kie/policy.json" : "default policy (no .kie/policy.json)";
	policy_label->set_text(vformat("Engine tool policy: %s. %s", policy, br && br->is_listening() ? vformat("%d call(s), %d denied, %d awaiting approval.", (int64_t)br->get_requests_served(), (int64_t)br->get_requests_denied(), br->get_pending_approvals()) : String("Bridge not listening.")));
	if (br && !br->get_audit_path().is_empty()) {
		audit_view->set_text(_read_text(br->get_audit_path(), 80));
		audit_view->set_caret_line(audit_view->get_line_count());
	}
}

bool KieLabDock::_run_cli(const String &p_label, const Vector<String> &p_args, TextEdit *p_target, const String &p_tag) {
	MutexLock lock(job_mutex);
	if (job_running) {
		job_status->set_text("Busy: " + job_label + ". Wait for it to finish.");
		return false;
	}
	if (worker.is_started()) {
		worker.wait_to_finish();
	}
	job_running = true;
	job_label = p_label;
	job_target = p_target;
	job_tag = p_tag;
	job_output = String();
	job_args.clear();
	// `node` is found through PATH (KieSupervisor::ensure_tool_path covers apps opened from Finder).
	job_args.push_back(KieSupervisor::get_kie_root().path_join("tools/kie/bin/kie.mjs"));
	for (const String &a : p_args) {
		job_args.push_back(a);
	}
	job_args.push_back("--root");
	job_args.push_back(_workspace());
	job_status->set_text("Running: " + p_label + " ...");
	for (Button *b : job_buttons) {
		b->set_disabled(true);
	}
	worker.start(&KieLabDock::_worker_main, this);
	return true;
}

void KieLabDock::_worker_main(void *p_self) {
	KieLabDock *self = static_cast<KieLabDock *>(p_self);
	List<String> args;
	{
		MutexLock lock(self->job_mutex);
		args = self->job_args;
	}
	String output;
	int exit_code = -1;
	Error err = OS::get_singleton()->execute("node", args, &output, &exit_code, true);
	{
		MutexLock lock(self->job_mutex);
		self->job_output = err == OK ? output : String("Could not start node (") + itos(err) + "). Is Node 22 installed?";
		self->job_exit = exit_code;
	}
	callable_mp(self, &KieLabDock::_job_done).call_deferred();
}

void KieLabDock::_job_done() {
	String output, label, tag;
	int code;
	TextEdit *target;
	{
		MutexLock lock(job_mutex);
		job_running = false;
		output = job_output;
		label = job_label;
		code = job_exit;
		target = job_target;
		tag = job_tag;
	}
	if (target) {
		target->set_text(output);
	}
	if (tag == "skills") {
		_fill_skills(output);
	} else if (tag == "chronos") {
		_fill_chronos(output);
	}
	job_status->set_text(vformat("%s: %s (exit %d).", label, code == 0 ? "done" : "failed", code));
	for (Button *b : job_buttons) {
		b->set_disabled(false);
	}
	_refresh_all();
	if (tag == "story" && code == 0) {
		// The last line is "REPORT: <file>". Only a page this project's report folder holds is opened.
		int at = output.rfind("REPORT: ");
		String file = at >= 0 ? output.substr(at + 8).get_slicec('\n', 0).strip_edges() : String();
		String reports = _workspace().path_join(".kie/reports").simplify_path() + "/";
		if (file.ends_with(".html") && file.simplify_path().begins_with(reports) && FileAccess::exists(file)) {
			OS::get_singleton()->shell_open("file://" + file.uri_encode().replace("%2F", "/"));
		}
	}
	if ((tag == "chronos-record" || tag == "story") && code == 0) {
		_refresh_chronos(); // The new timeline appears in the list.
	}
}

void KieLabDock::_on_sim_run() {
	if (scenario_select->get_selected() < 0) {
		job_status->set_text("No scenarios in .kie/scenarios.");
		return;
	}
	Vector<String> args;
	args.push_back("sim");
	args.push_back("run");
	args.push_back(scenario_select->get_item_text(scenario_select->get_selected()));
	_run_cli("simulation " + args[2], args, sim_output);
}

void KieLabDock::_on_lab_run() {
	if (experiment_select->get_selected() < 0) {
		job_status->set_text("No experiments in .kie/experiments.");
		return;
	}
	Vector<String> args;
	args.push_back("lab");
	args.push_back("run");
	args.push_back(experiment_select->get_item_text(experiment_select->get_selected()));
	_run_cli("experiment " + args[2], args, lab_output);
}

void KieLabDock::_on_memory_action(const String &p_action) {
	TreeItem *sel = memory_tree->get_selected();
	if (!sel) {
		job_status->set_text("Select a memory entry first.");
		return;
	}
	Vector<String> args;
	args.push_back("knowledge");
	args.push_back("edit");
	args.push_back(sel->get_metadata(0));
	if (p_action == "confirm") {
		args.push_back("--status");
		args.push_back("active");
	} else if (p_action == "reject") {
		args.push_back("--status");
		args.push_back("rejected");
	} else {
		args.push_back("--lock");
	}
	// A click in the editor is a person's action, so the CLI's default author ("person") is right.
	_run_cli("memory " + p_action, args, nullptr);
}
