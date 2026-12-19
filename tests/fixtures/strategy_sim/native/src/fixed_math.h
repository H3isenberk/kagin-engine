// 16.16 fixed point, so simulation results are identical across CPUs and compilers.
#pragma once

#include <cstdint>

namespace kie_fixture {

struct Fixed {
	int64_t raw = 0;
	static constexpr int64_t ONE = 1 << 16;
	static Fixed from_int(int64_t v) { return Fixed{ v * ONE }; }
	Fixed operator+(Fixed o) const { return Fixed{ raw + o.raw }; }
	Fixed operator-(Fixed o) const { return Fixed{ raw - o.raw }; }
	Fixed operator*(Fixed o) const { return Fixed{ (raw * o.raw) >> 16 }; }
	bool operator<(Fixed o) const { return raw < o.raw; }
};

} // namespace kie_fixture
