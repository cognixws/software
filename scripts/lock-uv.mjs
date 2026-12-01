#!/usr/bin/env node
// The uv-tool lock (owner decision of 2026-12-01, option b). A uv-tool entry
// pins only its own package; everything it needs is pinned here, by hash:
// `uv pip compile --universal --generate-hashes --no-build` resolves the
// tool's requirement once and this script writes the result into the entry as
// `tool.lock` ([{ name, version, hashes: [sha256 hex…], marker? }]). The app
// installs exactly that list with `uv pip install --require-hashes --no-deps
// --no-build`: a file whose hash is not in the lock does not install, and
// nothing is resolved or built on the person's computer.
//
// It never signs, pushes or merges: the workflow (.github/workflows/lock-uv.yml)
// opens one pull request from what this leaves in the working tree, and a
// maintainer merges it. The audit table says which packages moved.
//
// Run: node scripts/lock-uv.mjs [--check] [--refresh] [--entry FILE]... [--report FILE] [--summary FILE]
//   (default)  lock the entries that have none or whose pin changed
//   --refresh  resolve again at today's date: new transitive versions, new resolvedAt
//   --check    change nothing; fail when an entry's lock is missing, does not
//              hold the pinned package, or resolves differently at its resolvedAt
// Needs `uv` on PATH (UV overrides the command, for tests).

import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { readTree, serialize, root } from "./tree.mjs";

export const MAX_PACKAGES = 400;
export const MAX_HASHES = 256;
const nameRe = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const versionRe = /^[0-9][A-Za-z0-9._+!-]{0,63}$/;
const hexRe = /^[0-9a-f]{64}$/;
// A PEP 508 environment marker, and nothing else: variables, comparison
// operators, and/or/not/in, parentheses and quoted plain strings. The app
// writes the marker into a requirements line, so a marker is never free text.
const markerTokenRe = /^(?:\s+|[()]|===|==|!=|<=|>=|~=|<|>|\b(?:and|or|not|in)\b|\b(?:python_version|python_full_version|os_name|sys_platform|platform_machine|platform_python_implementation|platform_release|platform_system|platform_version|implementation_name|implementation_version|extra)\b|'[A-Za-z0-9_.*+ ,-]{0,60}'|"[A-Za-z0-9_.*+ ,-]{0,60}")/;
export function plainMarker(m) {
  if (typeof m !== "string" || m.length === 0 || m.length > 300) return false;
  let rest = m;
  while (rest.length) {
    const t = markerTokenRe.exec(rest);
    if (!t) return false;
    rest = rest.slice(t[0].length);
  }
  return !m.includes("--");
}

// PEP 503 normalized name, the form the lock and the app compare.
export const normalize = (n) => String(n).toLowerCase().replace(/[-_.]+/g, "-");

// Parses `uv pip compile --generate-hashes --no-header --no-annotate` output
// into the entry's lock. Anything that is not a pinned requirement with at
// least one sha256 (a URL, an editable, an index option, an unpinned line) is
// refused: the lock is data, never a requirements file.
export function parseCompile(text) {
  const logical = [];
  let cur = "";
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (line.endsWith("\\")) {
      cur += line.slice(0, -1) + " ";
      continue;
    }
    logical.push(cur + line);
    cur = "";
  }
  if (cur.trim()) logical.push(cur);
  const lock = [];
  for (const l of logical) {
    const [req, ...rest] = l.trim().split(/\s+--hash=/);
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;]+)\s*(?:;\s*(.+))?$/.exec(req.trim());
    if (!m) throw new Error(`not a pinned requirement: ${l.slice(0, 80)}`);
    const hashes = rest.map((h) => h.trim().replace(/^sha256:/, ""));
    if (!hashes.length || !hashes.every((h) => hexRe.test(h))) throw new Error(`${m[1]}==${m[2]}: no sha256 hashes, or one that is not`);
    const item = { name: normalize(m[1]), version: m[2], hashes: [...new Set(hashes)].sort() };
    if (m[3]) item.marker = m[3].trim();
    lock.push(item);
  }
  lock.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.marker === b.marker ? 0 : (a.marker ?? "") < (b.marker ?? "") ? -1 : 1));
  return lock;
}

