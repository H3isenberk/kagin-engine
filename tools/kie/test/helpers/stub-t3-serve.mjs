#!/usr/bin/env node
// A stand-in for `t3 serve` and `t3 pair`, for checking the editor's embedded Agent Studio
// view without a real T3 Code runtime. It is NOT T3 Code: it serves one test page on loopback.
// Use: KIE_T3_COMMAND=<this file> KIE_HOME=<scratch folder> <KIE editor> --editor --path <project>
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.indexOf(name) >= 0 ? argv[argv.indexOf(name) + 1] : fallback);
const baseDir = opt("--base-dir", "/tmp/stub-t3");
mkdirSync(baseDir, { recursive: true });
const portFile = join(baseDir, "stub-port");

if (argv[0] === "pair") {
  if (!existsSync(portFile)) {
    console.error("stub server is not running");
    process.exit(1);
  }
  console.log(`Pairing URL: http://127.0.0.1:${readFileSync(portFile, "utf8").trim()}/pair?token=stub-token-123`);
  process.exit(0);
}
if (argv[0] !== "serve") process.exit(3);

const port = Number(opt("--port", "0"));
const page = (paired) => `<!doctype html><html><head><meta charset="utf-8"><title>KIE stub Agent Studio</title>
<style>body{font:15px -apple-system,sans-serif;background:#16181d;color:#e6e6e6;margin:0;padding:24px}
h1{font-size:20px}input,textarea{font:inherit;background:#22252c;color:inherit;border:1px solid #444;padding:6px;width:60%}
a{color:#7ab8ff}#corner{position:fixed;right:8px;bottom:8px;color:#8f8}#tl{position:fixed;left:8px;top:4px;color:#8f8}</style></head>
<body><div id="tl">TOP-LEFT</div><h1>KIE stub Agent Studio (not T3 Code)</h1>
<p id="paired">${paired ? "PAIRED: token received" : "not paired"}</p>
<p>Typing test: <input id="t" placeholder="type here, try Cmd+A / Cmd+C / Cmd+V"></p>
<p><textarea id="ta" rows="3"></textarea></p>
<p>Clock (proves the page is live): <b id="clock">-</b></p>
<p>Size: <b id="size">-</b></p>
<p><a href="https://example.com/">External link (must open in the browser, not here)</a></p>
<p><a href="/second">Loopback link (must open here)</a></p>
<div id="corner">BOTTOM-RIGHT</div>
<script>setInterval(()=>{clock.textContent=new Date().toLocaleTimeString();size.textContent=innerWidth+" x "+innerHeight+" @"+devicePixelRatio},500)</script>
</body></html>`;

const server = createServer((req, res) => {
  console.log(`${new Date().toISOString()} ${req.method} ${req.url.replace(/token=[^&]*/, "token=<redacted>")}`);
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(page(req.url.startsWith("/pair")));
});
server.listen(port, "127.0.0.1", () => {
  writeFileSync(portFile, String(server.address().port));
  console.log(`stub t3 serve listening on 127.0.0.1:${server.address().port}`);
});
process.on("SIGTERM", () => process.exit(0));
