/**************************************************************************/
/*  kie_lab_dock.h                                                        */
/*  Kagin Engine: Simulation Lab, tasks, memory review and                */
/*  audit panels. A thin UI over the `kie` CLI and the files it writes;   */
/*  every action here is one a person could run in a terminal.            */
/**************************************************************************/

#pragma once

#include "core/os/mutex.h"
#include "core/os/thread.h"
#include "editor/docks/editor_dock.h"

class Button;
class Label;
class LineEdit;
class OptionButton;
class SpinBox;
class TabContainer;
class TextEdit;
class Tree;

class KieLabDock : public EditorDock {
	GDCLASS(KieLabDock, EditorDock);

	TabContainer *tabs = nullptr;

	// Simulations
	OptionButton *scenario_select = nullptr;
	Button *sim_run_button = nullptr;
	TextEdit *sim_output = nullptr;

	// Experiments
	OptionButton *experiment_select = nullptr;
	Button *lab_run_button = nullptr;
	TextEdit *lab_output = nullptr;

	// Tasks
	Tree *task_tree = nullptr;

	// Memory review
	Tree *memory_tree = nullptr;
	Button *confirm_button = nullptr;
	Button *reject_button = nullptr;
	Button *lock_button = nullptr;

	// Audit
	TextEdit *audit_view = nullptr;
	Label *policy_label = nullptr;

	// Context (Context Compiler, Token Observatory)
	LineEdit *context_task = nullptr;
	SpinBox *context_budget = nullptr;
	TextEdit *context_output = nullptr;

	// Health (Immune System, Engineering Constitution, doctor)
	TextEdit *health_output = nullptr;
	bool health_loaded = false;

	// Skills
	Tree *skill_tree = nullptr;
	Label *skill_note = nullptr;
	bool skills_loaded = false;

	// Chronos (time-travel timelines)
	Tree *chronos_tree = nullptr;
	SpinBox *chronos_seed = nullptr;
	SpinBox *chronos_ticks = nullptr;
	LineEdit *chronos_break = nullptr;
	TextEdit *chronos_output = nullptr;
	bool chronos_loaded = false;

	Label *job_status = nullptr;
	Vector<Button *> job_buttons; // Disabled while a CLI job runs.

	Thread worker;
	Mutex job_mutex;
	bool job_running = false;
	String job_label;
	String job_output;
	int job_exit = 0;
	TextEdit *job_target = nullptr;
	String job_tag; // What to do with the output besides showing it ("skills": fill the tree).
	List<String> job_args;

	String _workspace() const;
	String _read_text(const String &p_path, int p_tail_lines = 0) const;
	Array _read_json_dir(const String &p_dir, const String &p_file_in_subdir = String()) const;
	void _fill_select(OptionButton *p_select, const String &p_dir);
	bool _run_cli(const String &p_label, const Vector<String> &p_args, TextEdit *p_target, const String &p_tag = String());
	Button *_add_job_button(Control *p_parent, const String &p_text, const String &p_tooltip, const Callable &p_pressed);
	void _on_tab_changed(int p_tab);
	void _on_context_compile(const String &p_text = String());
	void _on_cli_button(const String &p_label, const PackedStringArray &p_args, TextEdit *p_target);
	void _refresh_skills();
	void _fill_skills(const String &p_json);
	void _refresh_chronos();
	void _fill_chronos(const String &p_json);
	void _on_chronos_record(const String &p_text = String());
	void _on_chronos_inspect();
	void _on_chronos_explain();
	static String _shell_safe(const String &p_text);
	static void _worker_main(void *p_self);
	void _job_done();

	void _refresh_all();
	void _refresh_tasks();
	void _refresh_memory();
	void _refresh_audit();
	void _on_sim_run();
	void _on_lab_run();
	void _on_memory_action(const String &p_action);

protected:
	void _notification(int p_what);

public:
	KieLabDock();
	~KieLabDock();
};
