import assert from "node:assert/strict";
import test from "node:test";
import { FabricRestartPolicy, HEALTHY_UPTIME_MS, MAX_QUICK_EXITS } from "../src/fabric-restart.ts";

test("quick exits back off and then give up", () => {
  const policy = new FabricRestartPolicy();
  const delays = Array.from({ length: MAX_QUICK_EXITS }, () => policy.onExit(2000));
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, null]);
  assert.equal(policy.gaveUp, true);
});

test("a healthy run resets the count", () => {
  const policy = new FabricRestartPolicy();
  for (let i = 0; i < MAX_QUICK_EXITS - 1; i++) policy.onExit(2000);
  assert.equal(policy.onExit(HEALTHY_UPTIME_MS), 1000);
  assert.equal(policy.gaveUp, false);
  assert.equal(policy.onExit(2000), 1000);
});
