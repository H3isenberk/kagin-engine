/**************************************************************************/
/*  kie_asset_catalog.cpp                                                 */
/**************************************************************************/

#include "kie_asset_catalog.h"

#include "kie_supervisor.h"

#include "core/config/project_settings.h"
#include "core/io/file_access.h"
#include "core/io/json.h"
#include "core/object/callable_mp.h"
#include "core/os/os.h"
#include "editor/docks/filesystem_dock.h"
#include "editor/editor_node.h"
#include "editor/file_system/editor_file_system.h"
#include "editor/inspector/editor_resource_preview.h"
#include "editor/themes/editor_scale.h"
#include "scene/gui/box_container.h"
#include "scene/gui/button.h"
#include "scene/gui/item_list.h"
#include "scene/gui/label.h"
#include "scene/gui/line_edit.h"
#include "scene/gui/option_button.h"

static const char *CATEGORY_NAMES[] = { "All", "Scenes", "Models", "Textures", "Audio", "Scripts", "Shaders", "Materials", "Other" };
enum { CAT_ALL, CAT_SCENES, CAT_MODELS, CAT_TEXTURES, CAT_AUDIO, CAT_SCRIPTS, CAT_SHADERS, CAT_MATERIALS, CAT_OTHER, CAT_MAX };

int KieAssetCatalog::_category_of(const String &p_type, const String &p_path) {
	String ext = p_path.get_extension().to_lower();
	if (ext == "glb" || ext == "gltf" || ext == "fbx" || ext == "obj" || ext == "blend" || ext == "dae" || p_type.contains("Mesh")) {
		return CAT_MODELS;
	}
	if (p_type == "PackedScene") {
		return CAT_SCENES;
	}
	if (p_type.contains("Texture") || p_type == "Image") {
		return CAT_TEXTURES;
	}
	if (p_type.begins_with("AudioStream")) {
		return CAT_AUDIO;
	}
	if (p_type.ends_with("Script")) {
		return CAT_SCRIPTS;
	}
	if (p_type.contains("Shader")) {
		return CAT_SHADERS;
	}
	if (p_type.ends_with("Material")) {
		return CAT_MATERIALS;
	}
	return CAT_OTHER;
}

KieAssetCatalog::KieAssetCatalog() {
	set_name("Assets");
	set_icon_name("ResourcePreloader");
	set_available_layouts(EditorDock::DOCK_LAYOUT_MAIN_SCREEN | EditorDock::DOCK_LAYOUT_FLOATING);
	set_default_slot(EditorDock::DOCK_SLOT_MAIN_SCREEN);

	VBoxContainer *vb = memnew(VBoxContainer);
	add_child(vb);
	HBoxContainer *bar = memnew(HBoxContainer);
	vb->add_child(bar);

	search = memnew(LineEdit);
	search->set_placeholder("Search assets by name or folder");
	search->set_clear_button_enabled(true);
	search->set_h_size_flags(Control::SIZE_EXPAND_FILL);
	search->connect(SceneStringName(text_changed), callable_mp(this, &KieAssetCatalog::_on_filter_changed));
	bar->add_child(search);

	category = memnew(OptionButton);
	for (int i = 0; i < CAT_MAX; i++) {
		category->add_item(CATEGORY_NAMES[i]);
	}
	category->connect(SceneStringName(item_selected), callable_mp(this, &KieAssetCatalog::_on_category_changed));
	bar->add_child(category);

	tag_filter = memnew(OptionButton);
	tag_filter->add_item("Any tag");
	tag_filter->set_tooltip_text("Tags come from the asset index (Classify). They are inferred from names and folders; no file is ever renamed or moved.");
	tag_filter->connect(SceneStringName(item_selected), callable_mp(this, &KieAssetCatalog::_on_category_changed));
	bar->add_child(tag_filter);

	classify_button = memnew(Button);
	classify_button->set_text("Classify");
	classify_button->set_tooltip_text("Runs `kie assets classify` on this project: a read-only index (tags, references, duplicates, LOD problems) written to KIE's home folder, never into the project.");
	classify_button->connect(SceneStringName(pressed), callable_mp(this, &KieAssetCatalog::_on_classify));
	bar->add_child(classify_button);

	count_label = memnew(Label);
	bar->add_child(count_label);

	list = memnew(ItemList);
	list->set_v_size_flags(Control::SIZE_EXPAND_FILL);
	list->set_icon_mode(ItemList::ICON_MODE_TOP);
	list->set_max_columns(0);
	list->set_same_column_width(true);
	list->set_fixed_column_width(110 * EDSCALE);
	list->set_fixed_icon_size(Size2i(64, 64) * EDSCALE);
	list->set_max_text_lines(2);
	list->set_text_overrun_behavior(TextServer::OVERRUN_TRIM_ELLIPSIS);
	list->connect("item_activated", callable_mp(this, &KieAssetCatalog::_on_item_activated));
	vb->add_child(list);
}

