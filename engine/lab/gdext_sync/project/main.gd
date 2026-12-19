extends Node
# The extension (kie_gdext_sync) steps its simulation every frame and quits when done.
# If it never loads or never finishes, report that instead of hanging.

func _ready() -> void:
	await get_tree().create_timer(600.0).timeout
	print('KIE_GDEXT_SYNC {"kie_gdext_sync":1,"ok":false,"error":"extension did not finish (not loaded?)"}')
	get_tree().quit(2)
