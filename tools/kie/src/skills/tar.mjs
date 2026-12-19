// Minimal ustar + gzip reader/writer for .kieskill packages (regular files only).
import { gunzipSync, gzipSync } from "node:zlib";

const BLOCK = 512;

function header(name, size, mtime) {
  const h = Buffer.alloc(BLOCK, 0);
  let prefix = "";
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf("/", 154);
    if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new Error(`Path too long for tar: ${name}`);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, 8);
  h.write("0000000\0", 108, 8);
  h.write("0000000\0", 116, 8);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, 12);
  h.write(Math.floor(mtime).toString(8).padStart(11, "0") + "\0", 136, 12);
  h.write("        ", 148, 8);
  h.write("0", 156, 1);
  h.write("ustar\0", 257, 6);
  h.write("00", 263, 2);
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}

/** files: [{ path, data: Buffer }] sorted for reproducible output. mtime fixed for determinism. */
export function packTarGz(files, mtime = 0) {
  const parts = [];
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    parts.push(header(f.path, f.data.length, mtime), f.data);
    const pad = (BLOCK - (f.data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return gzipSync(Buffer.concat(parts), { level: 9 });
}

export function unpackTarGz(buf) {
  const tar = gunzipSync(buf);
  const files = [];
  let off = 0;
  while (off + BLOCK <= tar.length) {
    const h = tar.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) break;
    const str = (a, l) => h.subarray(a, a + l).toString("utf8").replace(/\0.*$/s, "");
    const name = str(0, 100);
    const prefix = str(345, 155);
    const size = parseInt(str(124, 12).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 48);
    off += BLOCK;
    const path = prefix ? `${prefix}/${name}` : name;
    if (type === "0" || type === "\0") {
      if (path.split("/").some((seg) => seg === ".." ) || path.startsWith("/")) throw new Error(`Unsafe path in package: ${path}`);
      files.push({ path, data: Buffer.from(tar.subarray(off, off + size)) });
    }
    off += Math.ceil(size / BLOCK) * BLOCK;
  }
  return files;
}
