// KIE GDExtension sync lab: a dependency-free GDExtension (C interface header only, no godot-cpp)
// that owns an SoA simulation in C++ and hands instance transforms to Godot's RenderingServer
// MultiMesh through three paths, timing each and reading the result back from Godot.
//
// Nothing is registered with ClassDB. The extension registers main loop callbacks: every process
// frame it steps the simulation and runs the hand-off paths on the main thread, then prints one
// JSON line (prefixed by "KIE_GDEXT_SYNC ") and asks the SceneTree to quit.
//
// Paths (each writes its own MultiMesh, same instance count and format):
//   per_instance           RenderingServer.multimesh_instance_set_transform once per entity
//   bulk_new_array         a new PackedFloat32Array filled in C++, one multimesh_set_buffer call
//   bulk_persistent_dirty  one PackedFloat32Array kept across frames; only entities that moved
//                          this frame are rewritten, then one multimesh_set_buffer call
//
// Configuration comes from environment variables (all optional):
//   KIE_GDEXT_ENTITIES  comma list, default "1000,10000,100000" (each 1..2,000,000)
//   KIE_GDEXT_FRAMES    frames per size, default 60 (1..10,000)
//   KIE_GDEXT_SEED      default 1
//   KIE_GDEXT_AWAKE_PCT percent of entities that move per frame, default 10 (0..100)
//
// Godot memory (PackedFloat32Array, RIDs) is only touched through the interface. All Godot
// objects are released before quitting; C++ memory is released at deinitialization.

#include "gdext_sync_sim.h"
#include "include/gdextension_interface.h"

#include <algorithm>
#include <chrono>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

using namespace kie_gdext;

namespace {

// Hashes from `godot --dump-extension-api` (4.8). A wrong hash makes the lookup return null,
// which is reported as an error instead of crashing.
constexpr GDExtensionInt H_MULTIMESH_CREATE = 529393457;
constexpr GDExtensionInt H_MULTIMESH_ALLOCATE_DATA = 557240154;
constexpr GDExtensionInt H_MULTIMESH_INSTANCE_SET_TRANSFORM = 675327471;
constexpr GDExtensionInt H_MULTIMESH_INSTANCE_GET_TRANSFORM = 1050775521;
constexpr GDExtensionInt H_MULTIMESH_SET_BUFFER = 2960552364;
constexpr GDExtensionInt H_MULTIMESH_GET_BUFFER = 3964669176;
constexpr GDExtensionInt H_FREE_RID = 2722037293;
constexpr GDExtensionInt H_ENGINE_GET_MAIN_LOOP = 1016888095;
constexpr GDExtensionInt H_SCENE_TREE_QUIT = 1995695955;
constexpr GDExtensionInt H_PFA_RESIZE = 848867239;
constexpr GDExtensionInt H_PFA_SIZE = 3173160232;
constexpr int64_t MULTIMESH_TRANSFORM_3D = 1;

struct StringNameBox { alignas(8) uint8_t data[8]; };
struct PackedF32Box { alignas(8) uint8_t data[16]; };

struct Api {
	GDExtensionInterfaceClassdbGetMethodBind classdb_get_method_bind = nullptr;
	GDExtensionInterfaceGlobalGetSingleton global_get_singleton = nullptr;
	GDExtensionInterfaceObjectMethodBindPtrcall ptrcall = nullptr;
	GDExtensionInterfaceVariantGetPtrConstructor get_ctor = nullptr;
	GDExtensionInterfaceVariantGetPtrDestructor get_dtor = nullptr;
	GDExtensionInterfaceVariantGetPtrBuiltinMethod get_builtin = nullptr;
	GDExtensionInterfaceStringNameNewWithLatin1Chars sn_new = nullptr;
	GDExtensionInterfacePackedFloat32ArrayOperatorIndex pfa_index = nullptr;
	GDExtensionInterfacePackedFloat32ArrayOperatorIndexConst pfa_index_const = nullptr;
	GDExtensionInterfaceRegisterMainLoopCallbacks register_main_loop = nullptr;

	GDExtensionPtrConstructor pfa_ctor = nullptr;
	GDExtensionPtrDestructor pfa_dtor = nullptr;
	GDExtensionPtrDestructor sn_dtor = nullptr;
	GDExtensionPtrBuiltInMethod pfa_resize = nullptr;
	GDExtensionPtrBuiltInMethod pfa_size = nullptr;

