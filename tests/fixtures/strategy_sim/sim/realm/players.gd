extends RefCounted
## Synthetic players for the realm: deterministic policies (seeded where random) that
## replace the council's monthly decision. Used by KIE Synthetic Players and Nemesis.
## Actions per month: set the tax rate, switch the granary on/off, buy food relief for the
## hungriest province (costs treasury; food arrives from outside the realm and is ledgered).

const POLICIES := ["council", "economist", "conservative", "aggressive", "random", "beginner", "exploit"]

var policy := "council"
var _rng := RandomNumberGenerator.new()
var _flip := false


func _init(name: String, seed_value: int) -> void:
	policy = name if POLICIES.has(name) else "council"
	_rng.seed = hash("player:%s:%d" % [policy, seed_value])


## Returns {tax, granary, relief} or {} to keep the council's own decision.
func decide(r) -> Dictionary:
	var u: float = r.mean_unrest()
	var days_min := INF
	var worst := -1
	for i in r.n:
		var d: float = r.food[i] / max(r.population[i] * 0.01, 0.001)
		if d < days_min:
			days_min = d
			worst = i
	match policy:
		"economist":
			return {"tax": clampf(r.tax_rate + (0.05 if u < 0.4 else -0.05), 0.0, 0.6)}
		"conservative":
			return {"tax": 0.1, "granary": true, "relief": worst if days_min < 5.0 else -1}
		"aggressive":
			return {"tax": 0.45}
		"random":
			return {"tax": snappedf(_rng.randf_range(0.0, 0.6), 0.01), "granary": _rng.randf() < 0.5, "relief": worst if _rng.randf() < 0.3 else -1}
		"beginner":
			# Usually follows sensible advice, sometimes does the opposite.
			var step := 0.05 if u < 0.5 else -0.05
			if _rng.randf() < 0.3:
				step = -step
			return {"tax": clampf(r.tax_rate + step, 0.0, 0.6)}
		"exploit":
			# Probes whether alternating extreme taxes beats any steady rate.
			_flip = not _flip
			return {"tax": 0.6 if _flip else 0.0}
	return {}
