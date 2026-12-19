class_name Player
extends Node2D
## Minimal player used by KIE integration tests.

signal moved(position: Vector2)

@export var speed: float = 120.0
var velocity := Vector2.ZERO


func step(delta: float) -> void:
	position += velocity * speed * delta
	moved.emit(position)
