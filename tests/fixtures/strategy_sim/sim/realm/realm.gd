extends RefCounted
## Representative grand-strategy simulation ("realm") for KIE's World Observatory, Causality
## Engine, Digital Twin and Research Lab. Deterministic: one seeded RNG,
## fixed daily ticks, arrays iterated in index order, no wall-clock reads.
##
## Systems per tick (one day):
##   weather -> agriculture -> consumption -> granary (institution) -> logistics (transport)
##   -> starvation/growth -> unrest -> monthly council decision (tax) -> taxes (transactions)
##   -> riots -> crisis detection
## Every notable event is recorded with its parent events (recorded causality).

const KWorld := preload("res://addons/kie_sim/kie_world.gd")
const Players := preload("res://sim/realm/players.gd")

# Structure-of-arrays province state.
var n := 0
var population := PackedFloat64Array()
var food := PackedFloat64Array()
var gold := PackedFloat64Array()
var unrest := PackedFloat64Array()
var fertility := PackedFloat64Array()
var drought_days := PackedInt32Array()
var high_unrest_days := PackedInt32Array()
var neighbors: Array = []          # Array[PackedInt32Array]

var treasury := 100.0
var tax_rate := 0.15
var granary := 0.0
var tick := 0
var deaths := 0.0
var riots := 0
var crises := 0
# Conservation ledger: every flow into or out of the realm's stocks (KIE Proof checks it).
var ledger := {"pop0": 0.0, "food0": 0.0, "treasury0": 0.0, "births": 0.0, "produced": 0.0, "consumed": 0.0, "written_off": 0.0, "tax_in": 0.0, "granary_spend": 0.0, "riot_losses": 0.0, "imported": 0.0, "relief_spend": 0.0}

# Parameters (from scenario params).
var p: Dictionary = {}
var world_seed := 0
var _rng := RandomNumberGenerator.new()

# Latest causal event per province, so later events can name their parents.
var _cause_food: Array = []        # last event that reduced food supply (drought/poor harvest)
var _cause_food_prev: Array = []   # an earlier, unrecovered cause a new drought would otherwise hide
var _cause_shortage: Array = []
var _cause_unrest: Array = []
var _last_tax_decision := 0

const DEFAULTS := {
	"provinces": 16, "tax_rate": 0.15, "granary": true, "transport_capacity": 40.0,
	"drought_chance": 0.002, "drought_length": 45, "tax_floor": 0.10, "tax_cap": 0.45,
	"treasury_target": 400.0, "policy": "council",
}
var player: Players


func _init(seed_value: int, params: Dictionary = {}) -> void:
	p = DEFAULTS.duplicate()
	p.merge(params, true)
	_rng.seed = seed_value
	world_seed = seed_value
	n = int(p["provinces"])
	tax_rate = float(p["tax_rate"])
	for i in n:
		population.append(_rng.randf_range(800.0, 1400.0))
		food.append(_rng.randf_range(200.0, 400.0))
		gold.append(0.0)
		unrest.append(0.05)
		fertility.append(_rng.randf_range(0.8, 1.25))
		drought_days.append(0)
		high_unrest_days.append(0)
		_cause_food.append(0)
		_cause_food_prev.append(0)
		_cause_shortage.append(0)
		_cause_unrest.append(0)
	# Ring roads plus a few seeded extra roads.
	for i in n:
		neighbors.append(PackedInt32Array([(i + n - 1) % n, (i + 1) % n]))
	for k in n / 4:
		var a := _rng.randi_range(0, n - 1)
		var b := _rng.randi_range(0, n - 1)
		if a != b and not neighbors[a].has(b):
			neighbors[a].append(b)
			neighbors[b].append(a)


	player = Players.new(str(p["policy"]), seed_value)
	ledger["pop0"] = total_population()
	ledger["food0"] = total_food() + granary
	ledger["treasury0"] = treasury


## Branch the future: new random stream, same world state.
func reseed(seed_value: int) -> void:
	_rng.seed = hash("branch:%d" % seed_value)


static func pid(i: int) -> String:
	return "p%d" % i


