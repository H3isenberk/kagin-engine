// KIE GDExtension sync lab: the C++-owned simulation and the buffer fill, kept free of any
// Godot type so the same code runs inside the extension and in the standalone sanitizer harness.
//
// The simulation is SoA (one array per component). Each frame a deterministic subset of
// entities is "awake" and moves; the rest keep their transform. Awake indices go into a dirty
// list so a hand-off path can rewrite only the entries that changed.
//
// Instance layout written into a MultiMesh buffer (RenderingServer.multimesh_set_buffer,
// TRANSFORM_3D, no colors, no custom data): 12 floats per instance, row-major 3x4:
//   b.rows[0].x b.rows[0].y b.rows[0].z origin.x
//   b.rows[1].x b.rows[1].y b.rows[1].z origin.y
//   b.rows[2].x b.rows[2].y b.rows[2].z origin.z
// Godot's Transform3D in memory is different: rows[0], rows[1], rows[2], then origin.
#pragma once

#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>

namespace kie_gdext {

static constexpr int kFloatsPerInstance = 12;

inline uint64_t mix64(uint64_t x) {
	x += 0x9E3779B97F4A7C15ull;
	x = (x ^ (x >> 30)) * 0xBF58476D1CE4E5B9ull;
	x = (x ^ (x >> 27)) * 0x94D049BB133111EBull;
	return x ^ (x >> 31);
}

inline float unit(uint64_t h) { // [0, 1)
	return (float)(h >> 40) * (1.0f / 16777216.0f);
}

struct Sim {
	uint64_t seed = 1;
	uint32_t awake_pct = 10;
	uint64_t frame = 0;
	std::vector<float> px, py, pz, vx, vy, vz, yaw, spin;
	std::vector<uint32_t> dirty; // indices that changed in the last step

	void init(size_t n, uint64_t p_seed, uint32_t p_awake_pct) {
		seed = p_seed;
		awake_pct = p_awake_pct;
		frame = 0;
		px.resize(n); py.resize(n); pz.resize(n);
		vx.resize(n); vy.resize(n); vz.resize(n);
		yaw.resize(n); spin.resize(n);
		dirty.clear();
		dirty.reserve(n);
		for (size_t i = 0; i < n; i++) {
			uint64_t h = mix64(seed ^ (i * 0x100000001B3ull));
			px[i] = unit(mix64(h + 1)) * 100.0f - 50.0f;
			py[i] = unit(mix64(h + 2)) * 100.0f - 50.0f;
			pz[i] = unit(mix64(h + 3)) * 100.0f - 50.0f;
			vx[i] = unit(mix64(h + 4)) * 10.0f - 5.0f;
			vy[i] = unit(mix64(h + 5)) * 10.0f - 5.0f;
			vz[i] = unit(mix64(h + 6)) * 10.0f - 5.0f;
			yaw[i] = unit(mix64(h + 7)) * 6.2831853f;
			spin[i] = unit(mix64(h + 8)) * 2.0f - 1.0f;
		}
	}

	size_t size() const { return px.size(); }

	static void bounce(float &p, float &v) {
		if (p > 50.0f) { p = 100.0f - p; v = -v; }
		if (p < -50.0f) { p = -100.0f - p; v = -v; }
	}

	void step() {
		const float dt = 1.0f / 60.0f;
		frame++;
		dirty.clear();
		const size_t n = size();
		for (size_t i = 0; i < n; i++) {
			if (mix64(seed ^ (frame << 32) ^ i) % 100 >= awake_pct) continue;
			px[i] += vx[i] * dt; bounce(px[i], vx[i]);
			py[i] += vy[i] * dt; bounce(py[i], vy[i]);
			pz[i] += vz[i] * dt; bounce(pz[i], vz[i]);
			yaw[i] += spin[i] * dt;
			dirty.push_back((uint32_t)i);
		}
	}

	// Godot Transform3D memory layout: basis rows[0..2] (3 floats each), then origin.
	void xform(size_t i, float out[12]) const {
		const float c = std::cos(yaw[i]), s = std::sin(yaw[i]);
		const float t[12] = { c, 0.0f, s, 0.0f, 1.0f, 0.0f, -s, 0.0f, c, px[i], py[i], pz[i] };
		std::memcpy(out, t, sizeof(t));
	}

	// MultiMesh buffer layout (see top of file) for one instance.
	void row(size_t i, float *dst) const {
		float t[12];
		xform(i, t);
		xform_to_row(t, dst);
	}

	static void xform_to_row(const float t[12], float *dst) {
		dst[0] = t[0]; dst[1] = t[1]; dst[2] = t[2]; dst[3] = t[9];
		dst[4] = t[3]; dst[5] = t[4]; dst[6] = t[5]; dst[7] = t[10];
		dst[8] = t[6]; dst[9] = t[7]; dst[10] = t[8]; dst[11] = t[11];
	}

	void fill_all(float *dst) const {
		const size_t n = size();
		for (size_t i = 0; i < n; i++) row(i, dst + i * kFloatsPerInstance);
	}

	void fill_dirty(float *dst) const {
		for (uint32_t i : dirty) row(i, dst + (size_t)i * kFloatsPerInstance);
	}
};

inline uint64_t fnv1a(const float *p, size_t count) {
	uint64_t h = 1469598103934665603ull;
	const unsigned char *b = reinterpret_cast<const unsigned char *>(p);
	for (size_t i = 0; i < count * sizeof(float); i++) {
		h ^= b[i];
		h *= 1099511628211ull;
	}
	return h;
}

} // namespace kie_gdext