	GDExtensionObjectPtr rs = nullptr;
	GDExtensionMethodBindPtr mm_create = nullptr, mm_alloc = nullptr, mm_set_xform = nullptr,
							 mm_get_xform = nullptr, mm_set_buffer = nullptr, mm_get_buffer = nullptr,
							 free_rid = nullptr, get_main_loop = nullptr, tree_quit = nullptr;
	GDExtensionObjectPtr engine = nullptr;
};

Api api;
GDExtensionClassLibraryPtr g_library = nullptr;
std::string g_error;

struct Samples {
	std::vector<double> us;
	double median() {
		if (us.empty()) return 0;
		std::vector<double> v = us;
		std::sort(v.begin(), v.end());
		return v[v.size() / 2];
	}
	double min() { return us.empty() ? 0 : *std::min_element(us.begin(), us.end()); }
};

struct SizeRun {
	size_t n = 0;
	Sim sim;
	uint64_t rid[3] = { 0, 0, 0 };
	PackedF32Box persistent;
	bool persistent_live = false;
	const float *persistent_ptr = nullptr;
	uint64_t persistent_ptr_changes = 0;
	Samples t[3];
	uint64_t dirty_total = 0;
	std::vector<float> ref;
	uint64_t frames_verified_bulk = 0, frames_mismatch_bulk = 0, frames_mismatch_persistent = 0;
	int64_t per_instance_readback_size = -1;
	bool per_instance_readback_match = false;
	bool per_instance_get_transform_match = false;
	bool per_instance_args_match_cxx = false;
	std::string checksum;
};

struct Config {
	std::vector<size_t> sizes;
	int frames = 60;
	uint64_t seed = 1;
	uint32_t awake_pct = 10;
};

Config cfg;
std::vector<std::string> g_results;
SizeRun *g_run = nullptr;
size_t g_size_idx = 0;
int g_frame = 0;
bool g_done = false;
bool g_ok = true;

double now_us() {
	using namespace std::chrono;
	return duration<double, std::micro>(steady_clock::now().time_since_epoch()).count();
}

double n_bytes(size_t n, double row) { return (double)n * row; }

void sn_make(StringNameBox &b, const char *s) { api.sn_new(&b, s, 0); }

GDExtensionMethodBindPtr bind(const char *cls, const char *method, GDExtensionInt hash) {
	StringNameBox c, m;
	sn_make(c, cls);
	sn_make(m, method);
	GDExtensionMethodBindPtr r = api.classdb_get_method_bind(&c, &m, hash);
	api.sn_dtor(&c);
	api.sn_dtor(&m);
	if (!r && g_error.empty()) g_error = std::string("method bind not found: ") + cls + "." + method;
	return r;
}

GDExtensionObjectPtr singleton(const char *name) {
	StringNameBox n;
	sn_make(n, name);
	GDExtensionObjectPtr o = api.global_get_singleton(&n);
	api.sn_dtor(&n);
	if (!o && g_error.empty()) g_error = std::string("singleton not found: ") + name;
	return o;
}

GDExtensionPtrBuiltInMethod builtin(GDExtensionVariantType type, const char *method, GDExtensionInt hash) {
	StringNameBox m;
	sn_make(m, method);
	GDExtensionPtrBuiltInMethod r = api.get_builtin(type, &m, hash);
	api.sn_dtor(&m);
	if (!r && g_error.empty()) g_error = std::string("builtin method not found: ") + method;
	return r;
}

void pfa_new(PackedF32Box &a) { api.pfa_ctor(&a, nullptr); }
void pfa_free(PackedF32Box &a) { api.pfa_dtor(&a); }
void pfa_resize(PackedF32Box &a, int64_t n) {
	GDExtensionConstTypePtr args[1] = { &n };
	int64_t err = 0;
	api.pfa_resize(&a, args, &err, 1);
}
int64_t pfa_size(PackedF32Box &a) {
	int64_t r = 0;
	api.pfa_size(&a, nullptr, &r, 0);
	return r;
}

uint64_t rs_multimesh_create(size_t n) {
	uint64_t rid = 0;
	api.ptrcall(api.mm_create, api.rs, nullptr, &rid);
	int64_t count = (int64_t)n, fmt = MULTIMESH_TRANSFORM_3D;
	uint8_t no = 0;
	GDExtensionConstTypePtr args[6] = { &rid, &count, &fmt, &no, &no, &no };
	api.ptrcall(api.mm_alloc, api.rs, args, nullptr);
	return rid;
}

void rs_free(uint64_t rid) {
	GDExtensionConstTypePtr args[1] = { &rid };
	api.ptrcall(api.free_rid, api.rs, args, nullptr);
}

void rs_set_buffer(uint64_t rid, PackedF32Box &a) {
	GDExtensionConstTypePtr args[2] = { &rid, &a };
	api.ptrcall(api.mm_set_buffer, api.rs, args, nullptr);
}

// Returns a fresh array owned by the caller (must be pfa_free'd).
void rs_get_buffer(uint64_t rid, PackedF32Box &out) {
	pfa_new(out);
	GDExtensionConstTypePtr args[1] = { &rid };
	api.ptrcall(api.mm_get_buffer, api.rs, args, &out);
}

void start_size() {
	g_run = new SizeRun();
	SizeRun &r = *g_run;
	r.n = cfg.sizes[g_size_idx];
	r.sim.init(r.n, cfg.seed, cfg.awake_pct);
	for (int p = 0; p < 3; p++) r.rid[p] = rs_multimesh_create(r.n);
	pfa_new(r.persistent);
	r.persistent_live = true;
	pfa_resize(r.persistent, (int64_t)r.n * kFloatsPerInstance);
	float *dst = api.pfa_index(&r.persistent, 0);
	r.sim.fill_all(dst); // initial full write, not timed
	r.persistent_ptr = dst;
	r.ref.resize(r.n * kFloatsPerInstance);
	for (int p = 0; p < 3; p++) r.t[p].us.reserve(cfg.frames);
}

void release_godot(SizeRun &r) {
	for (int p = 0; p < 3; p++) {
		if (r.rid[p]) rs_free(r.rid[p]);
		r.rid[p] = 0;
	}
	if (r.persistent_live) pfa_free(r.persistent);
	r.persistent_live = false;
}

bool compare_readback(uint64_t rid, const std::vector<float> &ref, int64_t *size_out) {
	PackedF32Box got;
	rs_get_buffer(rid, got);
	int64_t sz = pfa_size(got);
	if (size_out) *size_out = sz;
	bool match = sz == (int64_t)ref.size() &&
			(sz == 0 || std::memcmp(api.pfa_index_const(&got, 0), ref.data(), ref.size() * sizeof(float)) == 0);
	pfa_free(got);
	return match;
}

void run_frame() {
	SizeRun &r = *g_run;
	r.sim.step();
	r.dirty_total += r.sim.dirty.size();
	const size_t n = r.n;

	// a) per-instance calls.
	{
		const double t0 = now_us();
		float x[12];
		int64_t idx = 0;
		GDExtensionConstTypePtr args[3] = { &r.rid[0], &idx, x };
		for (size_t i = 0; i < n; i++) {
			r.sim.xform(i, x);
			idx = (int64_t)i;
			api.ptrcall(api.mm_set_xform, api.rs, args, nullptr);
		}
		r.t[0].us.push_back(now_us() - t0);
	}
	// b) new PackedFloat32Array each frame, one call.
	{
		const double t0 = now_us();
		PackedF32Box a;
		pfa_new(a);
		pfa_resize(a, (int64_t)n * kFloatsPerInstance);
		r.sim.fill_all(api.pfa_index(&a, 0));
		rs_set_buffer(r.rid[1], a);
		pfa_free(a);
		r.t[1].us.push_back(now_us() - t0);
	}
	// c) persistent array, dirty entries only, one call.
	{
		const double t0 = now_us();
		float *dst = api.pfa_index(&r.persistent, 0); // copy-on-write would show as a pointer change
		r.sim.fill_dirty(dst);
		rs_set_buffer(r.rid[2], r.persistent);
		r.t[2].us.push_back(now_us() - t0);
		if (dst != r.persistent_ptr) r.persistent_ptr_changes++;
		r.persistent_ptr = dst;
	}

	// Verification, not timed: the reference is built straight from the SoA state.
	r.sim.fill_all(r.ref.data());
	r.frames_verified_bulk++;
	if (!compare_readback(r.rid[1], r.ref, nullptr)) r.frames_mismatch_bulk++;
	if (!compare_readback(r.rid[2], r.ref, nullptr)) r.frames_mismatch_persistent++;
}

std::string fmt(const char *f, ...) __attribute__((format(printf, 1, 2)));
std::string fmt(const char *f, ...) {
	char buf[4096];
	va_list ap;
	va_start(ap, f);
	vsnprintf(buf, sizeof(buf), f, ap);
	va_end(ap);
	return buf;
}

void finish_size() {
	SizeRun &r = *g_run;
	// Per-instance read-back: the whole buffer, then one instance through instance_get_transform.
	r.per_instance_readback_match = compare_readback(r.rid[0], r.ref, &r.per_instance_readback_size);
	{
		uint64_t rid = r.rid[0];
		int64_t idx = (int64_t)(r.n / 2);
		float got[12] = { 0 }, want[12];
		GDExtensionConstTypePtr args[2] = { &rid, &idx };
		api.ptrcall(api.mm_get_xform, api.rs, args, got);
		r.sim.xform((size_t)idx, want);
		r.per_instance_get_transform_match = std::memcmp(got, want, sizeof(got)) == 0;
	}
	// The dummy renderer drops per-instance transforms, so check on the C++ side that the
	// Transform3D arguments that path passes map exactly onto the bulk buffer layout.
	{
		bool same = true;
		float x[12], rowv[12];
		for (size_t i = 0; i < r.n && same; i++) {
			r.sim.xform(i, x);
			Sim::xform_to_row(x, rowv);
			same = std::memcmp(rowv, &r.ref[i * kFloatsPerInstance], sizeof(rowv)) == 0;
		}
		r.per_instance_args_match_cxx = same;
		if (!same) g_ok = false;
	}
	char hex[17];
	snprintf(hex, sizeof(hex), "%016llx", (unsigned long long)fnv1a(r.ref.data(), r.ref.size()));
	r.checksum = hex;

	const double frames = (double)cfg.frames;
	const double dirty_avg = r.dirty_total / frames;
	const double row = kFloatsPerInstance * sizeof(float);
	const bool bulk_ok = r.frames_mismatch_bulk == 0 && r.frames_mismatch_persistent == 0;
	if (!bulk_ok) g_ok = false;

	std::string s = fmt("{\"entities\":%zu,\"frames\":%d,\"dirty_avg\":%.1f,\"checksum_final\":\"%s\",\"paths\":{", r.n, cfg.frames, dirty_avg, r.checksum.c_str());
	s += fmt("\"per_instance\":{\"calls_per_frame\":%zu,\"us_median\":%.1f,\"us_min\":%.1f,"
			 "\"cxx_bytes_written_per_frame\":%.0f,\"godot_copy_bytes_per_frame_dummy\":0,\"allocations_by_extension_per_frame\":0,"
			 "\"copy_note\":\"each call passes a 48-byte Transform3D by pointer; the dummy renderer discards it, a real renderer writes 48 bytes into its instance cache per call\","
			 "\"readback_buffer_size\":%lld,\"readback_matches\":%s,\"instance_get_transform_matches\":%s,\"args_match_buffer_layout_cxx_only\":%s},",
			r.n, r.t[0].median(), r.t[0].min(), n_bytes(r.n, row), (long long)r.per_instance_readback_size,
			r.per_instance_readback_match ? "true" : "false", r.per_instance_get_transform_match ? "true" : "false",
			r.per_instance_args_match_cxx ? "true" : "false");
	s += fmt("\"bulk_new_array\":{\"calls_per_frame\":1,\"us_median\":%.1f,\"us_min\":%.1f,"
			 "\"cxx_bytes_written_per_frame\":%.0f,\"godot_copy_bytes_per_frame_dummy\":%.0f,\"allocations_by_extension_per_frame\":1,"
			 "\"copy_note\":\"one copy inside Godot (set_buffer memcpy into the server's storage); a real renderer also uploads to the GPU\","
			 "\"frames_readback_mismatch\":%llu},",
			r.t[1].median(), r.t[1].min(), n_bytes(r.n, row), n_bytes(r.n, row), (unsigned long long)r.frames_mismatch_bulk);
	s += fmt("\"bulk_persistent_dirty\":{\"calls_per_frame\":1,\"us_median\":%.1f,\"us_min\":%.1f,"
			 "\"cxx_bytes_written_per_frame\":%.0f,\"godot_copy_bytes_per_frame_dummy\":%.0f,\"allocations_by_extension_per_frame\":0,"
			 "\"buffer_pointer_changes\":%llu,"
			 "\"copy_note\":\"only moved entities are rewritten in C++, but set_buffer has no range form, so Godot still copies the whole buffer (one copy)\","
			 "\"frames_readback_mismatch\":%llu}}}",
			r.t[2].median(), r.t[2].min(), dirty_avg * row, n_bytes(r.n, row), (unsigned long long)r.persistent_ptr_changes,
			(unsigned long long)r.frames_mismatch_persistent);
	g_results.push_back(s);

	release_godot(r);
	delete g_run;
	g_run = nullptr;
}

void quit(int code) {
	if (!api.engine || !api.get_main_loop || !api.tree_quit) return;
	GDExtensionObjectPtr tree = nullptr;
	api.ptrcall(api.get_main_loop, api.engine, nullptr, &tree);
	if (!tree) return;
	int64_t c = code;
	GDExtensionConstTypePtr args[1] = { &c };
	api.ptrcall(api.tree_quit, tree, args, nullptr);
}

void emit_and_quit() {
	std::string s = "{\"kie_gdext_sync\":1";
	s += fmt(",\"ok\":%s", (g_ok && g_error.empty()) ? "true" : "false");
	if (!g_error.empty()) s += ",\"error\":\"" + g_error + "\"";
	s += fmt(",\"seed\":%llu,\"awake_pct\":%u,\"frames\":%d", (unsigned long long)cfg.seed, cfg.awake_pct, cfg.frames);
	s += ",\"renderer_note\":\"headless runs use the dummy rendering server: timings exclude any GPU upload; per-instance calls are no-ops there and cannot be read back\"";
	s += ",\"results\":[";
	for (size_t i = 0; i < g_results.size(); i++) s += (i ? "," : "") + g_results[i];
	s += "]}";
	printf("KIE_GDEXT_SYNC %s\n", s.c_str());
	fflush(stdout);
	quit((g_ok && g_error.empty()) ? 0 : 1);
}

bool parse_config() {
	const char *e = getenv("KIE_GDEXT_ENTITIES");
	std::string list = e ? e : "1000,10000,100000";
	size_t pos = 0;
	while (pos <= list.size()) {
		size_t comma = list.find(',', pos);
		std::string item = list.substr(pos, comma == std::string::npos ? std::string::npos : comma - pos);
		char *end = nullptr;
		long long v = strtoll(item.c_str(), &end, 10);
		if (item.empty() || *end != '\0' || v < 1 || v > 2000000) {
			g_error = "KIE_GDEXT_ENTITIES: integers 1..2000000";
			return false;
		}
		cfg.sizes.push_back((size_t)v);
		if (comma == std::string::npos) break;
		pos = comma + 1;
	}
	if (const char *f = getenv("KIE_GDEXT_FRAMES")) cfg.frames = atoi(f);
	if (cfg.frames < 1 || cfg.frames > 10000) {
		g_error = "KIE_GDEXT_FRAMES: 1..10000";
		return false;
	}
	if (const char *s = getenv("KIE_GDEXT_SEED")) cfg.seed = strtoull(s, nullptr, 10);
	if (const char *a = getenv("KIE_GDEXT_AWAKE_PCT")) cfg.awake_pct = (uint32_t)atoi(a);
	if (cfg.awake_pct > 100) {
		g_error = "KIE_GDEXT_AWAKE_PCT: 0..100";
		return false;
	}
	return true;
}

void on_startup() {
	if (!g_error.empty()) return;
	api.rs = singleton("RenderingServer");
	api.engine = singleton("Engine");
	api.mm_create = bind("RenderingServer", "multimesh_create", H_MULTIMESH_CREATE);
	api.mm_alloc = bind("RenderingServer", "multimesh_allocate_data", H_MULTIMESH_ALLOCATE_DATA);
	api.mm_set_xform = bind("RenderingServer", "multimesh_instance_set_transform", H_MULTIMESH_INSTANCE_SET_TRANSFORM);
	api.mm_get_xform = bind("RenderingServer", "multimesh_instance_get_transform", H_MULTIMESH_INSTANCE_GET_TRANSFORM);
	api.mm_set_buffer = bind("RenderingServer", "multimesh_set_buffer", H_MULTIMESH_SET_BUFFER);
	api.mm_get_buffer = bind("RenderingServer", "multimesh_get_buffer", H_MULTIMESH_GET_BUFFER);
	api.free_rid = bind("RenderingServer", "free_rid", H_FREE_RID);
	api.get_main_loop = bind("Engine", "get_main_loop", H_ENGINE_GET_MAIN_LOOP);
	api.tree_quit = bind("SceneTree", "quit", H_SCENE_TREE_QUIT);
	api.pfa_resize = builtin(GDEXTENSION_VARIANT_TYPE_PACKED_FLOAT32_ARRAY, "resize", H_PFA_RESIZE);
	api.pfa_size = builtin(GDEXTENSION_VARIANT_TYPE_PACKED_FLOAT32_ARRAY, "size", H_PFA_SIZE);
	if (g_error.empty()) parse_config();
}

void on_frame() {
	if (g_done) return;
	if (!g_error.empty()) {
		g_done = true;
		emit_and_quit();
		return;
	}
	if (!g_run) {
		start_size();
		g_frame = 0;
	}
	run_frame();
	if (++g_frame < cfg.frames) return;
	finish_size();
	if (++g_size_idx < cfg.sizes.size()) return;
	g_done = true;
	emit_and_quit();
}

void on_shutdown() {
	// Normal runs release everything in finish_size; this covers an early quit.
	if (g_run) {
		release_godot(*g_run);
		delete g_run;
		g_run = nullptr;
	}
}

void initialize(void *, GDExtensionInitializationLevel) {}

void deinitialize(void *, GDExtensionInitializationLevel level) {
	if (level != GDEXTENSION_INITIALIZATION_SCENE) return;
	g_results.clear();
	g_results.shrink_to_fit();
	cfg.sizes.clear();
	cfg.sizes.shrink_to_fit();
}

} // namespace

