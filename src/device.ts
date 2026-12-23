// GPU device probing and load planning (spec 004 T019, ported from classic src/bun/llama/gpu.ts).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const PROBE_TIMEOUT_MS = 900;
export const FIT_SAFETY = 0.8;
export const MAX_GPU_RETRIES = 4;
export const FALLBACK_CONTEXT_SIZE = 4096;

export interface GpuDeviceInfo {
  name: string;
  backend: string;
  freeBytes: number;
  totalBytes: number;
}

export interface GpuProbeResult {
  status: "available" | "unavailable" | "timeout" | "error";
  devices: GpuDeviceInfo[];
  reason?: string;
}

export interface ProbeSpawnResult {
  code: number;
  stdout: string;
  timedOut: boolean;
}

export type ProbeRunner = (exe: string, gpuDir: string, timeoutMs: number) => Promise<ProbeSpawnResult>;

const nodeRunner: ProbeRunner = async (exe, gpuDir, timeoutMs) => {
  const child = spawn(exe, [gpuDir], { stdio: ["ignore", "pipe", "ignore"] });
  let stdout = "";
  let timedOut = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  const code = await new Promise<number>((resolve) => {
    child.on("error", () => resolve(-1));
    child.on("close", (codeValue) => resolve(codeValue ?? -1));
  });
  clearTimeout(timer);
  return { code, stdout, timedOut };
};

export interface ProbeDeps {
  runner?: ProbeRunner;
  exists?: (path: string) => boolean;
  timeoutMs?: number;
}

export function parseProbeStdout(text: string): GpuDeviceInfo[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim());
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as { devices?: unknown }).devices)) return null;
  const out: GpuDeviceInfo[] = [];
  for (const item of (parsed as { devices: unknown[] }).devices) {
    if (typeof item !== "object" || item === null) return null;
    const d = item as Record<string, unknown>;
    if (
      typeof d.name !== "string" ||
      typeof d.backend !== "string" ||
      typeof d.freeBytes !== "number" ||
      typeof d.totalBytes !== "number"
    ) {
      return null;
    }
    out.push({ name: d.name, backend: d.backend, freeBytes: d.freeBytes, totalBytes: d.totalBytes });
  }
  return out;
}

export async function runProbe(nativeDir: string, deps: ProbeDeps = {}): Promise<GpuProbeResult> {
  const exists = deps.exists ?? existsSync;
  const runner = deps.runner ?? nodeRunner;
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  const exe = join(nativeDir, process.platform === "win32" ? "lls_probe.exe" : "lls_probe");
  const gpuDir = join(nativeDir, "gpu");
  if (!exists(exe)) return { status: "unavailable", devices: [], reason: "probe binary missing" };
  if (!exists(gpuDir)) return { status: "unavailable", devices: [], reason: "no gpu backends staged" };
  let result: ProbeSpawnResult;
  try {
    result = await runner(exe, gpuDir, timeoutMs);
  } catch (error) {
    return { status: "error", devices: [], reason: `probe spawn: ${String(error)}` };
  }
  if (result.timedOut) return { status: "timeout", devices: [], reason: "probe killed" };
  if (result.code !== 0) return { status: "error", devices: [], reason: `probe exit ${result.code}` };
  const devices = parseProbeStdout(result.stdout);
  if (devices === null) return { status: "error", devices: [], reason: "probe output invalid" };
  return devices.length > 0 ? { status: "available", devices } : { status: "unavailable", devices: [], reason: "no devices" };
}

let inFlight: Promise<GpuProbeResult> | null = null;
let settled: GpuProbeResult | null = null;
const faultedDevices = new Set<string>();

export function startProbe(nativeDir: string, deps: ProbeDeps = {}): void {
  if (inFlight !== null || settled !== null) return;
  inFlight = runProbe(nativeDir, deps).then((result) => {
    settled = result;
    inFlight = null;
    return result;
  });
}

export async function awaitProbe(budgetMs = PROBE_TIMEOUT_MS): Promise<GpuProbeResult> {
  if (settled !== null) return settled;
  if (inFlight === null) return { status: "unavailable", devices: [], reason: "probe not started" };
  let timedOut = false;
  const timeout = new Promise<GpuProbeResult>((resolve) => {
    setTimeout(() => {
      timedOut = true;
      resolve({ status: "timeout", devices: [], reason: "probe budget elapsed" });
    }, budgetMs);
  });
  const result = await Promise.race([inFlight, timeout]);
  if (timedOut) return result;
  return result;
}

export function deviceKey(device: GpuDeviceInfo): string {
  return `${device.backend}:${device.name}`;
}

export function latchGpuFault(device: GpuDeviceInfo): void {
  faultedDevices.add(deviceKey(device));
}

export function isGpuFaulted(device: GpuDeviceInfo): boolean {
  return faultedDevices.has(deviceKey(device));
}

export function resetDeviceStateForTests(): void {
  inFlight = null;
  settled = null;
  faultedDevices.clear();
}

export interface ModelFitInput {
  fileBytes: number;
  layersTotal: number;
}

// GGUF size is a conservative weight-size proxy. The 0.8 budget leaves room for KV and compute buffers.
export function fitGpuLayers(model: ModelFitInput, device: GpuDeviceInfo): number {
  if (model.layersTotal <= 0 || model.fileBytes <= 0) return 0;
  const budget = Math.floor(device.freeBytes * FIT_SAFETY);
  if (model.fileBytes <= budget) return model.layersTotal;
  const perLayer = model.fileBytes / model.layersTotal;
  return Math.max(0, Math.min(model.layersTotal, Math.floor(budget / perLayer)));
}

// Initial attempt plus at most four halved GPU attempts, then CPU (0).
export function gpuRetryPlan(initialLayers: number, layersTotal: number): number[] {
  const out: number[] = [];
  let current = Math.max(0, Math.min(initialLayers, layersTotal));
  for (let retry = 0; retry <= MAX_GPU_RETRIES && current > 0; retry++) {
    out.push(current);
    current = Math.floor(current / 2);
  }
  if (out[out.length - 1] !== 0) out.push(0);
  return out;
}

export function shouldRetryAsMemoryError(message: string): boolean {
  const m = message.toLowerCase();
  return m.includes("alloc") || m.includes("memory") || m.includes("oom") || m.includes("out of memory");
}

export function contextRetrySize(contextSize: number): number | null {
  return contextSize === FALLBACK_CONTEXT_SIZE ? null : FALLBACK_CONTEXT_SIZE;
}
