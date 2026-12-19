# GDExtension C++ (Godot 4)

## Layout

```
native/
  SConstruct              # builds with godot-cpp's SCons tools
  godot-cpp/              # submodule pinned to the SAME minor version as the editor
  src/register_types.cpp  # entry point
  src/*.h, *.cpp
project/bin/<name>.gdextension
```

The `godot-cpp` branch must match the engine minor version the game targets (for example
`4.8` for Godot 4.8). A mismatch fails at load time with an API version error.

## Registering a class

```cpp
// sim_node.h
#pragma once
#include <godot_cpp/classes/node.hpp>
namespace game {
class SimNode : public godot::Node {
    GDCLASS(SimNode, godot::Node)
protected:
    static void _bind_methods();
public:
    void step(double p_tax_rate);
    int64_t get_tick() const { return tick; }
private:
    int64_t tick = 0;
};
}
// sim_node.cpp
void game::SimNode::_bind_methods() {
    using namespace godot;
    ClassDB::bind_method(D_METHOD("step", "tax_rate"), &SimNode::step);
    ClassDB::bind_method(D_METHOD("get_tick"), &SimNode::get_tick);
    ADD_SIGNAL(MethodInfo("ticked", PropertyInfo(Variant::INT, "tick")));
}
```

`register_types.cpp` calls `GDREGISTER_CLASS(game::SimNode)` in the
`MODULE_INITIALIZATION_LEVEL_SCENE` initializer, and the entry symbol named in the
`.gdextension` file (`entry_symbol`) must match the `extern "C"` function exactly.

## Memory and ownership

- `Ref<T>` for `RefCounted` types; never `delete` them.
- Nodes: `memnew(T)`; freed by the scene tree or `queue_free()`; never `delete`.
- Plain C++ objects you own: normal RAII (`std::unique_ptr`, values).
- Do not keep raw pointers to nodes across frames; store `ObjectID` and re-fetch with
  `ObjectDB::get_instance(id)`.

## Determinism in native simulation

Use fixed-point or integer math for state that must be identical across machines; floating
point results differ between compilers, flags (`-ffast-math`) and CPUs. Own the RNG (xorshift or
PCG) and hash state for checkpoints. Expose `state_hash()` to GDScript so `KieSim.checkpoint`
can record it.

## Building

`scons platform=macos arch=x86_64 target=template_debug` (Intel Mac) or `arch=arm64`.
Build `template_debug` for editor use and `template_release` for exports. Rebuild after every
godot-cpp update. Keep compiler flags identical across platforms for deterministic code.

## Before you finish

- Compile (state the exact command and result), then load the project headless once:
  `godot --headless --path project --quit` must print no extension errors.
- Run `kie_rules_check`. If the project forbids float in sim state, check headers too.
