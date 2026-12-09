// Generation parameter validation/merge ported from classic src/bun/llama/params.ts.

export interface GenerationParams {
  temperature: number;
  topP: number;
  topK: number;
  repeatPenalty: number;
  seed: number;
  maxTokens: number;
  nThreads: number;
  nGpuLayers: number;
}

export const DEFAULT_GENERATION: GenerationParams = {
  temperature: 0.7,
  topP: 0.9,
  topK: 40,
  repeatPenalty: 1.1,
  seed: 0,
  maxTokens: 512,
  nThreads: 0,
  nGpuLayers: 0,
};

export function mergeParams(base: GenerationParams, override?: Partial<GenerationParams> | null): GenerationParams {
  return { ...base, ...override };
}

export function validateParams(p: Partial<GenerationParams>): string | null {
  const rules: Array<[keyof GenerationParams, number, number]> = [
    ["temperature", 0, 2],
    ["topP", 0, 1],
    ["topK", 0, Number.MAX_SAFE_INTEGER],
    ["repeatPenalty", 0, Number.MAX_SAFE_INTEGER],
    ["seed", 0, 0xffffffff],
    ["maxTokens", 0, Number.MAX_SAFE_INTEGER],
    ["nThreads", 0, Number.MAX_SAFE_INTEGER],
    ["nGpuLayers", 0, Number.MAX_SAFE_INTEGER],
  ];
  for (const [key, min, max] of rules) {
    const value = p[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) return `${key} out of range (${min}..${max})`;
  }
  return null;
}
