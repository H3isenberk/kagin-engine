// License auditor: finds third-party code in a game project and reports its license, so
// nothing ships without attribution. Heuristic and local; it is not legal advice.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const LICENSE_FILES = /^(LICEN[SC]E|COPYING|NOTICE)(\.(md|txt))?$/i;
const PATTERNS = [
  ["MIT", /Permission is hereby granted, free of charge/i],
  ["Apache-2.0", /Apache License,?\s+Version 2\.0/i],
  ["BSD-3-Clause", /Neither the name of .* nor the names of its\s+contributors/is],
  ["BSD-2-Clause", /Redistributions in binary form must reproduce/i],
  ["MPL-2.0", /Mozilla Public License,?\s+(v\.|version)\s*2\.0/i],
  ["GPL-3.0", /GNU GENERAL PUBLIC LICENSE\s+Version 3/i],
  ["GPL-2.0", /GNU GENERAL PUBLIC LICENSE\s+Version 2/i],
  ["LGPL", /GNU LESSER GENERAL PUBLIC LICENSE/i],
  ["CC0-1.0", /CC0 1\.0|Creative Commons Zero/i],
  ["CC-BY-4.0", /Creative Commons Attribution 4\.0/i],
  ["Unlicense", /This is free and unencumbered software released into the public domain/i],
  ["Zlib", /This software is provided 'as-is', without any express or implied\s+warranty/i],
];
// Copyleft licenses need a person's decision before shipping in a closed game.
const NEEDS_REVIEW = new Set(["GPL-3.0", "GPL-2.0", "LGPL", "unknown", "missing"]);

export function identify(text) {
  for (const [id, re] of PATTERNS) if (re.test(text)) return id;
  return "unknown";
}

function licenseIn(dir) {
  if (!existsSync(dir)) return null;
  const f = readdirSync(dir).find((x) => LICENSE_FILES.test(x));
  if (!f) return null;
  return { file: f, license: identify(readFileSync(join(dir, f), "utf8")) };
}

/** Audit addons/*, native/*-style vendored folders and asset packs that carry license files. */
export function auditLicenses(root) {
  const components = [];
  const consider = (rel) => {
    const l = licenseIn(join(root, rel));
    components.push({ path: rel, license: l?.license ?? "missing", file: l ? `${rel}/${l.file}` : null });
  };
  for (const top of ["addons", "thirdparty", "third_party", "vendor", "native/thirdparty"]) {
    const d = join(root, top);
    if (!existsSync(d)) continue;
    for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".")) consider(`${top}/${e.name}`);
  }
  // Submodules are third-party by definition.
  if (existsSync(join(root, ".gitmodules"))) {
    for (const m of readFileSync(join(root, ".gitmodules"), "utf8").matchAll(/path\s*=\s*(.+)/g)) {
      const rel = m[1].trim();
      if (!components.some((c) => c.path === rel)) consider(rel);
    }
  }
  const project = licenseIn(root);
  return {
    project_license: project?.license ?? "missing",
    components,
    needs_review: components.filter((c) => NEEDS_REVIEW.has(c.license)),
    note: "Heuristic detection from license files. A person decides what ships; this is not legal advice.",
  };
}
