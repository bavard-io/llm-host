import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ModelSlots, modelFingerprint, type LoadResult } from "../src/slots.ts";

function fakeAddon(failures: Array<Error & { code?: string }> = []) {
  let nextSlot = 1;
  const calls: Array<{ path: string; gpuLayers: number; contextSize: number }> = [];
  const freed: number[] = [];
  return {
    calls,
    freed,
    async load(path: string, gpuLayers: number, contextSize: number): Promise<LoadResult> {
      calls.push({ path, gpuLayers, contextSize });
      const failure = failures.shift();
      if (failure) throw failure;
      return { slot: nextSlot++, contextSize, gpuInfo: `{"gpuLayers":${gpuLayers}}`, hasChatTemplate: true };
    },
    async createContext(_slot: number, contextSize: number) {
      return { slot: nextSlot++, contextSize };
    },
    free(slot: number) {
      freed.push(slot);
      return true;
    },
    async meta() {
      return JSON.stringify({ fileBytes: 800, nLayer: 8 });
    },
  };
}

function modelFile(contents: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "slots-test-"));
  const path = join(dir, "model.gguf");
  writeFileSync(path, contents);
  return { dir, path };
}

test("fingerprint changes when model bytes change", () => {
  const { dir, path } = modelFile("abc");
  const before = modelFingerprint(path);
  writeFileSync(path, "abd");
  assert.notEqual(modelFingerprint(path), before);
  rmSync(dir, { recursive: true, force: true });
});

test("one model gets separate chat and packs contexts without reloading weights", async () => {
  const { dir, path } = modelFile("model");
  const addon = fakeAddon();
  const slots = new ModelSlots(addon);
  const chat = await slots.acquire({ path, role: "chat", contextSize: 4096, gpuLayers: 0 });
  const packs = await slots.acquire({ path, role: "packs", contextSize: 4096, gpuLayers: 0 });
  assert.equal(addon.calls.length, 1);
  assert.notEqual(chat.slot, packs.slot);
  assert.equal(slots.stats().contexts, 2);
  chat.release();
  packs.release();
  rmSync(dir, { recursive: true, force: true });
});

test("LRU unpinned model is evicted when a third model is loaded", async () => {
  const a = modelFile("a");
  const b = modelFile("b");
  const c = modelFile("c");
  let now = 0;
  const addon = fakeAddon();
  const slots = new ModelSlots(addon, { now: () => ++now });
  (await slots.acquire({ path: a.path, role: "chat", contextSize: 4096, gpuLayers: 0 })).release();
  (await slots.acquire({ path: b.path, role: "chat", contextSize: 4096, gpuLayers: 0 })).release();
  (await slots.acquire({ path: c.path, role: "chat", contextSize: 4096, gpuLayers: 0 })).release();
  const stats = slots.stats();
  assert.equal(stats.models, 2);
  assert.deepEqual(stats.entries.map((e) => e.path).toSorted(), [b.path, c.path].toSorted());
  assert.equal(addon.freed.length, 1);
  rmSync(a.dir, { recursive: true, force: true });
  rmSync(b.dir, { recursive: true, force: true });
  rmSync(c.dir, { recursive: true, force: true });
});

test("pinned models are not evicted and a full pinned cache reports BUSY", async () => {
  const a = modelFile("a");
  const b = modelFile("b");
  const c = modelFile("c");
  const addon = fakeAddon();
  const slots = new ModelSlots(addon);
  await slots.acquire({ path: a.path, role: "chat", contextSize: 4096, gpuLayers: 0 });
  await slots.acquire({ path: b.path, role: "chat", contextSize: 4096, gpuLayers: 0 });
  await assert.rejects(
    slots.acquire({ path: c.path, role: "chat", contextSize: 4096, gpuLayers: 0 }),
    (error: unknown) => (error as { code?: string }).code === "BUSY",
  );
  rmSync(a.dir, { recursive: true, force: true });
  rmSync(b.dir, { recursive: true, force: true });
  rmSync(c.dir, { recursive: true, force: true });
});

test("auto GPU fit halves after load OOM and retries memory errors at context 4096", async () => {
  const { dir, path } = modelFile("model");
  const oom = Object.assign(new Error("failed to allocate memory"), { code: "MODEL_LOAD_OOM" });
  const addon = fakeAddon([oom, oom, oom, oom, oom]);
  const slots = new ModelSlots(addon);
  const device = { name: "Vulkan0", backend: "Vulkan", freeBytes: 1000, totalBytes: 1000 };
  const lease = await slots.acquire({ path, role: "chat", contextSize: 8192, gpuLayers: "auto", device });
  lease.release();
  assert.deepEqual(addon.calls.map((c) => c.gpuLayers), [8, 8, 4, 2, 1, 0]);
  assert.ok(addon.calls.some((c) => c.contextSize === 4096));
  rmSync(dir, { recursive: true, force: true });
});
