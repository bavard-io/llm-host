// Two-phase fusion orchestration adapted from classic src/bun/llama/fusion.ts.
import { buildPrompt, type PromptTurn } from "./prompt.ts";
import type { GenerationParams } from "./params.ts";

export function buildPlannerPrompt(userText: string): string {
  return [
    "You are a planning model. Analyze the user's request and produce a",
    "concise plan: the key points to cover, a structure, and any",
    "constraints. Output ONLY the plan, at most 10 short lines - do not",
    "write the final answer.",
    "",
    `User request: ${userText}`,
  ].join("\n");
}

export function buildExecutorPrompt(userText: string, plan: string): string {
  return ["<plan>", plan.trim(), "</plan>", "", `Using the plan above, answer this request: ${userText}`].join("\n");
}

export interface FusionRole {
  path: string;
  tag: string;
  fileName: string;
  params: GenerationParams;
}

export interface FusionEngine {
  contextSize(): number;
  tokenCount(text: string): number;
  chatml(): boolean;
  generate(
    prompt: string,
    onToken: (delta: string) => void,
    params: GenerationParams,
  ): Promise<{ status: "complete" | "partial"; tokens: number; elapsedMs: number; promptTokens?: number; warm?: boolean }>;
}

export interface FusionRuntime {
  acquire(role: FusionRole): Promise<FusionEngine>;
  release(role: FusionRole): void;
}

export interface FusionTurnOptions {
  planner: FusionRole[];
  executor: FusionRole[];
  runtime: FusionRuntime;
  history: PromptTurn[];
  current: string;
  plannerText?: string;
  executorSystem?: string;
  onEvent?: (event: "plan" | "answer", role: FusionRole) => void;
  onPlanDelta?: (delta: string) => void;
  onAnswerDelta?: (delta: string) => void;
  onTruncated?: () => void;
}

export interface FusionTurnResult {
  status: "complete" | "partial";
  plan: { content: string; tag: string; fileName: string; tokens: number; elapsedMs: number };
  answer?: { tag: string; fileName: string; tokens: number; elapsedMs: number };
}

function isContextOverflow(error: unknown): boolean {
  return error instanceof Error && error.message.includes("context window");
}

async function generatePhase(opts: {
  engine: FusionEngine;
  params: GenerationParams;
  history: PromptTurn[];
  current: string;
  system?: string;
  onToken: (delta: string) => void;
  onTruncated?: () => void;
}): Promise<{ status: "complete" | "partial"; tokens: number; elapsedMs: number; promptTokens?: number; warm?: boolean }> {
  const contextSize = opts.engine.contextSize();
  const reserve = Math.min(512, Math.floor(contextSize / 2) || 512);
  const baseBudget = contextSize > 0 ? contextSize - reserve : Number.POSITIVE_INFINITY;
  const costOf = (turn: { role: "system" | "user" | "assistant"; content: string }) => opts.engine.tokenCount(turn.content) + 8;
  let budget = baseBudget;
  for (;;) {
    const built = buildPrompt(opts.history, opts.current, { chatml: opts.engine.chatml(), budget, costOf, system: opts.system });
    if (built.truncated) opts.onTruncated?.();
    try {
      return await opts.engine.generate(built.prompt, opts.onToken, opts.params);
    } catch (error) {
      if (!isContextOverflow(error) || budget <= 256) throw error;
      budget = Math.floor(budget / 2);
    }
  }
}

async function runPhase(
  kind: "planner" | "executor",
  candidates: FusionRole[],
  options: FusionTurnOptions,
  history: PromptTurn[],
  current: string,
  onDelta: ((delta: string) => void) | undefined,
  system?: string,
): Promise<{
  role: FusionRole;
  content: string;
  result: { status: "complete" | "partial"; tokens: number; elapsedMs: number; promptTokens?: number; warm?: boolean };
}> {
  let lastError: unknown = new Error(`${kind} role unbound`);
  for (const role of candidates) {
    let emitted = false;
    let content = "";
    let engine: FusionEngine | null = null;
    try {
      engine = await options.runtime.acquire(role);
      options.onEvent?.(kind === "planner" ? "plan" : "answer", role);
      const result = await generatePhase({
        engine,
        params: role.params,
        history,
        current,
        system,
        onToken: (delta) => {
          emitted = true;
          content += delta;
          onDelta?.(delta);
        },
        onTruncated: options.onTruncated,
      });
      return { role, content, result };
    } catch (error) {
      lastError = error;
      if (emitted) throw error;
    } finally {
      if (engine !== null) options.runtime.release(role);
    }
  }
  throw lastError;
}

export async function runFusionTurn(options: FusionTurnOptions): Promise<FusionTurnResult> {
  const plan = await runPhase(
    "planner",
    options.planner,
    options,
    [],
    buildPlannerPrompt(options.plannerText ?? options.current),
    options.onPlanDelta,
  );
  const planResult = {
    content: plan.content,
    tag: plan.role.tag,
    fileName: plan.role.fileName,
    tokens: plan.result.tokens,
    elapsedMs: plan.result.elapsedMs,
  };
  if (plan.result.status !== "complete") return { status: "partial", plan: planResult };
  const answer = await runPhase(
    "executor",
    options.executor,
    options,
    options.history,
    buildExecutorPrompt(options.current, plan.content),
    options.onAnswerDelta,
    options.executorSystem,
  );
  return {
    status: answer.result.status,
    plan: planResult,
    answer: {
      tag: answer.role.tag,
      fileName: answer.role.fileName,
      tokens: answer.result.tokens,
      elapsedMs: answer.result.elapsedMs,
    },
  };
}