// What the lock must satisfy before it is written or accepted. Mirrors the
// app's validateUvTool (internal/software/catalog.go).
export function lockProblems(t) {
  const out = [];
  const lock = t.lock;
  if (!Array.isArray(lock) || lock.length === 0) return ["no lock"];
  if (lock.length > MAX_PACKAGES) out.push(`more than ${MAX_PACKAGES} packages`);
  const seen = new Set();
  for (const p of lock) {
    const id = `${p?.name}==${p?.version}`;
    if (!p || typeof p.name !== "string" || !nameRe.test(p.name) || p.name !== normalize(p.name)) out.push(`${id}: name is not a normalized PyPI name`);
    if (typeof p?.version !== "string" || !versionRe.test(p.version)) out.push(`${id}: version is not a plain version`);
    if (!Array.isArray(p?.hashes) || !p.hashes.length || p.hashes.length > MAX_HASHES || !p.hashes.every((h) => typeof h === "string" && hexRe.test(h))) out.push(`${id}: hashes are SHA-256 hex, at least one`);
    if (p?.marker !== undefined && !plainMarker(p.marker)) out.push(`${id}: marker is not a plain environment marker`);
    for (const k of Object.keys(p ?? {})) if (!["name", "version", "hashes", "marker"].includes(k)) out.push(`${id}: unknown field ${k}`);
    const key = `${p?.name}|${p?.marker ?? ""}`;
    if (seen.has(key)) out.push(`${id}: listed twice`);
    seen.add(key);
  }
  if (!lock.some((p) => p.name === normalize(t.package) && p.version === t.version && !p.marker)) out.push(`the lock does not pin ${t.package}==${t.version}`);
  return out;
}

export const requirement = (t) => `${t.package}${t.extras?.length ? `[${t.extras.join(",")}]` : ""}==${t.version}`;

// uv's compile for one tool, at the instant `at` (RFC 3339, UTC).
export function compile(t, at, run = execFileSync) {
  const dir = mkdtempSync(join(tmpdir(), "lock-uv-"));
  try {
    const input = join(dir, "requirements.in");
    writeFileSync(input, requirement(t) + "\n");
    const args = ["pip", "compile", "--universal", "--generate-hashes", "--no-header", "--no-annotate", "--no-build", "--no-config", "--quiet", "--exclude-newer", at];
    if (t.python) args.push("--python-version", t.python);
    args.push(input);
    const out = run(process.env.UV || "uv", args, { encoding: "utf8", maxBuffer: 64 << 20, env: cleanEnv() });
    return parseCompile(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// uv settings of the curator's own machine never steer the lock.
function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("UV_") || k === "UV_CACHE_DIR"));
}

const key = (p) => `${p.name}|${p.marker ?? ""}`;
export function diff(oldLock = [], next) {
  const before = new Map(oldLock.map((p) => [key(p), p]));
  const after = new Map(next.map((p) => [key(p), p]));
  const rows = [];
  for (const [k, p] of after) {
    const o = before.get(k);
    if (!o) rows.push({ name: p.name, from: "", to: p.version });
    else if (o.version !== p.version) rows.push({ name: p.name, from: o.version, to: p.version });
    else if (JSON.stringify(o.hashes) !== JSON.stringify(p.hashes)) rows.push({ name: p.name, from: p.version, to: `${p.version} (hashes)` });
  }
  for (const [k, p] of before) if (!after.has(k)) rows.push({ name: p.name, from: p.version, to: "" });
  return rows.sort((a, b) => (a.name < b.name ? -1 : 1));
}

const nowUtc = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");

