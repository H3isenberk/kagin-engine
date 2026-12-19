// MCP tool definitions for the Engine Intelligence Bridge. Each maps 1:1 to a bridge method.
import { BridgeClient } from "./bridge-client.mjs";
import { findProject } from "./project.mjs";

const S = (props = {}, required = []) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const bool = (description) => ({ type: "boolean", description });
const strs = (description) => ({ type: "array", items: { type: "string" }, description });
const any = (description) => ({ description });

export const ENGINE_TOOLS = [
  ["godot_info", "bridge.info", "Engine version, open project, main scene and bridge status.", S()],
  ["godot_tools", "bridge.tools", "List engine tools with risk level and whether the current policy allows, asks or denies them.", S()],
  ["godot_scene_current", "scene.current", "The scene open in the editor and all open scene tabs.", S()],
  ["godot_scene_tree", "scene.tree", "Node tree of the edited scene (name, type, path, script, child count). Prefer this over reading .tscn files.",
    S({ path: str("Node path relative to scene root. Default '.'"), depth: int("Max depth, default 3"), limit: int("Max nodes, default 200") })],
  ["godot_scene_open", "scene.open", "Open a scene in the editor.", S({ path: str("res:// path of the scene") }, ["path"])],
  ["godot_scene_save", "scene.save", "Save the edited scene.", S()],
  ["godot_scene_create", "scene.create", "Create and save a new scene with one root node, then open it.",
    S({ path: str("res:// .tscn path, must not exist"), root_type: str("Root class, default Node2D"), root_name: str("Root name"), open: bool("Open after creating, default true") }, ["path"])],
  ["godot_node_get", "node.get", "Read a node's properties. Non-JSON values are returned in Godot text syntax.",
    S({ path: str("Node path relative to scene root, '.' for root"), properties: strs("Only these properties (recommended: saves tokens)") }, ["path"])],
  ["godot_node_find", "node.find", "Find nodes in the edited scene by class (subclasses match), name wildcard or group.",
    S({ type: str("Class name"), name: str("Name pattern with * and ?"), group: str("Group"), limit: int("Max results, default 100") })],
  ["godot_node_set", "node.set", "Set a node property through the editor undo history. Arrays map to Vector2/3/4, Color, Rect2.",
    S({ path: str("Node path"), property: str("Property name"), value: any("JSON value"), godot: str("Value in Godot syntax, e.g. Vector2(1, 2); overrides value") }, ["path", "property"])],
  ["godot_node_create", "node.create", "Create a node under a parent in the edited scene (undoable).",
    S({ parent: str("Parent node path, '.' for root"), type: str("Node class"), name: str("Node name"), properties: { type: "object", description: "Initial property values" } }, ["parent", "type"])],
  ["godot_node_delete", "node.delete", "Delete a node and its children (undoable; needs approval by default).", S({ path: str("Node path") }, ["path"])],
  ["godot_node_attach_script", "node.attach_script", "Attach an existing script file to a node (undoable).",
    S({ path: str("Node path"), script: str("res:// script path") }, ["path", "script"])],
  ["godot_resource_list", "resource.list", "List project files known to the editor with their resource types.",
    S({ dir: str("res:// directory, default res://"), extensions: strs("Extensions without dot"), type: str("Resource type filter"), limit: int("Max, default 500") })],
  ["godot_resource_info", "resource.info", "Type, size and direct dependencies of a project file.", S({ path: str("res:// path") }, ["path"])],
  ["godot_project_run", "project.run", "Run the project's main scene, or one scene, from the editor.", S({ scene: str("res:// scene, default main scene") })],
  ["godot_project_stop", "project.stop", "Stop the running project.", S()],
  ["godot_project_status", "project.status", "Whether the project is running, which scene and process.", S()],
  ["godot_errors", "diag.errors", "Structured editor errors and warnings since a sequence number. Poll with since=last_seq.",
    S({ since: int("Only newer than this seq"), limit: int("Max entries, default 50"), types: strs("error, warning, script, shader") })],
  ["godot_errors_clear", "diag.clear", "Clear the captured error buffer.", S()],
  ["godot_perf_monitors", "perf.monitors", "Editor performance monitors: frame time, memory, objects, draw calls.", S()],
  ["godot_screenshot", "editor.screenshot", "Save a PNG of the editor 2D or 3D viewport and return the file path. Use only when visual check matters.",
    S({ viewport: str("2d or 3d") })],
  ["godot_undo", "editor.undo", "Undo the last editor action (for example the last change an agent made).", S()],
];

let client = null;
let clientProject = null;

async function getClient(projectDir) {
  if (client && clientProject === projectDir) return client;
  client?.close();
  client = await BridgeClient.fromProject(projectDir).open();
  clientProject = projectDir;
  client.socket.on("close", () => {
    if (client && clientProject === projectDir) client = null;
  });
  return client;
}

export function engineToolDefs(ctx) {
  return ENGINE_TOOLS.map(([name, method, description, inputSchema]) => ({
    name,
    description,
    inputSchema,
    async handler(args) {
      const projectDir = findProject(ctx.cwd);
      if (!projectDir) throw new Error(`No Godot project (project.godot) at, above or directly below ${ctx.cwd} (with several below, start the agent inside one).`);
      const c = await getClient(projectDir);
      // Approval-gated tools can wait for a person for up to 10 minutes.
      return c.call(method, args ?? {}, 600000);
    },
  }));
}
