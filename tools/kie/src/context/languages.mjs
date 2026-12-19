// Language detection, symbol extraction and dependency extraction.
// Deterministic regex parsers: good enough to locate symbols and imports without
// a model or a compiler. Each symbol: { name, kind, line } (1-based line).

const EXT_LANG = {
  gd: "gdscript", tscn: "godot-scene", tres: "godot-resource", godot: "godot-project", gdshader: "shader", gdshaderinc: "shader",
  cpp: "cpp", cc: "cpp", cxx: "cpp", c: "c", h: "cpp", hpp: "cpp", hh: "cpp", inl: "cpp", mm: "objcpp", m: "objc",
  cs: "csharp", py: "python", js: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", tsx: "typescript", jsx: "javascript",
  md: "markdown", json: "json", yaml: "yaml", yml: "yaml", toml: "toml", cfg: "config", ini: "config", glsl: "shader", hlsl: "shader",
  gdextension: "config", txt: "text", rs: "rust", go: "go", java: "java", lua: "lua", sh: "shell",
};

export function detectLanguage(path) {
  const base = path.split("/").pop();
  if (base === "SConstruct" || base === "SCsub") return "python";
  if (base === "CMakeLists.txt") return "cmake";
  const ext = base.includes(".") ? base.split(".").pop().toLowerCase() : "";
  return EXT_LANG[ext] ?? null;
}

const lineOf = (text, index) => {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
};

function collect(text, re, kind, group = 1) {
  const out = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text))) {
    // Position of the name itself: patterns starting with ^\s* also match the blank lines before a declaration.
    if (m[group]) out.push({ name: m[group], kind, index: m.index + Math.max(0, m[0].indexOf(m[group])) });
  }
  return out;
}

const CPP_KEYWORDS = new Set(["if", "for", "while", "switch", "return", "sizeof", "catch", "static_assert", "defined", "decltype", "alignof"]);

export function extractSymbols(lang, text) {
  let found = [];
  switch (lang) {
    case "gdscript":
      found = [
        ...collect(text, /^class_name\s+(\w+)/gm, "class"),
        ...collect(text, /^\s*class\s+(\w+)/gm, "class"),
        ...collect(text, /^\s*(?:static\s+)?func\s+(\w+)/gm, "function"),
        ...collect(text, /^signal\s+(\w+)/gm, "signal"),
        ...collect(text, /^enum\s+(\w+)/gm, "enum"),
        ...collect(text, /^(?:@\w+(?:\([^)]*\))?\s+)*(?:const|var)\s+(\w+)/gm, "variable"),
      ];
      break;
    case "cpp":
    case "c":
    case "objcpp":
      found = [
        ...collect(text, /^\s*(?:class|struct)\s+(?:[A-Z_]+_API\s+)?(\w+)\s*(?:final\s*)?[:{]/gm, "class"),
        ...collect(text, /^\s*enum\s+(?:class\s+)?(\w+)/gm, "enum"),
        ...collect(text, /^\s*#define\s+(\w+)/gm, "macro"),
        // Out-of-class definitions: Type Class::method(
        ...collect(text, /^[\w:<>,*&\s]*?\b(\w+::~?\w+)\s*\([^;]*?\)\s*(?:const\s*)?(?:override\s*)?\{/gm, "function"),
        // Free functions and in-class declarations at shallow indentation.
        ...collect(text, /^(?:\t| {0,4})?(?:static\s+|virtual\s+|inline\s+|_FORCE_INLINE_\s+|constexpr\s+)*[\w:<>,*&]+[\s*&]+(\w+)\s*\([^;{)]*\)\s*(?:const\s*)?(?:override\s*)?[;{]/gm, "function"),
      ].filter((s) => !CPP_KEYWORDS.has(s.name.split("::").pop()));
      break;
    case "csharp":
      found = [
        ...collect(text, /\b(?:class|interface|struct|record|enum)\s+(\w+)/g, "class"),
        ...collect(text, /^\s*(?:public|private|protected|internal|static|virtual|override|async|\s)+[\w<>\[\],]+\s+(\w+)\s*\(/gm, "function"),
      ];
      break;
    case "python":
      found = [...collect(text, /^\s*class\s+(\w+)/gm, "class"), ...collect(text, /^\s*(?:async\s+)?def\s+(\w+)/gm, "function")];
      break;
    case "javascript":
    case "typescript":
      found = [
        ...collect(text, /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(\w+)/gm, "class"),
        ...collect(text, /^\s*(?:export\s+)?(?:async\s+)?function\*?\s+(\w+)/gm, "function"),
        ...collect(text, /^\s*(?:export\s+)?(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>/gm, "function"),
        ...collect(text, /^\s*(?:export\s+)?(?:interface|type|enum)\s+(\w+)/gm, "type"),
      ];
      break;
    case "godot-scene":
      found = collect(text, /^\[node name="([^"]+)"/gm, "node");
      break;
    case "shader":
      found = collect(text, /^\s*(?:void|float|vec[234]|mat[234]|int|bool)\s+(\w+)\s*\(/gm, "function");
      break;
    case "markdown":
      found = collect(text, /^#{1,4}\s+(.+?)\s*$/gm, "heading");
      break;
    case "rust":
      found = [...collect(text, /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+(\w+)/gm, "class"), ...collect(text, /^\s*(?:pub\s+)?fn\s+(\w+)/gm, "function")];
      break;
  }
  // Sort by position, dedupe identical name+line, compute line numbers in one pass.
  found.sort((a, b) => a.index - b.index);
  const out = [];
  let line = 1;
  let pos = 0;
  const seen = new Set();
  for (const s of found) {
    for (; pos < s.index; pos++) if (text.charCodeAt(pos) === 10) line++;
    const key = `${s.name}@${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: s.name, kind: s.kind, line });
  }
  return out;
}

/** Raw import specifiers; resolved to files by the indexer. */
export function extractImports(lang, text) {
  const out = [];
  const add = (re, g = 1) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) out.push(m[g]);
  };
  switch (lang) {
    case "gdscript":
      add(/(?:preload|load)\(\s*"([^"]+)"\s*\)/g);
      add(/^extends\s+"([^"]+)"/gm);
      add(/^extends\s+(\w+)/gm); // class_name reference, resolved later
      break;
    case "godot-scene":
    case "godot-resource":
      add(/\[ext_resource[^\]]*path="([^"]+)"/g);
      break;
    case "godot-project":
      add(/"(res:\/\/[^"]+)"/g);
      break;
    case "cpp":
    case "c":
    case "objcpp":
      add(/^\s*#\s*(?:include|import)\s*"([^"]+)"/gm);
      break;
    case "csharp":
      break;
    case "python":
      add(/^\s*from\s+([\w.]+)\s+import/gm);
      add(/^\s*import\s+([\w.]+)/gm);
      break;
    case "javascript":
    case "typescript":
      add(/\bfrom\s+["']([^"']+)["']/g);
      add(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g);
      add(/\brequire\(\s*["']([^"']+)["']\s*\)/g);
      break;
    case "config":
      add(/"(res:\/\/[^"]+)"/g);
      break;
    case "markdown":
      add(/\]\(([^)#\s]+\.(?:md|gd|cpp|h|cs|tscn))\)/g);
      break;
  }
  return out;
}

export { lineOf };