// The entries that carry a uv-tool, from the tree (or the files named).
export function uvEntries(only = []) {
  const { files } = readTree();
  return files.filter((f) => f.kind === "entry" && (only.length === 0 || only.includes(f.path))).filter((f) => f.doc.platforms?.wsl?.driver === "uv-tool" || Object.values(f.doc.platforms ?? {}).some((p) => p.driver === "uv-tool"));
}

// One entry: returns { changed, rows, note, doc }.
export function lockEntry(file, { refresh = false, check = false, now = nowUtc, run = execFileSync } = {}) {
  const doc = structuredClone(file.doc);
  const plat = Object.values(doc.platforms).find((p) => p.driver === "uv-tool");
  const t = plat.tool;
  const hasLock = Array.isArray(t.lock) && t.lock.length > 0;
  const stale = hasLock && !t.lock.some((p) => p.name === normalize(t.package) && p.version === t.version && !p.marker);
  if (hasLock && !stale && !refresh) {
    const problems = lockProblems(t);
    if (!check) return { changed: false, rows: [], note: problems.length ? problems.join("; ") : "lock kept", doc, problems };
    // --check: the lock is what uv resolves at its own resolvedAt.
    const again = compile(t, t.resolvedAt, run);
    const rows = diff(t.lock, again);
    return { changed: false, rows, note: rows.length ? "the lock does not match a fresh resolution at resolvedAt" : "lock reproduces", doc, problems: [...problems, ...(rows.length ? ["lock differs from a fresh resolution at resolvedAt"] : [])] };
  }
  if (check) return { changed: false, rows: [], note: hasLock ? "the lock does not pin the entry's version" : "no lock", doc, problems: [hasLock ? "stale lock" : "no lock"] };
  const was = t.resolvedAt;
  const at = refresh || !was ? now() : was;
  const lock = compile(t, at, run);
  const rows = diff(t.lock, lock);
  // A refresh that finds nothing new changes nothing, not even the date: no
  // pull request every week for a lock that did not move.
  if (hasLock && !stale && rows.length === 0) return { changed: false, rows, note: "lock current", doc: file.doc, problems: lockProblems(t) };
  t.lock = lock;
  t.resolvedAt = at;
  const problems = lockProblems(t);
  if (problems.length) return { changed: false, rows, note: problems.join("; "), doc: file.doc, problems };
  return { changed: true, rows, note: `${lock.length} packages`, doc, problems: [] };
}

export function report(results) {
  const lines = ["## uv-tool locks", ""];
  for (const r of results) {
    lines.push(`### ${r.id}`, "", r.problems?.length ? `Held back: ${r.problems.join("; ")}` : r.note, "");
    if (r.rows.length) {
      lines.push("| package | from | to |", "|---|---|---|");
      for (const row of r.rows) lines.push(`| ${row.name} | ${row.from || "new"} | ${row.to || "removed"} |`);
      lines.push("");
    }
  }
  return lines.join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const flag = (f) => argv.includes(f);
  const val = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : "");
  const only = argv.flatMap((a, i) => (a === "--entry" ? [argv[i + 1]] : []));
  const check = flag("--check");
  const results = [];
  let changedAny = false;
  let failed = false;
  for (const f of uvEntries(only)) {
    let r;
    try {
      r = lockEntry(f, { refresh: flag("--refresh"), check });
    } catch (err) {
      r = { changed: false, rows: [], note: String(err.message).split("\n")[0], problems: [String(err.message).split("\n")[0]], doc: f.doc };
    }
    results.push({ id: f.doc.id, ...r });
    if (r.problems?.length) failed = true;
    else if (r.changed) {
      writeFileSync(join(root, f.path), serialize(r.doc));
      changedAny = true;
    }
  }
  const md = report(results);
  console.log(md);
  if (val("--report")) writeFileSync(val("--report"), md);
  if (val("--summary")) writeFileSync(val("--summary"), JSON.stringify({ changed: changedAny, held: results.filter((r) => r.problems?.length).map((r) => r.id) }));
  if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `changed=${changedAny}\n`, { flag: "a" });
  process.exit(failed && (check || !changedAny) ? 1 : 0);
}
