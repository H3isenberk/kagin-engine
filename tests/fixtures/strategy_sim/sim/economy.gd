extends RefCounted
## Realm-level economy: owns provinces and the only RandomNumberGenerator of the simulation.

const Province := preload("res://sim/province.gd")

var provinces: Array = []
var treasury: float = 0.0
var tick: int = 0
var tax_rate: float
var _rng := RandomNumberGenerator.new()


func _init(seed_value: int, province_count: int, p_tax_rate: float) -> void:
	_rng.seed = seed_value
	tax_rate = p_tax_rate
	for i in province_count:
		provinces.append(Province.new(i, _rng.randf_range(800.0, 1200.0), _rng.randf_range(50.0, 150.0)))


## Seasonal harvest multiplier: deterministic from the tick.
func harvest() -> float:
	return 1.0 + 0.25 * sin(float(tick) * TAU / 360.0)


func step() -> void:
	var h := harvest()
	for p in provinces:
		treasury += p.step(_rng, tax_rate, h)
	tick += 1


func total_population() -> float:
	var t := 0.0
	for p in provinces:
		t += p.population
	return t


func mean_unrest() -> float:
	var t := 0.0
	for p in provinces:
		t += p.unrest
	return t / max(1, provinces.size())


func state() -> Array:
	var s := [tick, snappedf(treasury, 0.001)]
	for p in provinces:
		s.append(p.snapshot())
	return s
