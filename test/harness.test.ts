// Unit check for the harness argument contract (spec 004 T009); the model-loading path is exercised by harness/run-g1.sh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const harness = fileURLToPath(new URL("../src/harness.ts", import.meta.url));

test("harness reports a missing argument as a HARNESS error line and exit 2", () => {
  const r = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", harness], { encoding: "utf8" });
  assert.equal(r.status, 2);
  const line = JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}");
  assert.equal(line.code, "HARNESS");
  assert.match(line.message, /missing --native-dir/);
});
