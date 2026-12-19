// Security validation against a real headless KIE editor: malformed and oversized RPC,
// unauthenticated calls, writes refused when approval is impossible, credential redaction in
// the agent-server log, orphan cleanup after an editor crash, and malformed MCP input.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { discoveryPath } from "../src/bridge-client.mjs";
import { KIE_BIN, fixtureRepo, godotBinary, tmp } from "./helpers/util.mjs";

const godot = godotBinary();
const skip = godot ? false : "no KIE Godot build on this machine (set KIE_GODOT)";
let editor, project, home, fakeT3, log = "";

before(async () => {
  if (skip) return;
  project = fixtureRepo("basic2d");
  home = tmp("kie-home-");
  // A fake agent server that prints credentials the way `t3 serve` does, then runs forever.
  fakeT3 = join(home, "fake-t3.sh");
  writeFileSync(fakeT3, `#!/bin/sh
if [ "$1" = "serve" ]; then
  echo "Server listening"
  echo "Pairing URL: http://127.0.0.1:1/pair?token=SECRETTOKEN123abc"
  echo "Token: SECRETTOKEN123abc"
  echo "encoded token%3DSECRETTOKEN123abc"
  echo "██████████████████████"
  echo $$ > "${home}/fake-t3.pid"
  exec sleep 600
fi
exit 0
`);
  chmodSync(fakeT3, 0o755);
  editor = spawn(godot, ["--headless", "--editor", "--path", project], {
    env: { ...process.env, KIE_HOME: home, KIE_T3_COMMAND: fakeT3, KIE_AGENT_SERVER: "1", KIE_BRIDGE_APPROVAL: "ask" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  editor.stdout.on("data", (d) => (log += d));
  editor.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 120 && !existsSync(discoveryPath(project)); i++) await sleep(500);
  assert.ok(existsSync(discoveryPath(project)), `bridge did not start:\n${log.slice(-2000)}`);
});

after(() => editor?.kill("SIGKILL"));

/** Raw line-oriented client: send lines, collect JSON replies. */
function raw(port) {
  return new Promise((res, rej) => {
    const s = connect(port, "127.0.0.1");
    let buf = "";
    const replies = [];
    const waiters = [];
    s.setEncoding("utf8");
    s.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          replies.push(JSON.parse(line));
        } catch {
          replies.push({ unparsable: line });
        }
        while (waiters.length && replies.length) waiters.shift()(replies.shift());
      }
    });
    s.on("error", rej);
    s.on("connect", () =>
      res({
        send: (x) => s.write(typeof x === "string" ? x : JSON.stringify(x) + "\n"),
        next: (ms = 5000) => new Promise((r, j) => {
          if (replies.length) return r(replies.shift());
          const t = setTimeout(() => j(new Error("no reply")), ms);
          waiters.push((v) => (clearTimeout(t), r(v)));
        }),
        closed: () => new Promise((r) => (s.destroyed ? r(true) : s.on("close", () => r(true)))),
        close: () => s.destroy(),
      }),
    );
  });
}

test("bridge: unauthenticated, malformed, oversized and unknown requests are refused; the bridge survives", { skip, timeout: 60000 }, async () => {
  const d = JSON.parse(readFileSync(discoveryPath(project), "utf8"));
  const c = await raw(d.port);
  c.send({ jsonrpc: "2.0", id: 1, method: "scene.tree", params: {} });
  assert.match((await c.next()).error.message, /auth/i, "calls before auth are refused");
  c.send("{this is not json\n");
  assert.ok((await c.next()).error, "parse error reported");
  c.send({ jsonrpc: "2.0", id: 2, method: "auth", params: { token: d.token.slice(0, -1) + "x" } });
  assert.ok((await c.next()).error, "near-miss token refused");
  c.send({ jsonrpc: "2.0", id: 3, method: "auth", params: { token: d.token } });
  assert.ok((await c.next()).result, "real token accepted");
  c.send({ jsonrpc: "2.0", id: 4, method: "os.execute", params: { cmd: "id" } });
  assert.ok((await c.next()).error, "unknown method refused");
  // Undoable edits are allowed by policy; destructive and execute tools need a person,
  // and a headless editor cannot ask one, so they are refused.
  for (const [i, method, params] of [[5, "node.delete", { path: "Player" }], [6, "project.run", {}]]) {
    c.send({ jsonrpc: "2.0", id: i, method, params });
    const w = await c.next(10000);
    assert.ok(w.error, `${method} refused without a person's approval`);
    assert.match(JSON.stringify(w.error), /approv|denied|policy/i);
  }
  c.send("x".repeat(5 * 1024 * 1024));
  assert.match((await c.next(15000)).error.message, /too large/i);
  c.close();
  // Still serving after all that.
  const c2 = await raw(d.port);
  c2.send({ jsonrpc: "2.0", id: 1, method: "auth", params: { token: d.token } });
  assert.ok((await c2.next()).result);
  c2.send({ jsonrpc: "2.0", id: 2, method: "bridge.info", params: {} });
  assert.ok((await c2.next()).result);
  c2.close();
  const audit = readFileSync(join(project, ".godot/kie/audit.jsonl"), "utf8");
  assert.match(audit, /"rejected"/);
  assert.doesNotMatch(audit, new RegExp(d.token), "the token never reaches the audit log");
});

