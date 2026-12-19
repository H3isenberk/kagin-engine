// Small games of different kinds, none of them written with KIE in mind.
const project = (name, extra = "") => `config_version=5\n\n[application]\n\nconfig/name="${name}"\nconfig/features=PackedStringArray("4.8")\n${extra}\n[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n`;

/** A city made of nodes: houses appear and burn down, inner classes, typed lists, rules in a
 * dictionary, the global randf(), and an autoload that holds part of the state. */
export const CITY = {
  "project.godot": project("Node City", 'run/main_scene="res://city.tscn"\n\n[autoload]\n\nBank="*res://bank.gd"\n'),
  "bank.gd": "extends Node\nvar money := 500.0\nvar loans: Array[float] = []\nfunc pay(x: float) -> bool:\n\tif money < x:\n\t\treturn false\n\tmoney -= x\n\treturn true\n",
  "house.gd": "class_name House\nextends Node2D\nvar people := 4\nvar age := 0\nvar street: House = null\nfunc live(growth: float) -> void:\n\tage += 1\n\tif randf() < growth and people < 9:\n\t\tpeople += 1\n",
  "house.tscn": '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://house.gd" id="1"]\n\n[node name="House" type="Node2D"]\nscript = ExtResource("1")\n\n[node name="Roof" type="Node2D" parent="."]\n',
  "city.gd": `extends Node2D
const HOUSE := preload("res://house.tscn")
class Fire:
	var at: Node2D
	var left: int
	func _init(where: Node2D, days: int) -> void:
		at = where
		left = days
var rules := {"tax": 0.6, "growth": 0.05, "fire_chance": 0.03, "house_price": 60.0}
var houses: Array[House] = []
var fires: Array[Fire] = []
var by_name := {}
var day := 0
var burnt := 0
@export_range(1, 10) var fire_days := 3
signal built(h: House)

func _ready() -> void:
	for i in 5:
		build(Vector2(i * 20, 0))

func build(where: Vector2) -> void:
	var h: House = HOUSE.instantiate()
	h.position = where
	h.name = "House%d" % (day * 100 + houses.size())
	h.street = houses.back() if houses.size() else null
	add_child(h)
	houses.append(h)
	by_name[str(h.name)] = h
	built.emit(h)

func next_day() -> void:
	day += 1
	for h in houses:
		h.live(rules["growth"])
		Bank.money += h.people * rules["tax"]
	if houses.size() and randf() < rules["fire_chance"] * houses.size() / 5.0:
		fires.append(Fire.new(houses.pick_random(), fire_days))
	for f in fires.duplicate():
		f.left -= 1
		if f.left <= 0:
			fires.erase(f)
			if is_instance_valid(f.at) and houses.has(f.at):
				houses.erase(f.at)
				by_name.erase(str(f.at.name))
				f.at.queue_free()
				burnt += 1
	if Bank.pay(rules["house_price"]):
		build(Vector2(randf_range(0, 500), randf_range(0, 500)))

func total_people() -> int:
	var n := 0
	for h in houses:
		n += h.people
	return n
`,
  "city.tscn": '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://city.gd" id="1"]\n\n[node name="City" type="Node2D"]\nscript = ExtResource("1")\n',
};

/** A scene that runs by itself in _physics_process, with a Timer and moving children. */
export const ARENA = {
  "project.godot": project("Self-running Arena", 'run/main_scene="res://arena.tscn"\n'),
  "mob.gd": "extends Node2D\nvar speed := 40.0\nvar dir := Vector2.RIGHT\nvar health := 3\nfunc _physics_process(delta: float) -> void:\n\tposition += dir * speed * delta\n\tif position.length() > 200.0:\n\t\tdir = -dir.rotated(0.3)\n\t\thealth -= 1\n\tif health <= 0:\n\t\tqueue_free()\n",
  "arena.gd": `extends Node2D
const Mob := preload("res://mob.gd")
var rng := RandomNumberGenerator.new()
var spawned := 0
var wave_size := 2
var frame := 0
func _ready() -> void:
	$Spawn.timeout.connect(_spawn)
func _spawn() -> void:
	for i in wave_size:
		var m := Mob.new()
		m.dir = Vector2.from_angle(rng.randf_range(0.0, TAU))
		m.speed = rng.randf_range(200.0, 400.0)
		add_child(m)
		spawned += 1
func _physics_process(_delta: float) -> void:
	frame += 1
`,
  "arena.tscn": '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://arena.gd" id="1"]\n\n[node name="Arena" type="Node2D"]\nscript = ExtResource("1")\n\n[node name="Spawn" type="Timer" parent="."]\nwait_time = 0.35\nautostart = true\nprocess_callback = 0\n',
};

