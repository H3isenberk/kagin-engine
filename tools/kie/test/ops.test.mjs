import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { backup, listBackups, restore } from "../src/ops/backup.mjs";
import { auditLicenses, identify } from "../src/ops/licenses.mjs";
import { doctor } from "../src/ops/doctor.mjs";
import { addKnowledge } from "../src/knowledge/knowledge.mjs";
import { fixtureRepo, git, KIE_ROOT, tmp, writeFiles } from "./helpers/util.mjs";

test("backup bundles all refs and KIE state; restore only into a new folder", () => {
  const repo = fixtureRepo("strategy_sim");
  git(repo, "checkout", "-q", "-b", "feature");
  writeFiles(repo, { "sim/extra.gd": "extends RefCounted\n" });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "feature work");
  addKnowledge(repo, { kind: "decision", title: "Tax cap", body: "Tax never exceeds 0.5.", files: ["sim/province.gd"] });
  const dest = tmp();
  const b = backup(repo, { dest });
  assert.equal(b.git.refs, 2);
  assert.ok(b.kie_files >= 3, "constitution, scenario, knowledge");
  assert.equal(listBackups({ dest }).length, 1);
  assert.throws(() => restore(b.dir, repo), /new folder/);
  const target = join(tmp(), "restored");
  const r = restore(b.dir, target);
  assert.equal(git(target, "rev-parse", "HEAD").trim(), b.git.head);
  assert.ok(existsSync(join(target, "sim/extra.gd")));
  assert.ok(existsSync(join(target, ".kie/constitution.json")));
  assert.equal(r.kie_files, b.kie_files);
  // Tampered bundle is refused.
  writeFileSync(b.git.bundle, Buffer.concat([readFileSync(b.git.bundle), Buffer.from("x")]));
  assert.throws(() => restore(b.dir, join(tmp(), "again")), /checksum/);
});

test("license audit identifies components and flags copyleft and missing licenses", () => {
  const dir = tmp();
  writeFiles(dir, {
    "LICENSE": "Permission is hereby granted, free of charge, to any person",
    "addons/nice/LICENSE.md": "Permission is hereby granted, free of charge, to any person obtaining a copy",
    "addons/strong/COPYING": "GNU GENERAL PUBLIC LICENSE\n Version 3, 29 June 2007",
    "addons/bare/plugin.cfg": "[plugin]",
  });
  const r = auditLicenses(dir);
  assert.equal(r.project_license, "MIT");
  const by = Object.fromEntries(r.components.map((c) => [c.path, c.license]));
  assert.deepEqual(by, { "addons/nice": "MIT", "addons/strong": "GPL-3.0", "addons/bare": "missing" });
  assert.deepEqual(r.needs_review.map((c) => c.path).sort(), ["addons/bare", "addons/strong"]);
  assert.equal(identify("Apache License, Version 2.0"), "Apache-2.0");
  // KIE's own upstreams are MIT.
  const kie = auditLicenses(KIE_ROOT);
  for (const c of kie.components.filter((x) => x.path.startsWith("upstream/") && x.file)) assert.equal(c.license, "MIT", c.path);
});

test("doctor reports structured checks", () => {
  const r = doctor(fixtureRepo("basic2d"));
  assert.ok(r.checks.find((c) => c.name === "Node.js >= 22.13").ok);
  assert.ok(r.checks.every((c) => c.ok || c.fix));
});

test("diagnose.sh: report is written, secrets and the home path are masked, no environment dump", () => {
  const dir = tmp("kie-diag-");
  const home = process.env.HOME;
  writeFileSync(join(dir, "build-editor.log"), [`error: boom in ${home}/project/file.cpp`, "pairing token=abcDEF123456 ok", "Authorization: Bearer xyz987654321", "url?token%3Dqwe123rty", "API_KEY=sk-ant-0123456789abcdefXYZ", "password: hunter2hunter2", "scons: *** [x.o] Error 1"].join("\n") + "\n");
  execFileSync("sh", [join(KIE_ROOT, "tools", "diagnose.sh")], { env: { ...process.env, KIE_DIAG_LOGDIR: dir, KIE_TEST_ENV_SECRET: "envsecret-do-not-print" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const r = readFileSync(join(dir, "kie-diagnostic.txt"), "utf8");
  assert.match(r, /KIE diagnostic report/);
  assert.match(r, /== system ==[\s\S]*== tools ==[\s\S]*== repository ==[\s\S]*== bootstrap check ==/);
  assert.match(r, /error: boom in ~\/project\/file\.cpp/);
  assert.match(r, /scons: \*\*\* \[x\.o\] Error 1/);
  for (const leak of ["abcDEF123456", "xyz987654321", "qwe123rty", "0123456789abcdefXYZ", "hunter2", "envsecret-do-not-print", `${home}/project`]) assert.ok(!r.includes(leak), `leaked ${leak}`);
});
