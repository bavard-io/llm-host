import { test } from "node:test";
import assert from "node:assert/strict";
import {
  contextRetrySize,
  deviceKey,
  fitGpuLayers,
  gpuRetryPlan,
  isGpuFaulted,
  latchGpuFault,
  parseProbeStdout,
  resetDeviceStateForTests,
  runProbe,
  shouldRetryAsMemoryError,
} from "../src/device.ts";

test("parseProbeStdout accepts the probe shape and rejects malformed rows", () => {
  assert.deepEqual(parseProbeStdout('{"devices":[{"name":"Vulkan0","backend":"Vulkan","freeBytes":1,"totalBytes":2}]}'), [
    { name: "Vulkan0", backend: "Vulkan", freeBytes: 1, totalBytes: 2 },
  ]);
  assert.equal(parseProbeStdout("not json"), null);
  assert.equal(parseProbeStdout('{"devices":[{"name":"Vulkan0"}]}'), null);
});

test("runProbe is bounded and reports timeout without throwing", async () => {
  const result = await runProbe("/native", {
    exists: () => true,
    timeoutMs: 5,
    runner: async () => ({ code: -1, stdout: "", timedOut: true }),
  });
  assert.equal(result.status, "timeout");
});

test("fitGpuLayers uses the 0.8 free-memory budget", () => {
  const device = { name: "Vulkan0", backend: "Vulkan", freeBytes: 1000, totalBytes: 1000 };
  assert.equal(fitGpuLayers({ fileBytes: 700, layersTotal: 7 }, device), 7);
  assert.equal(fitGpuLayers({ fileBytes: 1000, layersTotal: 10 }, device), 8);
  assert.equal(fitGpuLayers({ fileBytes: 1000, layersTotal: 0 }, device), 0);
});

test("gpuRetryPlan halves at most four times then falls back to CPU", () => {
  assert.deepEqual(gpuRetryPlan(32, 32), [32, 16, 8, 4, 2, 0]);
  assert.deepEqual(gpuRetryPlan(3, 32), [3, 1, 0]);
  assert.deepEqual(gpuRetryPlan(0, 32), [0]);
});

test("GPU faults latch per device", () => {
  resetDeviceStateForTests();
  const a = { name: "Vulkan0", backend: "Vulkan", freeBytes: 1, totalBytes: 1 };
  const b = { name: "Vulkan1", backend: "Vulkan", freeBytes: 1, totalBytes: 1 };
  latchGpuFault(a);
  assert.equal(isGpuFaulted(a), true);
  assert.equal(isGpuFaulted(b), false);
  assert.equal(deviceKey(a), "Vulkan:Vulkan0");
});

test("memory retry helpers classify allocator failures and retry at 4096", () => {
  assert.equal(shouldRetryAsMemoryError("failed to allocate memory"), true);
  assert.equal(shouldRetryAsMemoryError("model missing"), false);
  assert.equal(contextRetrySize(8192), 4096);
  assert.equal(contextRetrySize(4096), null);
});
