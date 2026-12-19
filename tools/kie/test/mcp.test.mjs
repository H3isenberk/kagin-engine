// End-to-end MCP: spawn `kie mcp` over stdio like an agent host would.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fixtureRepo, mcpClient } from "./helpers/util.mjs";


test("kie mcp lists engine and intelligence tools and answers calls", async () => {
  const repo = fixtureRepo("strategy_sim");
  const c = mcpClient(repo);
  try {
    const init = await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    assert.equal(init.result.serverInfo.name, "kie");
    const names = (await c.request("tools/list", {})).result.tools.map((t) => t.name);
    for (const n of ["kie_context", "kie_search", "kie_rules_check", "kie_skill_search", "kie_sim_run", "godot_scene_tree", "godot_node_set"]) assert.ok(names.includes(n), n);
    const ctx = await c.call("kie_context", { task: "why does unrest rise with taxes", budget: 2000, paths_only: true });
    assert.match(ctx.text, /sim\/province\.gd/);
    const rules = JSON.parse((await c.call("kie_rules_check", { changed: false })).text);
    assert.equal(rules.errors, 0);
    // Engine tools fail clearly when no editor is running for the project.
    const eng = await c.call("godot_scene_tree", {});
    assert.equal(eng.isError, true);
    assert.match(eng.text, /editor|bridge|running|discovery/i);
    const unknown = await c.request("tools/call", { name: "nope", arguments: {} });
    assert.ok(unknown.error);
  } finally {
    c.close();
  }
});
