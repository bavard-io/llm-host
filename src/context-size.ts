// Context-size resolution ported from classic src/bun/llama/context-size.ts.

export const DEFAULT_CONTEXT_SIZE = 4096;
export const MIN_CONTEXT_SIZE = 512;
export const MAX_CONTEXT_SIZE = 1_048_576;

export interface ContextSizeSettings {
  default?: number;
  perModel?: Record<string, number>;
}

export interface EffectiveContext {
  requested: number;
  effective: number;
  source: "default" | "global" | "model";
  clamp: "model-maximum" | null;
}

export function isValidContextSize(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_CONTEXT_SIZE && value <= MAX_CONTEXT_SIZE;
}

export function sanitizeContextSettings(raw: unknown): ContextSizeSettings | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const input = raw as { default?: unknown; perModel?: unknown };
  const out: ContextSizeSettings = {};
  if (isValidContextSize(input.default)) out.default = input.default;
  if (typeof input.perModel === "object" && input.perModel !== null) {
    const perModel: Record<string, number> = {};
    for (const [key, value] of Object.entries(input.perModel)) if (isValidContextSize(value)) perModel[key] = value;
    if (Object.keys(perModel).length > 0) out.perModel = perModel;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function resolveContextSize(
  settings: ContextSizeSettings | undefined,
  modelFileName: string,
  trainCtx: number | null,
): EffectiveContext {
  let requested = DEFAULT_CONTEXT_SIZE;
  let source: EffectiveContext["source"] = "default";
  const perModel = settings?.perModel?.[modelFileName];
  if (isValidContextSize(perModel)) {
    requested = perModel;
    source = "model";
  } else if (isValidContextSize(settings?.default)) {
    requested = settings.default;
    source = "global";
  }
  const cap = trainCtx !== null && trainCtx > 0 ? trainCtx : requested;
  const effective = Math.min(requested, cap);
  return { requested, effective, source, clamp: requested > effective ? "model-maximum" : null };
}