void KieAssetCatalog::_notification(int p_what) {
	switch (p_what) {
		case NOTIFICATION_READY: {
			EditorFileSystem::get_singleton()->connect("filesystem_changed", callable_mp(this, &KieAssetCatalog::_on_filesystem_changed));
		} break;
		case NOTIFICATION_VISIBILITY_CHANGED: {
			// Nothing is scanned or previewed while the tab is hidden.
			if (is_inside_tree() && is_visible_in_tree() && dirty) {
				_rescan();
			}
			set_process(is_inside_tree() && is_visible_in_tree());
		} break;
		case NOTIFICATION_PROCESS: {
			// Thumbnails are requested a few per frame, in list order, so a large project never
			// floods the preview queue and the editor stays responsive.
			int total = list->get_item_count();
			for (int i = 0; i < PREVIEWS_PER_FRAME && next_preview < total; i++, next_preview++) {
				String path = list->get_item_metadata(next_preview);
				EditorResourcePreview::get_singleton()->queue_resource_preview(path, callable_mp(this, &KieAssetCatalog::_on_preview).bind(generation));
			}
			if (next_preview >= total) {
				set_process(false);
			}
		} break;
	}
}

void KieAssetCatalog::_on_filesystem_changed() {
	dirty = true;
	if (is_inside_tree() && is_visible_in_tree()) {
		_rescan();
	}
}

void KieAssetCatalog::_collect(EditorFileSystemDirectory *p_dir) {
	if (!p_dir) {
		return;
	}
	for (int i = 0; i < p_dir->get_subdir_count(); i++) {
		_collect(p_dir->get_subdir(i));
	}
	for (int i = 0; i < p_dir->get_file_count(); i++) {
		Entry e;
		e.path = p_dir->get_file_path(i);
		e.type = p_dir->get_file_type(i);
		if (e.type.is_empty() || e.type == "TextFile" || e.path.begins_with("res://addons/")) {
			continue;
		}
		e.category = _category_of(e.type, e.path);
		entries.push_back(e);
	}
}

KieAssetCatalog::~KieAssetCatalog() {
	if (classify_thread.is_started()) {
		classify_thread.wait_to_finish();
	}
}

String KieAssetCatalog::_index_path() const {
	// Same rule as the CLI's default: <KIE home>/asset-index/<folder name>-<first 8 hex of sha256(path)>.json
	String root = ProjectSettings::get_singleton()->globalize_path("res://").trim_suffix("/");
	return KieSupervisor::get_kie_home().path_join("asset-index").path_join(root.get_file() + "-" + root.sha256_text().substr(0, 8) + ".json");
}

void KieAssetCatalog::_load_index() {
	meta.clear();
	String selected = tag_filter->get_selected() > 0 ? tag_filter->get_item_text(tag_filter->get_selected()) : String();
	tag_filter->clear();
	tag_filter->add_item("Any tag");
	String path = _index_path();
	if (!FileAccess::exists(path)) {
		return;
	}
	JSON json;
	if (json.parse(FileAccess::get_file_as_string(path)) != OK || json.get_data().get_type() != Variant::DICTIONARY) {
		return;
	}
	Array assets = Dictionary(json.get_data()).get("assets", Array());
	HashMap<String, int> tag_counts;
	int dup = 0, unref = 0, flagged = 0;
	for (int i = 0; i < assets.size(); i++) {
		Dictionary a = assets[i];
		if (a.get("res_path", Variant()).get_type() != Variant::STRING) {
			continue;
		}
		Meta m;
		m.tags = a.get("tags_inferred", PackedStringArray());
		m.reference = a.get("reference", "");
		m.duplicate = a.has("duplicate_of");
		m.signals = a.get("signals", PackedStringArray());
		for (const String &t : m.tags) {
			tag_counts[t]++;
		}
		dup += m.duplicate ? 1 : 0;
		unref += m.reference == "none" ? 1 : 0;
		flagged += m.signals.is_empty() ? 0 : 1;
		meta[a["res_path"]] = m;
	}
	PackedStringArray names;
	for (const KeyValue<String, int> &kv : tag_counts) {
		names.push_back(kv.key);
	}
	names.sort();
	for (const String &n : names) {
		tag_filter->add_item(n);
	}
	tag_filter->add_item("untagged");
	tag_filter->add_item(vformat("duplicate (%d)", dup));
	tag_filter->add_item(vformat("no reference (%d)", unref));
	tag_filter->add_item(vformat("quality signal (%d)", flagged));
	for (int i = 1; i < tag_filter->get_item_count(); i++) {
		if (tag_filter->get_item_text(i).get_slice(" (", 0) == selected.get_slice(" (", 0)) {
			tag_filter->select(i);
		}
	}
}