/** Turn-based, created with new(), but with faults that the proofs must find. */
export const faulty = (line, extra = "") => ({
  "project.godot": project("Faulty Farm"),
  "core/farm.gd": `extends RefCounted\n${extra}var grain := 100.0\nvar yield_rate := 1.1\nvar turns := 0\nvar people := 10\nfunc next_turn() -> void:\n\tturns += 1\n\tgrain = grain * yield_rate - people * 10.0\n${line}`,
});
export const CLOCK = faulty("\tgrain += Time.get_ticks_usec() % 7\n");
/** Keeps a counter inside a native object, which KIE cannot read. */
export const HIDDEN = faulty("\tif not paths.has_point(1):\n\t\tpaths.add_point(1, Vector2.ZERO, 1.0)\n\tpaths.set_point_weight_scale(1, paths.get_point_weight_scale(1) + 1.0)\n\tgrain += int(paths.get_point_weight_scale(1)) % 5\n", "var paths := AStar2D.new()\n");
/** The same trick with static variables, which KIE can read. */
export const STATIC = faulty("\tcount += 1\n\tgrain += count % 5\n", "static var count := 0\n");

/** A colony with a new-game command that wants a scenario, and events that stop the game until somebody
 * decides; helper classes change the state, and rules are constants. (The patterns that a first
 * independent game, Driftfolk, showed were missing; none of its code is used here.) */
export const COLONY = {
  "project.godot": project("Stubborn Colony"),
  "logic/person.gd": "class_name CPerson\nextends RefCounted\nvar id := 0\nvar alive := true\nvar age := 30\nvar born_day := 0\n",
  "logic/events.gd": `class_name CEvents
extends RefCounted
static func make(day: int) -> Dictionary:
	return {"day": day, "def": {"name": "stranger", "choices": [{"text": "let in", "join": true}, {"text": "secret"}, {"text": "send away"}]}}
static func available_choices(_sim, _inst: Dictionary) -> Array:
	return [0, 2]
`,
  "logic/colony.gd": `class_name CColony
extends RefCounted
const START := {"coast": 4, "hills": 3}
var map_id := "coast"
var rng := RandomNumberGenerator.new()
var people: Array = []
var stocks := {"food": 30.0, "wood": 5.0}
var pending_event := {}
var day := 0
var died_secretly := 0

func new_game(p_map: String, p_seed: int) -> void:
	map_id = p_map
	rng.seed = p_seed
	for i in START[map_id]:
		join()

func join() -> void:
	var p := CPerson.new()
	p.id = people.size()
	p.born_day = day
	p.age = rng.randi_range(40, 60)
	people.append(p)

func tick() -> void:
	if not pending_event.is_empty():
		return
	day += 1
	var living := people.filter(func(p): return p.alive)
	stocks["food"] = maxf(0.0, stocks["food"] + living.size() * rng.randf_range(0.8, 1.5) - living.size())
	for p in living:
		CFate.live(p, rng, stocks["food"])
	if day % 10 == 0:
		pending_event = CEvents.make(day)

func apply_choice(choice_idx: int) -> void:
	assert(choice_idx != 1, "this option is not allowed")
	if pending_event["def"]["choices"][choice_idx].get("join", false):
		join()
	pending_event = {}
`,
  "logic/fate.gd": "class_name CFate\nextends RefCounted\nstatic func live(p, rng: RandomNumberGenerator, food: float) -> void:\n\tif rng.randf() < (0.01 if food > 0.0 else 0.05):\n\t\tp.alive = false\n",
  "main.gd": 'extends Node\nvar sim := CColony.new()\nfunc begin(where := "coast", seed_v := 5) -> void:\n\tsim.new_game(where, seed_v)\nfunc hills() -> void:\n\tbegin("hills", 7)\n',
};