func season() -> float:
	return 1.0 + 0.3 * sin(float(tick) * TAU / 360.0)


func step() -> void:
	var cons := PackedFloat64Array()
	cons.resize(n)
	# 1. Weather.
	for i in n:
		if drought_days[i] > 0:
			drought_days[i] -= 1
		elif _rng.randf() < float(p["drought_chance"]):
			drought_days[i] = int(p["drought_length"])
			# A drought that starts before the province recovered from an earlier one does not
			# replace that cause: the next poor harvest records both as parents.
			_cause_food_prev[i] = _cause_food[i]
			_cause_food[i] = KWorld.event(tick, "drought", "weather", {"entity": pid(i), "days": drought_days[i]})
	# 2. Agriculture and 3. consumption.
	for i in n:
		var labour := 1.0 - unrest[i] * 0.5
		var weather := 0.35 if drought_days[i] > 0 else _rng.randf_range(0.95, 1.05)
		var produced := population[i] * 0.0115 * fertility[i] * season() * weather * labour
		if weather < 0.5 and tick % 10 == 0:
			_cause_food[i] = KWorld.event(tick, "poor_harvest", "agriculture", {"entity": pid(i), "produced": snappedf(produced, 0.01)}, _food_parents(i))
			_cause_food_prev[i] = 0
		cons[i] = population[i] * 0.01
		food[i] += produced - cons[i]
		ledger["produced"] += produced
		ledger["consumed"] += cons[i]
	# 4. Granary institution: buys surplus cheaply, releases stock into shortages.
	if p["granary"]:
		for i in n:
			if food[i] > cons[i] * 60.0 and treasury > 5.0:
				var buy: float = min(food[i] - cons[i] * 60.0, 20.0)
				food[i] -= buy
				granary += buy
				treasury -= buy * 0.05
				ledger["granary_spend"] += buy * 0.05
			elif food[i] < cons[i] * 5.0 and granary > 0.0:
				var give: float = min(granary, cons[i] * 5.0 - food[i])
				granary -= give
				food[i] += give
				KWorld.transfer(tick, "granary", "food", snappedf(give, 0.01), "granary", pid(i), [_cause_shortage[i]] if _cause_shortage[i] else [])
	# 5. Logistics: surplus provinces ship food to neighbours in shortage (capacity-limited).
	var cap := float(p["transport_capacity"])
	for i in n:
		if food[i] >= cons[i] * 10.0:
			continue
		if _cause_shortage[i] == 0 or tick % 30 == 0:
			_cause_shortage[i] = KWorld.event(tick, "food_shortage", "economy", {"entity": pid(i), "food": snappedf(food[i], 0.01), "days_left": snappedf(food[i] / max(cons[i], 0.001), 0.1)}, [_cause_food[i]] if _cause_food[i] else [])
		for j in neighbors[i]:
			if food[j] > cons[j] * 30.0 and food[i] < cons[i] * 10.0:
				var amount: float = min(cap, food[j] - cons[j] * 30.0)
				food[j] -= amount
				food[i] += amount
				KWorld.transfer(tick, "logistics", "food", snappedf(amount, 0.01), pid(j), pid(i), [_cause_shortage[i]])
	# 6. Starvation and growth.
	for i in n:
		if food[i] < 0.0:
			var dead: float = min(population[i] - 1.0, -food[i] * 0.5)
			var old := population[i]
			population[i] -= dead
			deaths += dead
			ledger["written_off"] += -food[i]
			food[i] = 0.0
			if tick % 5 == 0:
				var e := KWorld.event(tick, "starvation", "population", {"entity": pid(i), "deaths": snappedf(dead, 0.01)}, [_cause_shortage[i]] if _cause_shortage[i] else [])
				KWorld.change(tick, pid(i), "population", snappedf(old, 0.01), snappedf(population[i], 0.01), [e])
				_cause_unrest[i] = e
		else:
			ledger["births"] += population[i] * 0.0002
			population[i] *= 1.0002
			if food[i] > cons[i] * 15.0 and _cause_shortage[i] != 0:
				_cause_shortage[i] = 0
				_cause_food[i] = 0
				_cause_food_prev[i] = 0
	# 7. Unrest: taxes above the tolerance and hunger raise it; plenty lowers it.
	for i in n:
		var old_u := unrest[i]
		var hunger := 1.0 if food[i] <= 0.0 else 0.0
		unrest[i] = clamp(unrest[i] + (tax_rate - 0.2) * 0.02 + hunger * 0.01 - 0.002, 0.0, 1.0)
		if absf(unrest[i] - old_u) > 0.0 and tick % 15 == 0 and unrest[i] > 0.3:
			var parents := []
			if hunger > 0.0 and _cause_unrest[i]:
				parents.append(_cause_unrest[i])
			if tax_rate > 0.2 and _last_tax_decision:
				parents.append(_last_tax_decision)
			_cause_unrest[i] = KWorld.change(tick, pid(i), "unrest", snappedf(old_u, 0.0001), snappedf(unrest[i], 0.0001), parents)
	# 8. Monthly council decision on taxes (an AI decision with recorded inputs and outputs).
	if tick % 30 == 0:
		var old_tax := tax_rate
		var mean_u := mean_unrest()
		var act := player.decide(self) if player else {}
		if act.is_empty():
			if treasury < float(p["treasury_target"]) * 0.5 and mean_u < 0.6:
				tax_rate = min(float(p["tax_cap"]), tax_rate + 0.05)
			elif mean_u > 0.6 or treasury > float(p["treasury_target"]) * 2.0:
				tax_rate = max(float(p["tax_floor"]), tax_rate - 0.05)
		else:
			tax_rate = clampf(float(act.get("tax", tax_rate)), 0.0, 0.6)
			if act.has("granary"):
				p["granary"] = bool(act["granary"])
			var w := int(act.get("relief", -1))
			if w >= 0 and treasury > 10.0:
				var amount: float = min(population[w] * 0.01 * 10.0, treasury / 0.2)
				food[w] += amount
				treasury -= amount * 0.2
				ledger["imported"] += amount
				ledger["relief_spend"] += amount * 0.2
		if tax_rate != old_tax:
			_last_tax_decision = KWorld.decision(tick, "council" if act.is_empty() else "player:" + player.policy, "raise_tax" if tax_rate > old_tax else "lower_tax", {"treasury": snappedf(treasury, 0.01), "mean_unrest": snappedf(mean_u, 0.0001), "tax_rate": old_tax}, {"tax_rate": tax_rate})
	# 9. Taxes (economic transactions, aggregated per day).
	var collected := 0.0
	for i in n:
		var t := population[i] * 0.001 * tax_rate * (1.0 - unrest[i])
		collected += t
	treasury += collected
	ledger["tax_in"] += collected
	# 10. Riots and crisis.
	for i in n:
		if unrest[i] > 0.7:
			high_unrest_days[i] += 1
			if high_unrest_days[i] % 20 == 1:
				riots += 1
				var r := KWorld.event(tick, "riot", "politics", {"entity": pid(i), "unrest": snappedf(unrest[i], 0.0001)}, [_cause_unrest[i]] if _cause_unrest[i] else [])
				_cause_unrest[i] = r
				ledger["riot_losses"] += population[i] * 0.02
				population[i] *= 0.98
			if high_unrest_days[i] == 60:
				crises += 1
				KWorld.event(tick, "crisis", "politics", {"entity": pid(i)}, [_cause_unrest[i]] if _cause_unrest[i] else [])
		else:
			high_unrest_days[i] = 0
	# Telemetry.
	if KWorld.enabled():
		KWorld.series(tick, "population", snappedf(total_population(), 0.01))
		KWorld.series(tick, "food", snappedf(total_food(), 0.01))
		KWorld.series(tick, "treasury", snappedf(treasury, 0.01))
		KWorld.series(tick, "tax_rate", tax_rate)
		KWorld.series(tick, "unrest", snappedf(mean_unrest(), 0.0001))
		KWorld.series(tick, "granary", snappedf(granary, 0.01))
		if KWorld.should_snapshot(tick):
			for i in n:
				KWorld.entity(tick, pid(i), "province", {"population": snappedf(population[i], 0.01), "food": snappedf(food[i], 0.01), "unrest": snappedf(unrest[i], 0.0001), "drought": drought_days[i] > 0})
	tick += 1