void KieAssetCatalog::_on_classify() {
	if (classify_thread.is_started()) {
		classify_thread.wait_to_finish();
	}
	classify_dir = ProjectSettings::get_singleton()->globalize_path("res://").trim_suffix("/");
	classify_out = _index_path();
	classify_button->set_disabled(true);
	count_label->set_text("Classifying...");
	classify_thread.start(&KieAssetCatalog::_classify_main, this);
}

void KieAssetCatalog::_classify_main(void *p_self) {
	KieAssetCatalog *self = static_cast<KieAssetCatalog *>(p_self);
	List<String> args;
	args.push_back(KieSupervisor::get_kie_root().path_join("tools/kie/bin/kie.mjs"));
	args.push_back("assets");
	args.push_back("classify");
	args.push_back(self->classify_dir);
	args.push_back("--out");
	args.push_back(self->classify_out);
	String output;
	int code = -1;
	OS::get_singleton()->execute("node", args, &output, &code, true);
	callable_mp(self, &KieAssetCatalog::_classify_done).call_deferred(code);
}

void KieAssetCatalog::_classify_done(int p_exit) {
	classify_button->set_disabled(false);
	if (p_exit != 0) {
		count_label->set_text(vformat("Classify failed (exit %d)", p_exit));
		return;
	}
	_rescan();
}

void KieAssetCatalog::_rescan() {
	dirty = false;
	_load_index();
	entries.clear();
	_collect(EditorFileSystem::get_singleton()->get_filesystem());
	_fill();
}

void KieAssetCatalog::_fill() {
	generation++;
	next_preview = 0;
	item_by_path.clear();
	list->clear();
	String query = search->get_text().strip_edges().to_lower();
	int wanted = category->get_selected();
	String tag = tag_filter->get_selected() > 0 ? tag_filter->get_item_text(tag_filter->get_selected()).get_slice(" (", 0) : String();
	int matches = 0;
	for (const Entry &e : entries) {
		if (wanted > CAT_ALL && e.category != wanted) {
			continue;
		}
		if (!query.is_empty() && !e.path.to_lower().contains(query)) {
			continue;
		}
		const Meta *m = meta.getptr(e.path);
		if (!tag.is_empty()) {
			if (!m) {
				continue;
			}
			bool ok = tag == "untagged" ? m->tags.is_empty() : tag == "duplicate" ? m->duplicate : tag == "no reference" ? m->reference == "none" : tag == "quality signal" ? !m->signals.is_empty() : m->tags.has(tag);
			if (!ok) {
				continue;
			}
		}
		matches++;
		if (list->get_item_count() >= MAX_ITEMS) {
			continue;
		}
		int idx = list->add_item(e.path.get_file(), EditorNode::get_singleton()->get_class_icon(e.type, "Object"));
		list->set_item_metadata(idx, e.path);
		String tip = e.path + "\n" + e.type + ", " + CATEGORY_NAMES[e.category];
		if (m) {
			tip += "\nTags (inferred): " + (m->tags.is_empty() ? String("none") : String(", ").join(m->tags));
			tip += "\nReference: " + m->reference + (m->duplicate ? ", exact duplicate exists" : "");
			for (const String &sg : m->signals) {
				tip += "\n! " + sg;
			}
			if (m->duplicate || !m->signals.is_empty()) {
				list->set_item_custom_fg_color(idx, Color(1.0, 0.75, 0.3));
			}
		}
		list->set_item_tooltip(idx, tip);
		item_by_path[e.path] = idx;
	}
	if (matches > MAX_ITEMS) {
		count_label->set_text(vformat("%d of %d shown, narrow the search", MAX_ITEMS, matches));
	} else {
		count_label->set_text(vformat("%d of %d assets", matches, entries.size()));
	}
	set_process(is_inside_tree() && is_visible_in_tree());
}

void KieAssetCatalog::_on_filter_changed(const String &p_text) {
	_fill();
}

void KieAssetCatalog::_on_category_changed(int p_index) {
	_fill();
}

void KieAssetCatalog::_on_preview(const String &p_path, const Ref<Texture2D> &p_preview, const Ref<Texture2D> &p_small, int p_generation) {
	if (p_generation != generation || p_preview.is_null()) {
		return;
	}
	HashMap<String, int>::Iterator it = item_by_path.find(p_path);
	if (it && it->value < list->get_item_count()) {
		list->set_item_icon(it->value, p_preview);
	}
}

void KieAssetCatalog::_on_item_activated(int p_index) {
	String path = list->get_item_metadata(p_index);
	if (FileSystemDock::get_singleton()) {
		FileSystemDock::get_singleton()->navigate_to_path(path);
	}
	EditorNode::get_singleton()->load_scene_or_resource(path);
}
