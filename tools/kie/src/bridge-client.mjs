// Client for the Engine Intelligence Bridge running inside the KIE editor.
// Protocol: newline-delimited JSON-RPC 2.0 over loopback TCP, token auth first.
import { connect } from "node:net";
import { join } from "node:path";
import { readJson } from "./project.mjs";

export class BridgeError extends Error {
  constructor(message, code, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export function discoveryPath(projectDir) {
  return join(projectDir, ".godot", "kie", "bridge.json");
}

export function readDiscovery(projectDir) {
  const d = readJson(discoveryPath(projectDir));
  if (!d || d.protocol !== "kie-bridge/1" || !d.port || !d.token) return null;
  return d;
}

export class BridgeClient {
  constructor({ host = "127.0.0.1", port, token, timeoutMs = 30000 }) {
    Object.assign(this, { host, port, token, timeoutMs });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.socket = null;
  }

  static fromProject(projectDir, opts = {}) {
    const d = readDiscovery(projectDir);
    if (!d) {
      throw new BridgeError(
        `No running KIE editor for ${projectDir}. Open the project in KIE (the bridge writes .godot/kie/bridge.json).`,
        "no_editor",
      );
    }
    return new BridgeClient({ host: d.host, port: d.port, token: d.token, ...opts });
  }

  async open() {
    await new Promise((resolve, reject) => {
      const s = connect({ host: this.host, port: this.port }, resolve);
      s.setEncoding("utf8");
      s.on("error", (e) => {
        reject(new BridgeError(`Cannot reach the KIE editor bridge: ${e.message}`, "unreachable"));
        for (const p of this.pending.values()) p.reject(e);
        this.pending.clear();
      });
      s.on("data", (chunk) => this.#onData(chunk));
      s.on("close", () => {
        for (const p of this.pending.values()) p.reject(new BridgeError("Bridge connection closed.", "closed"));
        this.pending.clear();
      });
      this.socket = s;
    });
    await this.call("auth", { token: this.token });
    return this;
  }

  #onData(chunk) {
    this.buffer += chunk;
    let nl;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new BridgeError(msg.error.message, msg.error.code, msg.error.data));
      else p.resolve(msg.result);
    }
  }

  call(method, params = {}, timeoutMs = this.timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // Approval-gated calls wait for a person, so they get a long timeout.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError(`${method} timed out after ${timeoutMs} ms`, "timeout"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  close() {
    this.socket?.end();
  }
}
