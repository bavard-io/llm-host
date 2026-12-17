// spec 004 parity-pass finding: findModelPath picked the alphabetically first .gguf (Qwen2.5-0.5B before
// Qwen2.5-7B), silently serving pipeline extraction from the weakest model in the folder. The picker must
// honor the user's active model and otherwise prefer capability (largest file), never sort order.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chooseModelPath } from "../src/modelpick.ts";

function fixture(files: Record<string, number>, active?: string): { root: string; models: string } {
  const root = mkdtempSync(join(tmpdir(), "modelpick-"));
  const models = join(root, "models");
  mkdirSync(models, { recursive: true });
  for (const [name, size] of Object.entries(files)) {
    writeFileSync(join(models, name), Buffer.alloc(size));
  }
  if (active !== undefined) {
    writeFileSync(join(root, "settings.json"), JSON.stringify({ activeModelPath: join(models, active) }));
  }
  return { root, models };
}

test("honors activeModelPath from the current settings.json layout when the file exists", () => {
  const { root, models } = fixture({ "small.gguf": 100, "big.gguf": 9000 }, "small.gguf");
  assert.equal(chooseModelPath(root), join(models, "small.gguf"));
});

test("honors an active model browsed outside the model library", () => {
  const { root } = fixture({ "small.gguf": 100 });
  const outside = join(root, "outside.gguf");
  writeFileSync(outside, Buffer.alloc(10));
  writeFileSync(join(root, "settings.json"), JSON.stringify({ activeModelPath: outside }));
  assert.equal(chooseModelPath(root), outside);
});

test("falls back to the largest .gguf, not the alphabetically first", () => {
  const { root, models } = fixture({ "aaa-small.gguf": 100, "zzz-big.gguf": 9000, "mid.gguf": 500 });
  assert.equal(chooseModelPath(root), join(models, "zzz-big.gguf"));
});

test("ignores activeModelPath pointing at a missing file", () => {
  const { root, models } = fixture({ "big.gguf": 9000 }, "deleted.gguf");
  assert.equal(chooseModelPath(root), join(models, "big.gguf"));
});

test("returns null when no model exists", () => {
  const { root } = fixture({});
  assert.equal(chooseModelPath(root), null);
});

test("CAUSERIE_TEST_MODEL wins over everything", () => {
  const { root, models } = fixture({ "big.gguf": 9000 }, "big.gguf");
  const override = join(models, "big.gguf");
  assert.equal(chooseModelPath(root, { CAUSERIE_TEST_MODEL: override }), override);
});

test("MODELS_DIR is part of the library scan for test and packaged launchers", () => {
  const { root } = fixture({});
  const external = mkdtempSync(join(tmpdir(), "modelpick-external-"));
  writeFileSync(join(external, "external.gguf"), Buffer.alloc(20));
  assert.equal(chooseModelPath(root, { MODELS_DIR: external }), join(external, "external.gguf"));
});
