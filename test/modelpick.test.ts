// spec 004 parity-pass finding: findModelPath picked the alphabetically first .gguf (Qwen2.5-0.5B before
// Qwen2.5-7B), silently serving pipeline extraction from the weakest model in the folder. The picker must
// honor the user's active model and otherwise prefer capability (largest file), never sort order.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chooseModelPath } from "../src/modelpick.ts";

function fixture(files: Record<string, number>, active?: string): string {
  const root = mkdtempSync(join(tmpdir(), "modelpick-"));
  const models = join(root, "data", "models");
  mkdirSync(models, { recursive: true });
  for (const [name, size] of Object.entries(files)) {
    writeFileSync(join(models, name), Buffer.alloc(size));
  }
  if (active !== undefined) {
    writeFileSync(join(root, "data", "settings.json"), JSON.stringify({ activeModelPath: join(models, active) }));
  }
  return root;
}

test("honors activeModelPath from settings.json when the file exists", () => {
  const root = fixture({ "small.gguf": 100, "big.gguf": 9000 }, "small.gguf");
  assert.equal(chooseModelPath(root), join(root, "data", "models", "small.gguf"));
});

test("falls back to the largest .gguf, not the alphabetically first", () => {
  const root = fixture({ "aaa-small.gguf": 100, "zzz-big.gguf": 9000, "mid.gguf": 500 });
  assert.equal(chooseModelPath(root), join(root, "data", "models", "zzz-big.gguf"));
});

test("ignores activeModelPath pointing at a missing file", () => {
  const root = fixture({ "big.gguf": 9000 }, "deleted.gguf");
  assert.equal(chooseModelPath(root), join(root, "data", "models", "big.gguf"));
});

test("returns null when no model exists", () => {
  const root = fixture({});
  assert.equal(chooseModelPath(root), null);
});

test("CAUSERIE_TEST_MODEL wins over everything", () => {
  const root = fixture({ "big.gguf": 9000 }, "big.gguf");
  const override = join(root, "data", "models", "big.gguf");
  assert.equal(chooseModelPath(root, { CAUSERIE_TEST_MODEL: override }), override);
});