func total_population() -> float:
	var t := 0.0
	for v in population:
		t += v
	return t


func total_food() -> float:
	var t := 0.0
	for v in food:
		t += v
	return t


func mean_unrest() -> float:
	var t := 0.0
	for v in unrest:
		t += v
	return t / max(1, n)


## Full state for determinism checkpoints and Digital Twin snapshots.
func state() -> Dictionary:
	return {
		"tick": tick, "treasury": treasury, "tax_rate": tax_rate, "granary": granary,
		"deaths": deaths, "riots": riots, "crises": crises,
		"population": population, "food": food, "unrest": unrest, "fertility": fertility,
		"drought_days": drought_days, "high_unrest_days": high_unrest_days,
		"ledger": ledger.duplicate(),
		"player_rng": player._rng.state if player else 0,
		"player_flip": player._flip if player else false,
		"rng_state": _rng.state,  # exact when saved with store_var (Digital Twin snapshots)
	}


## Rounded view for hashing, so the hash is stable across print formatting.
func checkpoint_view() -> Array:
	var v := [tick, snappedf(treasury, 0.001), tax_rate, snappedf(granary, 0.001), riots, crises]
	for i in n:
		v.append(snappedf(population[i], 0.001))
		v.append(snappedf(food[i], 0.001))
		v.append(snappedf(unrest[i], 0.00001))
	return v


