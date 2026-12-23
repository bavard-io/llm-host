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

test("honors activeModelPath from settings.json when the file exists", () => {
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

test("MODELS_DIR is the primary library and beats an admin seed with the same file name", () => {
  const { root } = fixture({});
  const user = join(root, "user-models");
  const seed = join(root, "admin-models");
  mkdirSync(user, { recursive: true });
  mkdirSync(seed, { recursive: true });
  writeFileSync(join(user, "same.gguf"), Buffer.alloc(100));
  writeFileSync(join(seed, "same.gguf"), Buffer.alloc(9000));
  writeFileSync(join(seed, "seed-only.gguf"), Buffer.alloc(500));
  const env = { MODELS_DIR: user, CAUSERIE_ADMIN_MODELS_DIR: seed };
  assert.equal(chooseModelPath(root, env), join(seed, "seed-only.gguf"));
  writeFileSync(join(user, "user-big.gguf"), Buffer.alloc(1000));
  assert.equal(chooseModelPath(root, env), join(user, "user-big.gguf"));
});

test("an admin-seeded model is a valid fallback when the user library is empty", () => {
  const { root } = fixture({});
  const user = join(root, "empty-user-models");
  const seed = join(root, "admin-seed");
  mkdirSync(user, { recursive: true });
  mkdirSync(seed, { recursive: true });
  writeFileSync(join(seed, "seed.gguf"), Buffer.alloc(700));
  const env = { MODELS_DIR: user, CAUSERIE_ADMIN_MODELS_DIR: seed };
  assert.equal(chooseModelPath(root, env), join(seed, "seed.gguf"));
});