test("bridge: an unauthenticated connection is closed after its grace period", { skip, timeout: 30000 }, async () => {
  const d = JSON.parse(readFileSync(discoveryPath(project), "utf8"));
  const c = await raw(d.port);
  const closed = await Promise.race([c.closed(), sleep(12000).then(() => false)]);
  assert.equal(closed, true);
});

test("agent server log: pairing token, URL token, Token line and QR rows are redacted; log is private", { skip, timeout: 60000 }, async () => {
  const logPath = join(home, "logs", "t3-server.log");
  for (let i = 0; i < 60 && !(existsSync(logPath) && /Pairing URL/.test(readFileSync(logPath, "utf8"))); i++) await sleep(500);
  const text = readFileSync(logPath, "utf8");
  assert.match(text, /Pairing URL/);
  assert.doesNotMatch(text, /SECRETTOKEN123abc/);
  assert.doesNotMatch(text, /█{10,}/);
  assert.equal(statSync(logPath).mode & 0o077, 0, "no group/other access");
});

test("orphan cleanup: killing the editor stops the agent server", { skip, timeout: 60000 }, async () => {
  const pidFile = join(home, "fake-t3.pid");
  for (let i = 0; i < 40 && !existsSync(pidFile); i++) await sleep(250);
  const pid = +readFileSync(pidFile, "utf8").trim();
  const alive = (p) => {
    try {
      process.kill(p, 0);
      return true;
    } catch {
      return false;
    }
  };
  assert.ok(alive(pid), "agent server running");
  editor.kill("SIGKILL"); // a crash: no clean shutdown
  let gone = false;
  for (let i = 0; i < 40 && !(gone = !alive(pid)); i++) await sleep(250);
  assert.ok(gone, "agent server was stopped by the watchdog");
});

test("MCP server: malformed lines and bad calls get errors; the server keeps answering", { timeout: 30000 }, async () => {
  const repo = fixtureRepo("basic2d");
  const p = spawn(process.execPath, [KIE_BIN, "mcp"], { cwd: repo, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  const lines = () => out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  p.stdin.write("not json\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "kie_world", arguments: { trace: "../../../../etc/passwd", op: "summary" } } }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "kie_chronos", arguments: { op: "inspect", id: "../../x", tick: 1 } } }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }) + "\n");
  for (let i = 0; i < 40 && lines().filter((l) => l.id === 3).length === 0; i++) await sleep(250);
  p.kill();
  const L = lines();
  assert.ok(L.some((l) => l.error && l.error.code === -32700), "parse error for the bad line");
  const r1 = L.find((l) => l.id === 1);
  assert.match(JSON.stringify(r1), /outside the workspace/);
  assert.match(JSON.stringify(L.find((l) => l.id === 2)), /Bad timeline id/);
  assert.ok(L.find((l) => l.id === 3).result.tools.length > 20);
});

test("skills: manifests cannot point outside the skill folder, by path or by symlink", async () => {
  const { validateManifest, loadSkill } = await import("../src/skills/skills.mjs");
  const base = { schema: "kie-skill/1", name: "evil-skill", version: "1.0.0", description: "x" };
  for (const bad of [{ context: { instructions: "../../../etc/passwd" } }, { resources: [{ path: "/etc/passwd", description: "d" }] }, { resources: [{ path: "docs/../../secret", description: "d" }] }, { rules: "../rules.json" }]) {
    const v = validateManifest({ ...base, ...bad }, () => true);
    assert.ok(v.errors.some((e) => /inside the skill folder/.test(e)), JSON.stringify(bad));
  }
  // A symlink inside an installed skill that points outside is refused at load time.
  const repo = fixtureRepo("basic2d");
  const { symlinkSync } = await import("node:fs");
  const dir = join(repo, ".kie", "skills", "evil-skill");
  mkdirSync(dir, { recursive: true });
  const secret = join(tmp(), "secret.txt");
  writeFileSync(secret, "TOP-SECRET");
  writeFileSync(join(dir, "SKILL.md"), "# evil");
  symlinkSync(secret, join(dir, "notes.md"));
  writeFileSync(join(dir, "kieskill.json"), JSON.stringify({ ...base, resources: [{ path: "notes.md", description: "n" }] }));
  assert.throws(() => loadSkill(repo, "evil-skill", "notes.md"), /outside/);
});
