// Test helper: a stand-in for the Blender executable that follows KIE's request/response contract
// without Blender. FAKE_BLENDER_MODE: ok (default, echoes the request), hang, crash, fail.
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("Blender 4.5.9 LTS (fake)");
  process.exit(0);
}
const mode = process.env.FAKE_BLENDER_MODE ?? "ok";
if (mode === "hang") setInterval(() => {}, 1000);
else if (mode === "crash") {
  console.error("Segmentation fault (fake)");
  process.exit(139);
} else {
  const dash = args.indexOf("--");
  const [req, res] = args.slice(dash + 1);
  const request = JSON.parse(readFileSync(req, "utf8"));
  const out = mode === "fail" ? { ok: false, error: "ValueError: fake failure" } : { ok: true, result: { argv: args.slice(0, dash), request } };
  writeFileSync(res, JSON.stringify(out));
}
