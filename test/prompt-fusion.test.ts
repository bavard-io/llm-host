import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPrompt, composeSystem, renderWithChatTemplate } from "../src/prompt.ts";
import { resolveContextSize, sanitizeContextSettings } from "../src/context-size.ts";
import { mergeParams, validateParams, DEFAULT_GENERATION } from "../src/params.ts";
import { runFusionTurn, type FusionEngine } from "../src/fusion.ts";

test("buildPrompt keeps system and current turn while dropping oldest history", () => {
  const result = buildPrompt(
    [
      { role: "assistant", content: "newest" },
      { role: "user", content: "oldest" },
    ],
    "now",
    { chatml: false, budget: 90, system: "persona" },
  );
  assert.equal(result.turns.at(0)?.role, "system");
  assert.equal(result.turns.at(-1)?.content, "now");
  assert.equal(result.truncated, true);
  assert.match(result.prompt, /^System: persona\n/);
  assert.match(result.prompt, /Assistant: $/);
});

test("renderWithChatTemplate uses the model template JSON response", async () => {
  let request = "";
  const prompt = await renderWithChatTemplate([{ role: "user", content: "hello" }], async (json) => {
    request = json;
    return JSON.stringify({ prompt: "rendered" });
  });
  assert.equal(prompt, "rendered");
  assert.match(request, /"addGenerationPrompt":true/);
});

test("composeSystem combines persona and tool instructions only when enabled", () => {
  assert.match(composeSystem("persona", true) ?? "", /persona\n\nYou may request/);
  assert.equal(composeSystem(undefined, false), undefined);
});

test("context size resolves per-model, global, default and trained maximum clamp", () => {
  const settings = sanitizeContextSettings({ default: 8192, perModel: { "a.gguf": 16384, bad: 3 } });
  assert.deepEqual(resolveContextSize(settings, "a.gguf", 8192), {
    requested: 16384,
    effective: 8192,
    source: "model",
    clamp: "model-maximum",
  });
  assert.equal(resolveContextSize(settings, "b.gguf", null).effective, 8192);
  assert.equal(resolveContextSize(undefined, "b.gguf", null).effective, 4096);
  assert.equal(resolveContextSize({ default: 100 }, "b.gguf", null).effective, 4096);
});

test("generation params merge and validate ranges", () => {
  assert.equal(mergeParams(DEFAULT_GENERATION, { temperature: 0 }).temperature, 0);
  assert.equal(validateParams({ temperature: 2.1 }), "temperature out of range (0..2)");
  assert.equal(validateParams({ seed: 0xffffffff }), null);
});

test("fusion runs planner without history and executor with the injected plan", async () => {
  const prompts: string[] = [];
  const events: string[] = [];
  const makeEngine = (): FusionEngine => ({
    contextSize: () => 4096,
    tokenCount: (text) => Math.ceil(text.length / 4),
    chatml: () => false,
    generate: async (prompt, onToken) => {
      prompts.push(prompt);
      onToken(prompts.length === 1 ? "plan text" : "answer text");
      return { status: "complete", tokens: 2, elapsedMs: 10 };
    },
  });
  const role = { path: "/m.gguf", tag: "main", fileName: "m.gguf", params: DEFAULT_GENERATION };
  const planned: string[] = [];
  const answered: string[] = [];
  const result = await runFusionTurn({
    planner: [role],
    executor: [role],
    runtime: { acquire: async () => makeEngine(), release: () => undefined },
    history: [{ role: "assistant", content: "older answer" }],
    current: "question",
    onEvent: (phase) => events.push(phase),
    onPlanDelta: (d) => planned.push(d),
    onAnswerDelta: (d) => answered.push(d),
  });
  assert.equal(result.status, "complete");
  assert.deepEqual(events, ["plan", "answer"]);
  assert.deepEqual(planned, ["plan text"]);
  assert.deepEqual(answered, ["answer text"]);
  assert.doesNotMatch(prompts[0] ?? "", /older answer/);
  assert.match(prompts[1] ?? "", /<plan>\nplan text\n<\/plan>/);
  assert.match(prompts[1] ?? "", /older answer/);
});
