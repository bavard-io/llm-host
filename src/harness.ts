// G1 load harness (spec 004 T009, research R1): one load attempt per process, one JSON line on stdout.
// Runs unchanged in three process types: the shell binary in Node mode (ELECTRON_RUN_AS_NODE=1), an Electron utilityProcess
// (harness/utility-main.cjs) and stock Node 24. A crash ends the process; the runner (harness/run-g1.sh) records the exit status.
import { createRequire } from "node:module";
import { join } from "node:path";

type Addon = {
  init(dir: string, gpuDir?: string): { version: string };
  load(path: string, gpuLayers: number, ctx: number, options?: { repack?: boolean }): Promise<{ slot: number; contextSize: number; gpuInfo: string }>;
  free(slot: number): boolean;
};

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : fallback;
  if (v === undefined) throw new Error(`missing --${name}`);
  return v;
}

function emit(line: Record<string, unknown>): void {
  const text = JSON.stringify(line);
  // utilityProcess has no stdout by default; parentPort carries the line there
  const port = (process as unknown as { parentPort?: { postMessage(m: unknown): void } }).parentPort;
  if (port) port.postMessage(text);
  else process.stdout.write(text + "\n");
}

async function main(): Promise<void> {
  const nativeDir = arg("native-dir");
  const model = arg("model");
  const ctx = Number(arg("ctx", "4096"));
  const gpuLayers = Number(arg("gpu-layers", "0"));
  const processType = arg("process-type", process.versions.electron ? "electron-node-mode" : "node");
  const repack = arg("repack", "0") === "1";
  const require = createRequire(import.meta.url);
  const addon = require(join(nativeDir, "llama_addon.node")) as Addon;
  addon.init(nativeDir, gpuLayers !== 0 ? join(nativeDir, "gpu") : undefined);
  const t0 = performance.now();
  try {
    const r = await addon.load(model, gpuLayers, ctx, { repack });
    const loadMs = Math.round(performance.now() - t0);
    const rssMiB = Math.round(process.memoryUsage().rss / 2 ** 20);
    addon.free(r.slot);
    emit({ processType, repack, ok: true, loadMs, rssMiB, contextSize: r.contextSize, gpuInfo: JSON.parse(r.gpuInfo), pid: process.pid });
  } catch (e) {
    const err = e as { code?: string; message?: string };
    emit({ processType, repack, ok: false, code: err.code ?? "INTERNAL", message: err.message ?? String(e), pid: process.pid });
  }
}

// In a utilityProcess, exiting right after parentPort.postMessage drops the message; give it a moment to flush.
const hasPort = Boolean((process as unknown as { parentPort?: unknown }).parentPort);
const exit = (code: number): void => {
  if (hasPort) setTimeout(() => process.exit(code), 200);
  else process.exit(code);
};

main().then(
  () => exit(0),
  (e: unknown) => {
    emit({ ok: false, code: "HARNESS", message: String(e) });
    exit(2);
  },
);
