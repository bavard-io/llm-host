import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { entryKey, KvSnapshots, SnapshotStore } from "../src/kv.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kv-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const identity = {
  convId: "conv",
  roleKey: "main",
  modelPath: "/model.gguf",
  fingerprint: "fp",
  ctxSize: 4096,
};

test("snapshot save writes through tmp, manifest and restores only on exact identity", async () => {
  const { dir, cleanup } = setup();
  const saved: string[] = [];
  const loaded: string[] = [];
  const addon = {
    stateSave: async (_slot: number, path: string) => {
      writeFileSync(path, "state");
      saved.push(path);
      return true;
    },
    stateLoad: async (_slot: number, path: string) => {
      loaded.push(path);
      return true;
    },
  };
  const store = new SnapshotStore(dir);
  const kv = new KvSnapshots(store, addon, "engine-1");
  assert.equal(await kv.save(1, identity), true);
  assert.equal(existsSync(join(dir, "conv_main.kv")), true);
  assert.equal(await kv.restore(1, identity), true);
  assert.equal(await kv.restore(1, { ...identity, fingerprint: "other" }), false);
  assert.equal(await kv.restore(1, { ...identity, ctxSize: 8192 }), false);
  assert.equal(saved.length, 1);
  assert.equal(loaded.length, 1);
  cleanup();
});

test("engine version mismatch discards restore eligibility", async () => {
  const { dir, cleanup } = setup();
  const addon = {
    stateSave: async (_slot: number, path: string) => {
      writeFileSync(path, "state");
      return true;
    },
    stateLoad: async () => true,
  };
  const kv = new KvSnapshots(new SnapshotStore(dir), addon, "engine-1");
  assert.equal(await kv.save(1, identity), true);
  const newer = new KvSnapshots(new SnapshotStore(dir), addon, "engine-2");
  assert.equal(await newer.restore(1, identity), false);
  cleanup();
});

test("constructor sweeps torn tmp files, orphan blobs and entries missing blobs", () => {
  const { dir, cleanup } = setup();
  writeFileSync(join(dir, "orphan.kv"), "x");
  writeFileSync(join(dir, "torn.tmp"), "x");
  writeFileSync(join(dir, "index.json"), JSON.stringify({ entries: [{ ...identity, key: entryKey("conv", "main"), engineVersion: "e", file: "missing.kv", sizeBytes: 1, updatedAt: "x" }] }));
  new SnapshotStore(dir);
  assert.equal(existsSync(join(dir, "orphan.kv")), false);
  assert.equal(existsSync(join(dir, "torn.tmp")), false);
  cleanup();
});

test("LRU budget evicts oldest snapshots", () => {
  const { dir, cleanup } = setup();
  const store = new SnapshotStore(dir, { enabled: true, maxBytes: 3 });
  writeFileSync(join(dir, "a_main.kv"), "12");
  store.save({ ...identity, convId: "a", key: entryKey("a", "main"), engineVersion: "e" });
  writeFileSync(join(dir, "b_main.kv"), "34");
  store.save({ ...identity, convId: "b", key: entryKey("b", "main"), engineVersion: "e" });
  assert.equal(store.stats().entries, 1);
  assert.equal(existsSync(join(dir, "a_main.kv")), false);
  assert.equal(existsSync(join(dir, "b_main.kv")), true);
  cleanup();
});

test("drop removes blob and manifest entry", async () => {
  const { dir, cleanup } = setup();
  const addon = {
    stateSave: async (_slot: number, path: string) => {
      writeFileSync(path, "state");
      return true;
    },
    stateLoad: async () => true,
  };
  const kv = new KvSnapshots(new SnapshotStore(dir), addon, "e");
  await kv.save(1, identity);
  assert.equal(kv.drop("conv", "main"), true);
  assert.equal(kv.drop("conv", "main"), false);
  const manifest = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as { entries: unknown[] };
  assert.equal(manifest.entries.length, 0);
  cleanup();
});
