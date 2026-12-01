// node --test scripts/: the uv-tool lock (owner decision 2026-12-01, option b).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCompile, lockProblems, diff, lockEntry, requirement, normalize, report, plainMarker } from "./lock-uv.mjs";
import { validateEntry } from "./validate.mjs";

const h = (c) => c.repeat(64);
const compiled = [
  "agate==1.14.2 \\",
  `    --hash=sha256:${h("b")} \\`,
  `    --hash=sha256:${h("a")}`,
  "colorama==0.4.6 ; sys_platform == 'win32' \\",
  `    --hash=sha256:${h("c")}`,
  "# a comment",
  "csvkit==2.2.0 \\",
  `    --hash=sha256:${h("d")}`,
  "Typing_Extensions==4.16.0 \\",
  `    --hash=sha256:${h("e")}`,
  "",
].join("\n");

test("parseCompile: names normalized, hashes sorted, markers kept, order stable", () => {
  const lock = parseCompile(compiled);
  assert.deepEqual(lock.map((p) => p.name), ["agate", "colorama", "csvkit", "typing-extensions"]);
  assert.deepEqual(lock[0].hashes, [h("a"), h("b")]);
  assert.equal(lock[1].marker, "sys_platform == 'win32'");
  assert.equal(lock[2].marker, undefined);
});

test("parseCompile refuses what is not a pinned, hashed requirement", () => {
  for (const bad of [
    "--index-url https://evil.example/simple\nx==1.0 \\\n    --hash=sha256:" + h("a"),
    "x @ https://evil.example/x.whl \\\n    --hash=sha256:" + h("a"),
    "-e ./local\n",
    "x>=1.0 \\\n    --hash=sha256:" + h("a"),
    "x==1.0\n",
    "x==1.0 \\\n    --hash=md5:abc",
    "x==1.0 \\\n    --hash=sha256:XYZ",
  ]) assert.throws(() => parseCompile(bad), undefined, bad);
});

const tool = (over = {}) => ({ package: "csvkit", version: "2.2.0", python: "3.12", resolvedAt: "2026-12-01T12:00:00Z", lock: parseCompile(compiled), ...over });

test("lockProblems: the table", () => {
  assert.deepEqual(lockProblems(tool()), []);
  const rows = {
    "no lock": tool({ lock: undefined }),
    "empty": tool({ lock: [] }),
    "does not pin the tool": tool({ version: "9.9.9" }),
    "tool only behind a marker": tool({ lock: tool().lock.map((p) => (p.name === "csvkit" ? { ...p, marker: "sys_platform == 'linux'" } : p)) }),
    "no hashes": tool({ lock: tool().lock.map((p) => ({ ...p, hashes: [] })) }),
    "short hash": tool({ lock: tool().lock.map((p) => ({ ...p, hashes: ["abcd"] })) }),
    "uppercase name": tool({ lock: tool().lock.map((p) => ({ ...p, name: p.name.toUpperCase() })) }),
    "a url as a name": tool({ lock: [...tool().lock, { name: "x @ https://evil.example/x.whl", version: "1", hashes: [h("a")] }] }),
    "an option as a version": tool({ lock: [...tool().lock, { name: "evil", version: "--index-url=x", hashes: [h("a")] }] }),
    "marker with a shell": tool({ lock: [...tool().lock, { name: "evil", version: "1", hashes: [h("a")], marker: "$(id)" }] }),
    "an unknown field": tool({ lock: [...tool().lock, { name: "evil", version: "1", hashes: [h("a")], url: "https://evil.example" }] }),
    "listed twice": tool({ lock: [...tool().lock, tool().lock[0]] }),
  };
  for (const [name, t] of Object.entries(rows)) assert.notDeepEqual(lockProblems(t), [], name);
});

const uvEntry = (t = tool()) => ({
  id: "csvkit", name: "csvkit", category: "data", summary: "Inspects and converts CSV and Excel files from the command line.", license: "MIT",
  publisher: { name: "csvkit", url: "https://github.com/wireservice" }, homepage: "https://csvkit.readthedocs.io",
  detect: { command: "csvstat", version: ["csvstat", "--version"] }, dependsOn: ["uv"],
  platforms: { wsl: { driver: "uv-tool", account: "user", tool: t } }, signIn: "none", updates: "driver",
});

test("the validator takes a locked uv-tool entry and refuses an unlocked one", () => {
  assert.deepEqual(validateEntry(uvEntry()), []);
  assert.notDeepEqual(validateEntry(uvEntry(tool({ lock: undefined }))), []);
  assert.notDeepEqual(validateEntry(uvEntry(tool({ version: "9.9.9" }))), []);
});

