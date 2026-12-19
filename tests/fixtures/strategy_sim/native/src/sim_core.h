// Representative C++ simulation core in GDExtension style (not compiled by the fixture).
#pragma once

#include <cstdint>
#include <vector>

#include "fixed_math.h"

namespace kie_fixture {

struct ProvinceState {
	int32_t id = 0;
	Fixed population;
	Fixed food;
	Fixed gold;
};

// Deterministic xorshift generator: the only source of randomness in the core.
class SimRng {
public:
	explicit SimRng(uint64_t seed) : state_(seed ? seed : 0x9E3779B97F4A7C15ull) {}
	uint64_t next();
	Fixed range(Fixed lo, Fixed hi);

private:
	uint64_t state_;
};

class SimCore {
public:
	SimCore(uint64_t seed, int province_count);
	void step(Fixed tax_rate);
	uint64_t state_hash() const;
	const std::vector<ProvinceState> &provinces() const { return provinces_; }

private:
	SimRng rng_;
	std::vector<ProvinceState> provinces_;
	int64_t tick_ = 0;
};

} // namespace kie_fixture