extern "C" {

__attribute__((visibility("default"))) GDExtensionBool kie_gdext_sync_init(GDExtensionInterfaceGetProcAddress get_proc,
		GDExtensionClassLibraryPtr library, GDExtensionInitialization *init) {
	g_library = library;
	api.classdb_get_method_bind = (GDExtensionInterfaceClassdbGetMethodBind)get_proc("classdb_get_method_bind");
	api.global_get_singleton = (GDExtensionInterfaceGlobalGetSingleton)get_proc("global_get_singleton");
	api.ptrcall = (GDExtensionInterfaceObjectMethodBindPtrcall)get_proc("object_method_bind_ptrcall");
	api.get_ctor = (GDExtensionInterfaceVariantGetPtrConstructor)get_proc("variant_get_ptr_constructor");
	api.get_dtor = (GDExtensionInterfaceVariantGetPtrDestructor)get_proc("variant_get_ptr_destructor");
	api.get_builtin = (GDExtensionInterfaceVariantGetPtrBuiltinMethod)get_proc("variant_get_ptr_builtin_method");
	api.sn_new = (GDExtensionInterfaceStringNameNewWithLatin1Chars)get_proc("string_name_new_with_latin1_chars");
	api.pfa_index = (GDExtensionInterfacePackedFloat32ArrayOperatorIndex)get_proc("packed_float32_array_operator_index");
	api.pfa_index_const = (GDExtensionInterfacePackedFloat32ArrayOperatorIndexConst)get_proc("packed_float32_array_operator_index_const");
	api.register_main_loop = (GDExtensionInterfaceRegisterMainLoopCallbacks)get_proc("register_main_loop_callbacks");
	if (!api.classdb_get_method_bind || !api.global_get_singleton || !api.ptrcall || !api.get_ctor || !api.get_dtor ||
			!api.get_builtin || !api.sn_new || !api.pfa_index || !api.pfa_index_const || !api.register_main_loop) {
		fprintf(stderr, "kie_gdext_sync: missing interface function (needs Godot 4.5+)\n");
		return 0;
	}
	api.pfa_ctor = api.get_ctor(GDEXTENSION_VARIANT_TYPE_PACKED_FLOAT32_ARRAY, 0);
	api.pfa_dtor = api.get_dtor(GDEXTENSION_VARIANT_TYPE_PACKED_FLOAT32_ARRAY);
	api.sn_dtor = api.get_dtor(GDEXTENSION_VARIANT_TYPE_STRING_NAME);

	static const GDExtensionMainLoopCallbacks callbacks = { &on_startup, &on_shutdown, &on_frame };
	api.register_main_loop(library, &callbacks);

	init->minimum_initialization_level = GDEXTENSION_INITIALIZATION_SCENE;
	init->userdata = nullptr;
	init->initialize = &initialize;
	init->deinitialize = &deinitialize;
	return 1;
}

}
