// The npm package must work once installed: npm drops symlinks, so pack it for real and load the addon from the result.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const supported = process.platform === "linux" && process.arch === "x64";
let dir = "";
let pkg = "";

before(() => {
  dir = mkdtempSync(join(tmpdir(), "souffleur-pack-"));
  const out = execFileSync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", dir], { cwd: root, encoding: "utf8" });
  execFileSync("tar", ["xzf", join(dir, out.trim().split("\n").at(-1) ?? ""), "-C", dir]);
  pkg = join(dir, "package");
});
after(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) => runWith({}, ...args);
const runWith = (env: Record<string, string>, ...args: string[]) =>
  spawnSync(process.execPath, [join(pkg, "bin/souffleur.mjs"), ...args], { encoding: "utf8", timeout: 20_000, env: { ...process.env, CZ_NATIVE_DIR: "", ...env } });

test("packaged native addon loads", { skip: !supported }, () => {
  const addon = join(pkg, "native/linux-x64/llama_addon.node");
  const env = { ...process.env, LD_LIBRARY_PATH: "" };
  const r = spawnSync(process.execPath, ["-e", "require(process.argv[1])", addon], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
});

test("package carries the engine and both licences", () => {
  for (const file of ["dist/main.js", "LICENSE", "native/llama/LICENSE.llama.cpp", "native/linux-x64/gpu/libggml-vulkan.so"]) assert.ok(existsSync(join(pkg, file)), file);
});

test("command line explains itself and rejects bad input", { skip: !supported }, () => {
  assert.match(run("--help").stdout, /Usage: souffleur/);
  assert.match(run("--version").stdout, /^\d+\.\d+\.\d+/);
  const text = join(dir, "notes.txt");
  writeFileSync(text, "x");
  for (const args of [[], ["/nonexistent.gguf"], [dir], [text], ["--unknown"]]) {
    const r = run(...args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /^souffleur: /);
  }
});

test("command line says when there is no engine for this system", () => {
  const r = runWith({ CZ_NATIVE_DIR: dir }, "model.gguf");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /supports linux-x64 only/);
});
