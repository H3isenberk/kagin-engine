#include "sim_core.h"

namespace kie_fixture {

uint64_t SimRng::next() {
	state_ ^= state_ << 13;
	state_ ^= state_ >> 7;
	state_ ^= state_ << 17;
	return state_;
}

Fixed SimRng::range(Fixed lo, Fixed hi) {
	const int64_t span = hi.raw - lo.raw;
	return Fixed{ lo.raw + static_cast<int64_t>(next() % static_cast<uint64_t>(span > 0 ? span : 1)) };
}

SimCore::SimCore(uint64_t seed, int province_count) : rng_(seed) {
	provinces_.reserve(province_count);
	for (int i = 0; i < province_count; i++) {
		ProvinceState p;
		p.id = i;
		p.population = rng_.range(Fixed::from_int(800), Fixed::from_int(1200));
		p.food = rng_.range(Fixed::from_int(50), Fixed::from_int(150));
		provinces_.push_back(p);
	}
}

void SimCore::step(Fixed tax_rate) {
	for (ProvinceState &p : provinces_) {
		const Fixed produced = p.population * Fixed{ 786 }; // ~0.012
		const Fixed eaten = p.population * Fixed{ 655 }; // ~0.01
		p.food = p.food + produced - eaten;
		if (p.food < Fixed{}) {
			p.food = Fixed{};
		}
		p.gold = p.gold + p.population * tax_rate * Fixed{ 66 }; // ~0.001
	}
	tick_++;
}

uint64_t SimCore::state_hash() const {
	uint64_t h = 1469598103934665603ull; // FNV-1a
	auto mix = [&h](int64_t v) {
		for (int i = 0; i < 8; i++) {
			h ^= static_cast<uint64_t>((v >> (i * 8)) & 0xff);
			h *= 1099511628211ull;
		}
	};
	mix(tick_);
	for (const ProvinceState &p : provinces_) {
		mix(p.population.raw);
		mix(p.food.raw);
		mix(p.gold.raw);
	}
	return h;
}

} // namespace kie_fixture