/** A city whose simulation is a node inside the main scene and cannot live alone: the scene and an
 * autoload start it, the map is built row by row over several frames, money sits three objects deep,
 * the seed is a text in the autoload, and a static counter matters. (Patterns shown by a second
 * independent game, Tides of Industry; none of its code is used here.) */
export const NESTED = {
  "project.godot": project("Nested City", 'run/main_scene="res://main.tscn"\n\n[autoload]\n\nStore="*res://store.tscn"\n'),
  "store.tscn": '[gd_scene load_steps=4 format=3]\n\n[ext_resource type="Script" path="res://store.gd" id="1"]\n[ext_resource type="Script" path="res://level.gd" id="2"]\n\n[sub_resource type="Resource" id="Resource_lv"]\nscript = ExtResource("2")\nrows = 12\n\n[node name="Store" type="Node"]\nscript = ExtResource("1")\nlevel = SubResource("Resource_lv")\n',
  "level.gd": "class_name Level\nextends Resource\n@export var rows := 4\n",
  "purse.gd": "class_name Purse\nextends Resource\n@export_storage var money := 100.0\n@export_storage var tax := 0.5\n",
  "book.gd": "class_name Book\nextends Resource\n@export_storage var world_seed: String\n@export_storage var purse: Purse = Purse.new()\n",
  "store.gd": "extends Node\nsignal opened\n@export var level: Level\nvar book: Book = Book.new()\nfunc open() -> void:\n\topened.emit()\n",
  "treasury.gd": "class_name Treasury\nvar purse: Purse\nfunc _init() -> void:\n\tpurse = Store.book.purse\nfunc tick(w) -> void:\n\tpurse.money += w.land.get_used_cells().size() * purse.tax * 0.01 - 1.0 - (Ledger.next() % 7) * 0.1\n",
  "ledger.gd": "class_name Ledger\nstatic var _n := 0\nstatic func next() -> int:\n\t_n += 1\n\treturn _n\n",
  "world.gd": `class_name CityWorld
extends Node
@onready var land: TileMapLayer = $Land
var treasury := Treasury.new()
var rng: RandomNumberGenerator
var turns := 0
var storms := 0
func _ready() -> void:
	Store.opened.connect(setup)
func setup() -> void:
	rng = RandomNumberGenerator.new()
	rng.seed = hash(Store.book.world_seed)
	for y in Store.level.rows:
		for x in 12:
			if rng.randf() < 0.7:
				land.set_cell(Vector2i(x, y), 0, Vector2i.ZERO)
		await get_tree().process_frame
func tick() -> void:
	turns += 1
	treasury.tick(self)
	if rng.randf() < 0.1:
		storms += 1
		var cells := land.get_used_cells()
		if cells.size():
			land.erase_cell(cells[rng.randi() % cells.size()])
`,
  "main.gd": "extends Node2D\n@onready var world: CityWorld = $Map/World\nfunc _ready() -> void:\n\tStore.open()\nfunc next_turn() -> void:\n\tworld.tick()\n",
  "main.tscn": '[gd_scene load_steps=6 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1_a"]\n[ext_resource type="Script" path="res://world.gd" id="2_b"]\n\n[sub_resource type="PlaceholderTexture2D" id="T"]\nsize = Vector2(16, 16)\n\n[sub_resource type="TileSetAtlasSource" id="A"]\ntexture = SubResource("T")\n0:0/0 = 0\n\n[sub_resource type="TileSet" id="S"]\nsources/0 = SubResource("A")\n\n[node name="Main" type="Node2D"]\nscript = ExtResource("1_a")\n\n[node name="Map" type="Node2D" parent="."]\n\n[node name="World" type="Node" parent="Map"]\nscript = ExtResource("2_b")\n\n[node name="Land" type="TileMapLayer" parent="Map/World"]\ntile_set = SubResource("S")\n',
};
