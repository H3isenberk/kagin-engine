/**************************************************************************/
/*  kie_asset_catalog.h                                                   */
/*  Kagin Engine: the open project's assets as a catalog.                 */
/*                                                                        */
/*  A main-screen tab: thumbnails from the editor's own preview cache,    */
/*  a category filter and a search field. Read-only browsing; a double    */
/*  click opens the asset and shows it in the FileSystem dock.            */
/**************************************************************************/

#pragma once

#include "core/os/thread.h"
#include "editor/docks/editor_dock.h"

class Button;
class ItemList;
class Label;
class LineEdit;
class OptionButton;
class EditorFileSystemDirectory;

class KieAssetCatalog : public EditorDock {
	GDCLASS(KieAssetCatalog, EditorDock);

	struct Entry {
		String path;
		String type;
		int category = 0;
	};

	// From the read-only asset index (`kie assets classify`), keyed by res:// path.
	struct Meta {
		PackedStringArray tags;
		String reference;
		bool duplicate = false;
		PackedStringArray signals;
	};
	HashMap<String, Meta> meta;
	OptionButton *tag_filter = nullptr;
	Button *classify_button = nullptr;
	Thread classify_thread;
	String classify_dir;
	String classify_out;

	String _index_path() const;
	void _load_index();
	void _on_classify();
	static void _classify_main(void *p_self);
	void _classify_done(int p_exit);

	LineEdit *search = nullptr;
	OptionButton *category = nullptr;
	Label *count_label = nullptr;
	ItemList *list = nullptr;

	Vector<Entry> entries;
	HashMap<String, int> item_by_path; // Items of the list as filled last.
	bool dirty = true;
	int generation = 0; // Thumbnails that arrive for an older fill are dropped.
	int next_preview = 0;

	static constexpr int MAX_ITEMS = 1500;
	static constexpr int PREVIEWS_PER_FRAME = 8;

	static int _category_of(const String &p_type, const String &p_path);
	void _collect(EditorFileSystemDirectory *p_dir);
	void _rescan();
	void _fill();
	void _on_filesystem_changed();
	void _on_filter_changed(const String &p_text = String());
	void _on_category_changed(int p_index);
	void _on_item_activated(int p_index);
	void _on_preview(const String &p_path, const Ref<Texture2D> &p_preview, const Ref<Texture2D> &p_small, int p_generation);

protected:
	void _notification(int p_what);

public:
	KieAssetCatalog();
	~KieAssetCatalog();
};
