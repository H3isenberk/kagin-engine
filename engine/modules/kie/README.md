# kie editor module (planned, milestone 3)

C++ Godot editor module, built through Godot's `custom_modules` option so it lives outside
`upstream/godot`. It will hold the process supervisor for the T3 server, the Agent Studio dock
(system webview), and the Engine Intelligence Bridge (local MCP server). Editor builds only;
nothing here may be compiled into export templates.