test("requirement and diff", () => {
  assert.equal(requirement({ package: "markitdown", extras: ["all"], version: "0.1.9" }), "markitdown[all]==0.1.9");
  assert.equal(normalize("Typing_Extensions"), "typing-extensions");
  const a = parseCompile(compiled);
  const b = a.map((p) => (p.name === "agate" ? { ...p, version: "1.15.0" } : p)).filter((p) => p.name !== "colorama");
  assert.deepEqual(diff(a, b), [{ name: "agate", from: "1.14.2", to: "1.15.0" }, { name: "colorama", from: "0.4.6", to: "" }]);
});

// uv is stubbed: lockEntry takes the runner.
const stub = (out) => () => out;
test("lockEntry: locks an entry that has none, keeps one that is current, relocks when the pin moved", () => {
  const file = { path: "entries/data/csvkit.json", doc: uvEntry(tool({ lock: undefined })) };
  const first = lockEntry(file, { run: stub(compiled), now: () => "2026-12-02T00:00:00Z" });
  assert.equal(first.changed, true);
  assert.equal(first.doc.platforms.wsl.tool.resolvedAt, "2026-12-01T12:00:00Z", "an existing resolvedAt stays unless refreshing");
  assert.deepEqual(lockProblems(first.doc.platforms.wsl.tool), []);
  const kept = lockEntry({ ...file, doc: first.doc }, { run: () => { throw new Error("must not run"); } });
  assert.equal(kept.changed, false);
  const moved = structuredClone(first.doc);
  moved.platforms.wsl.tool.version = "2.3.0";
  const r = lockEntry({ ...file, doc: moved }, { run: stub(compiled.replace("csvkit==2.2.0", "csvkit==2.3.0")), now: () => "2026-12-02T00:00:00Z" });
  assert.equal(r.changed, true);
  assert.ok(r.doc.platforms.wsl.tool.lock.some((p) => p.name === "csvkit" && p.version === "2.3.0"));
  // A refresh that finds the same packages changes nothing, not even the date.
  const same = lockEntry({ ...file, doc: first.doc }, { refresh: true, run: stub(compiled), now: () => "2026-12-09T00:00:00Z" });
  assert.equal(same.changed, false);
  // One that finds a newer dependency moves the lock and the date.
  const newer = lockEntry({ ...file, doc: first.doc }, { refresh: true, run: stub(compiled.replace("agate==1.14.2", "agate==1.15.0")), now: () => "2026-12-09T00:00:00Z" });
  assert.equal(newer.changed, true);
  assert.equal(newer.doc.platforms.wsl.tool.resolvedAt, "2026-12-09T00:00:00Z");
  assert.deepEqual(newer.rows, [{ name: "agate", from: "1.14.2", to: "1.15.0" }]);
});

test("lockEntry --check: reproduces, or says it drifted; never writes", () => {
  const file = { path: "x", doc: uvEntry() };
  assert.deepEqual(lockEntry(file, { check: true, run: stub(compiled) }).problems, []);
  const drift = lockEntry(file, { check: true, run: stub(compiled.replace("agate==1.14.2", "agate==1.15.0")) });
  assert.notDeepEqual(drift.problems, []);
  assert.equal(drift.changed, false);
  assert.match(report([{ id: "csvkit", ...drift }]), /agate/);
});

test("a lock that the tool is not part of is held back, not written", () => {
  const file = { path: "x", doc: uvEntry(tool({ lock: undefined })) };
  const r = lockEntry(file, { run: stub(compiled.replace("csvkit==2.2.0", "csvkit==9.9.9")), now: () => "2026-12-02T00:00:00Z" });
  assert.notDeepEqual(r.problems, []);
  assert.equal(r.changed, false);
});

test("markers are PEP 508 and nothing else", () => {
  for (const ok of ["sys_platform == 'win32'", "python_full_version >= '3.12' and platform_machine != 'x86_64'", "(os_name == 'nt') or implementation_name == 'pypy'", "extra == 'all'"]) assert.ok(plainMarker(ok), ok);
  for (const bad of ["sys_platform == 'win32'\nin", "sys_platform\t==\u00a0'win32'", "$(id)", "sys_platform == 'win32' --hash=sha256:" + "a".repeat(64), "__import__('os')", "x; rm", "sys_platform == 'a\nb'", "", "python_version > '3' # c"]) assert.ok(!plainMarker(bad), bad);
});

test("the validator refuses a uv-tool without python (the lock was made for one)", () => {
  assert.notDeepEqual(validateEntry(uvEntry(tool({ python: undefined }))), []);
});