func load_state(s: Dictionary) -> void:
	tick = int(s["tick"])
	treasury = float(s["treasury"])
	tax_rate = float(s["tax_rate"])
	granary = float(s["granary"])
	deaths = float(s["deaths"])
	riots = int(s["riots"])
	crises = int(s["crises"])
	population = PackedFloat64Array(s["population"])
	food = PackedFloat64Array(s["food"])
	unrest = PackedFloat64Array(s["unrest"])
	fertility = PackedFloat64Array(s["fertility"])
	drought_days = PackedInt32Array(s["drought_days"])
	high_unrest_days = PackedInt32Array(s["high_unrest_days"])
	_rng.state = int(s["rng_state"])
	if player and s.has("player_rng"):
		player._rng.state = int(s["player_rng"])
		player._flip = bool(s["player_flip"])
	if s.has("ledger"):
		ledger = (s["ledger"] as Dictionary).duplicate()
	n = population.size()


## Conservation residuals: (stock now - stock implied by the ledger) divided by the gross
## volume that moved (start stock plus every flow). Dividing by the stock alone is ill-posed:
## when large flows cancel to a stock near zero, float rounding of the flows dominates.
func conservation() -> Dictionary:
	var l := ledger
	var pop_expected: float = l["pop0"] + l["births"] - deaths - l.get("riot_losses", 0.0)
	var food_expected: float = l["food0"] + l["produced"] - l["consumed"] + l["written_off"] + l.get("imported", 0.0)
	var tre_expected: float = l["treasury0"] + l["tax_in"] - l["granary_spend"] - l.get("relief_spend", 0.0)
	var pop_gross: float = l["pop0"] + l["births"] + deaths + l.get("riot_losses", 0.0)
	var food_gross: float = l["food0"] + l["produced"] + l["consumed"] + l["written_off"] + l.get("imported", 0.0)
	var tre_gross: float = absf(l["treasury0"]) + l["tax_in"] + l["granary_spend"] + l.get("relief_spend", 0.0)
	return {
		"population": (total_population() - pop_expected) / max(1.0, pop_gross),
		"food": (total_food() + granary - food_expected) / max(1.0, food_gross),
		"treasury": (treasury - tre_expected) / max(1.0, tre_gross),
	}


func _food_parents(i: int) -> Array:
	var out: Array = []
	if _cause_food[i]:
		out.append(_cause_food[i])
	if _cause_food_prev[i]:
		out.append(_cause_food_prev[i])
	return out
