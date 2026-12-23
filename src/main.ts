// llm-host process entrypoint (spec 004 T023/T024).
import { createRequire } from "node:module";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { IpcServer, typedError } from "./ipc.ts";
import { SocketTransport } from "./sock.ts";
import { startHttpServer, ALIASES, type HttpGenerationRequest, type HttpGenerationResult } from "./http.ts";
import { awaitProbe, startProbe, type GpuDeviceInfo } from "./device.ts";
import { ModelSlots } from "./slots.ts";
import { FabricRestartPolicy } from "./fabric-restart.ts";
import { chooseModelPath } from "./modelpick.ts";
import { KvSnapshots, SnapshotStore, entryKey } from "./kv.ts";
import { render, renderWithChatTemplate, type PromptTurn } from "./prompt.ts";
import { DEFAULT_GENERATION, mergeParams, validateParams } from "./params.ts";

interface NativeAddon {
  init(backendDir: string, gpuDir?: string): { version: string };
  meta(path: string): Promise<string>;
  load(path: string, gpuLayers: number, contextSize: number, options?: { repack?: boolean }): Promise<{ slot: number; contextSize: number; gpuInfo?: string; hasChatTemplate?: boolean }>;
  createContext(slot: number, contextSize: number): Promise<{ slot: number; contextSize: number }>;
  free(slot: number): boolean;
  tokenCount(slot: number, text: string): number;
  stateSave(slot: number, path: string): Promise<boolean>;
  stateLoad(slot: number, path: string): Promise<boolean>;
  grammarFromJsonSchema(schemaJson: string): string;
  applyChatTemplate(slot: number, requestJson: string): string;
  generateStart(slot: number, prompt: string, params: Record<string, unknown>, onEvent: (event: NativeGenerateEvent) => void): number;
  generateCancel(requestId: number): boolean;
}

interface NativeGenerateEvent {
  type: "token" | "done" | "error";
  requestId: number;
  text?: string;
  n?: number;
  stats?: { promptTokens: number; genTokens: number; ttftMs: number; tokPerSec: number; reusedTokens: number };
  code?: string;
  message?: string;
  partialText?: string;
}

const require = createRequire(import.meta.url);
const nativeDir = process.env.CZ_NATIVE_DIR;
const runtimeDir = process.env.CAUSERIE_RUNTIME_DIR;
const appDataDir = process.env.APP_DATA_DIR;
if (nativeDir === undefined || runtimeDir === undefined || appDataDir === undefined) {
  console.error("CZ_NATIVE_DIR, CAUSERIE_RUNTIME_DIR and APP_DATA_DIR are required");
  process.exit(2);
}
mkdirSync(runtimeDir, { recursive: true });
mkdirSync(appDataDir, { recursive: true });

const addon = require(join(nativeDir, "llama_addon.node")) as NativeAddon;
addon.init(nativeDir, join(nativeDir, "gpu"));
startProbe(nativeDir);

// The fabric service is supervised here, not by either extension: llm-host is already the product's engine process,
// so both causerie-chat and causerie-fabric consume the same published fabric.json handshake. A service orphaned by an
// engine crash is adopted through its pid instead of duplicated.
let fabricChild: ChildProcess | null = null;
let fabricRestart: ReturnType<typeof setTimeout> | null = null;
let fabricMonitor: ReturnType<typeof setInterval> | null = null;
let fabricStarting = false;
let fabricAdoptedPid: number | null = null;
const fabricRestartPolicy = new FabricRestartPolicy();

interface PublishedFabric {
  pid: number;
  url: string;
  token: string;
}

function publishedFabric(): PublishedFabric | null {
  try {
    const row = JSON.parse(readFileSync(join(runtimeDir ?? "", "fabric.json"), "utf8")) as { pid?: unknown; url?: unknown; token?: unknown };
    if (typeof row.pid !== "number" || row.pid <= 0) return null;
    if (typeof row.url !== "string" || !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(row.url)) return null;
    if (typeof row.token !== "string" || row.token === "") return null;
    return { pid: row.pid, url: row.url.replace(/\/$/, ""), token: row.token };
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isFabricProcess(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("fabric_service");
  } catch {
    return false;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

async function publishedFabricResponsive(published: PublishedFabric): Promise<boolean> {
  if (!pidAlive(published.pid)) return false;
  try {
    const res = await fetch(`${published.url}/v1/health`, {
      headers: { authorization: `Bearer ${published.token}` },
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function watchFabricService(): void {
  fabricMonitor ??= setInterval(() => {
    if (state === "stopped" || fabricChild !== null || fabricRestart !== null || fabricStarting || fabricRestartPolicy.gaveUp) return;
    const published = publishedFabric();
    if (published === null) {
      fabricAdoptedPid = null;
      void startFabricService();
      return;
    }
    void publishedFabricResponsive(published).then((responsive) => {
      if (responsive || state === "stopped" || fabricChild !== null) return;
      if (fabricAdoptedPid === published.pid) fabricAdoptedPid = null;
      void startFabricService();
    });
  }, 2000);
  fabricMonitor.unref();
}

async function startFabricService(): Promise<void> {
  if (fabricChild !== null || fabricStarting) return;
  fabricStarting = true;
  try {
    const published = publishedFabric();
    if (published !== null && await publishedFabricResponsive(published)) {
      fabricAdoptedPid = published.pid;
      watchFabricService();
      return;
    }
    const here = dirname(fileURLToPath(import.meta.url));
    const engineRoot = [resolve(here, "..", ".."), resolve(here, "..")].find((candidate) => existsSync(join(candidate, "fabric_service", "app.py")));
    if (engineRoot === undefined) {
      console.error("fabric service is not installed next to llm-host");
      return;
    }
    const python = join(engineRoot, ".venv", "bin", "python");
    const app = join(engineRoot, "fabric_service", "app.py");
    if (!existsSync(python) || !existsSync(app)) {
      console.error("fabric service is not installed next to llm-host");
      return;
    }
    const port = await freePort();
    const token = randomBytes(16).toString("hex");
    const granted = process.env.FABRIC_GRANTED_ROOTS ?? appDataDir;
    const child = spawn(python, [app], {
      env: {
        ...process.env,
        FABRIC_DATA_DIR: appDataDir,
        FABRIC_TOKEN: token,
        FABRIC_PORT: String(port),
        FABRIC_GRANTED_ROOTS: granted,
        FABRIC_DOMAIN_ROOTS: process.env.FABRIC_DOMAIN_ROOTS ?? "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    fabricChild = child;
    const startedAt = performance.now();
    fabricAdoptedPid = null;
    child.stdout?.on("data", (data: Buffer) => {
      for (const line of data.toString().split("\n")) if (line.trim()) console.error(`[fabric] ${line}`);
    });
    child.stderr?.on("data", (data: Buffer) => {
      for (const line of data.toString().split("\n")) if (line.trim()) console.error(`[fabric] ${line}`);
    });
    child.on("exit", (code, signal) => {
      if (fabricChild !== child) return;
      fabricChild = null;
      if (state === "stopped") return;
      console.error(`fabric service exited: code ${code ?? "null"} signal ${signal ?? "null"}`);
      const delay = fabricRestartPolicy.onExit(performance.now() - startedAt);
      if (delay === null) {
        console.error("fabric service keeps exiting during startup; not relaunching it again until the app restarts");
        return;
      }
      fabricRestart ??= setTimeout(() => {
        fabricRestart = null;
        void startFabricService();
      }, delay);
      fabricRestart.unref();
    });
    watchFabricService();
  } finally {
    fabricStarting = false;
  }
}

// llm-host/2: when CAUSERIE_LLM_HOST_SOCK is set the control protocol runs over a unix domain socket
// instead of the Node IPC channel, so the engine can outlive an extension-host restart within a grace period.
const sockPath = process.env.CAUSERIE_LLM_HOST_SOCK;
let transport: SocketTransport | null = null;
let requestShutdown: () => void = () => process.exit(0);

process.once("exit", () => {
  if (fabricRestart !== null) clearTimeout(fabricRestart);
  fabricChild?.kill("SIGTERM");
  if (fabricAdoptedPid !== null && isFabricProcess(fabricAdoptedPid)) process.kill(fabricAdoptedPid, "SIGTERM");
  transport?.cleanupFiles();
});
const slots = new ModelSlots(addon);
const kv = new KvSnapshots(new SnapshotStore(join(appDataDir, "kv")), addon, "llm-host/1");
const testHooks = process.env.CAUSERIE_LLM_HOST_TEST_HOOKS === "1";
let busy = false;
let state: "starting" | "ready" | "restarting" | "failed" | "stopped" = "starting";
let firstDevice = "CPU";
let devices: GpuDeviceInfo[] = [];

function sendIpc(message: Record<string, unknown>): void {
  if (transport !== null) {
    transport.send(message);
    return;
  }
  const p = process as NodeJS.Process & { send?: (message: Record<string, unknown>) => void };
  if (typeof p.send === "function") p.send(message);
}

let ipc: IpcServer;
interface GenerationRecord {
  nativeId?: number;
  cancelRequested: boolean;
  text: string;
  state: "active" | "complete" | "error";
  stats?: { promptTokens: number; genTokens: number; ttftMs: number; tokPerSec: number; reusedTokens: number };
  error?: { code: string; message: string; partialText: string };
}
const activeByRequest = new Map<string, GenerationRecord>();
const GENERATION_RESULT_RETENTION_MS = 10 * 60 * 1000;
function retireGeneration(requestId: string): void {
  setTimeout(() => activeByRequest.delete(requestId), GENERATION_RESULT_RETENTION_MS).unref();
}
function newGenerationRecord(): GenerationRecord {
  return { cancelRequested: false, text: "", state: "active" };
}
const queues = new Map<number, Promise<void>>();
const keySlots = new Map<string, number>();
let nextInternalRequest = 1;

function enqueue<T>(slot: number, work: () => Promise<T>): Promise<T> {
  const prior = queues.get(slot) ?? Promise.resolve();
  const result = prior.then(work);
  queues.set(slot, result.then(() => undefined, () => undefined));
  return result;
}

function classifyGenerationError(code: string | undefined, message: string | undefined): string {
  if (code === "CANCELLED") return "CANCELLED";
  const text = `${code ?? ""} ${message ?? ""}`.toLowerCase();
  if (text.includes("context") || text.includes("kv") && text.includes("full")) return text.includes("kv") ? "KV_FULL" : "CONTEXT_TOO_LARGE";
  return code === "KV_FULL" || code === "BUSY" || code === "INTERNAL" ? code : "INTERNAL";
}

async function probeDevices(): Promise<GpuDeviceInfo[]> {
  const probe = await awaitProbe();
  devices = probe.devices;
  const first = probe.devices[0];
  firstDevice = first === undefined ? "CPU" : `${first.backend}:${first.name}`;
  return probe.devices;
}

async function modelMeta(path: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await addon.meta(path)) as Record<string, unknown>;
  } catch (error) {
    throw typedError("MODEL_NOT_FOUND", error instanceof Error ? error.message : String(error));
  }
}

async function loadModel(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const path = typeof params.path === "string" ? params.path : "";
  if (path.length === 0 || !existsSync(path)) throw typedError("MODEL_NOT_FOUND", `model not found: ${path}`);
  if (testHooks && typeof params._testFault === "string") throw typedError(params._testFault, "deterministic test fault");
  const contextSize = typeof params.contextSize === "number" ? params.contextSize : 4096;
  const gpuLayers = params.gpuLayers === "auto" || typeof params.gpuLayers === "number" ? params.gpuLayers : "auto";
  const available = await probeDevices();
  const device = gpuLayers === "auto" ? available[0] ?? null : null;
  const meta = await modelMeta(path);
  ipc.event("model.progress", { slot: 0, fraction: 0 });
  const role = params.role === "chat" ? "chat" : "packs";
  const lease = await slots.acquire({ path, role, contextSize, gpuLayers, device });
  const slot = lease.slot;
  const gpuInfo = lease.gpuInfo.length > 0 ? (JSON.parse(lease.gpuInfo) as { gpuLayers?: number; layersTotal?: number; device?: string | null }) : {};
  lease.release();
  ipc.event("model.progress", { slot, fraction: 1 });
  return {
    slot,
    device: gpuInfo.device ?? null,
    gpuLayers: gpuInfo.gpuLayers ?? 0,
    layersTotal: gpuInfo.layersTotal ?? meta.nLayer ?? 0,
    contextSize: lease.contextSize,
    hasChatTemplate: lease.hasChatTemplate,
  };
}

async function renderPrompt(slot: number, messages: PromptTurn[], constraint: unknown): Promise<{ prompt: string; grammar?: string; grammarPrefill?: string }> {
  const info = slots.slotInfo(slot);
  if (info === null) throw typedError("MODEL_NOT_FOUND", "unknown model slot");
  let grammar: string | undefined;
  let schema: unknown;
  if (typeof constraint === "object" && constraint !== null) {
    const c = constraint as { type?: string; schema?: unknown; jsonSchema?: unknown; json_schema?: { schema?: unknown } };
    schema = c.schema ?? c.jsonSchema ?? c.json_schema?.schema;
    if (schema === undefined && c.type === "json_object") schema = { type: "object" };
  }
  if (schema !== undefined) grammar = addon.grammarFromJsonSchema(JSON.stringify(schema));
  if (info.hasChatTemplate) {
    try {
      const prompt = await renderWithChatTemplate(messages, (request) => Promise.resolve(addon.applyChatTemplate(slot, request)));
      return { prompt, ...(grammar !== undefined ? { grammar } : {}) };
    } catch {
      // Fall back below; a malformed embedded template must not prevent inference.
    }
  }
  return { prompt: render(messages, false), ...(grammar !== undefined ? { grammar } : {}) };
}

interface GenerationRun {
  requestKey: string;
  slot: number;
  prompt: string;
  options: Record<string, unknown>;
  reuse: boolean;
  key?: { conversationId: string; roleKey: string };
  onToken?: (text: string, n: number) => void;
  onDone?: (stats: { promptTokens: number; genTokens: number; ttftMs: number; tokPerSec: number; reusedTokens: number }) => void;
  onError?: (code: string, message: string, partialText: string) => void;
}

function startNativeGeneration(run: GenerationRun): Promise<string> {
  return enqueue(run.slot, async () => {
    const pin = slots.pinSlot(run.slot);
    if (pin === null) throw typedError("MODEL_NOT_FOUND", "unknown model slot");
    busy = true;
    let content = "";
    try {
      if (run.key !== undefined) {
        const restored = await kv.restore(run.slot, {
          convId: run.key.conversationId,
          roleKey: run.key.roleKey,
          modelPath: pin.path,
          fingerprint: pin.fingerprint,
          ctxSize: pin.contextSize,
        });
        if (restored) run.reuse = true;
      }
      const active = activeByRequest.get(run.requestKey);
      const donePromise = new Promise<string>((resolve, reject) => {
        const nativeId = addon.generateStart(
          run.slot,
          run.prompt,
          { ...run.options, reuse: run.reuse },
          (event) => {
            if (event.type === "token") {
              const text = event.text ?? "";
              content += text;
              if (active !== undefined) active.text += text;
              run.onToken?.(text, event.n ?? 0);
              return;
            }
            if (event.type === "done" && event.stats !== undefined) {
              if (active !== undefined) {
                active.state = "complete";
                active.stats = event.stats;
                retireGeneration(run.requestKey);
              }
              run.onDone?.(event.stats);
              resolve(content);
              return;
            }
            const code = classifyGenerationError(event.code, event.message);
            if (active !== undefined) {
              active.state = "error";
              active.error = { code, message: event.message ?? "generation failed", partialText: event.partialText ?? content };
              active.text = event.partialText ?? content;
              retireGeneration(run.requestKey);
            }
            run.onError?.(code, event.message ?? "generation failed", event.partialText ?? content);
            reject(Object.assign(new Error(event.message ?? "generation failed"), { code }));
          },
        );
        if (active !== undefined) {
          active.nativeId = nativeId;
          if (active.cancelRequested) addon.generateCancel(nativeId);
        }
      });
      const result = await donePromise;
      if (run.key !== undefined) {
        keySlots.set(entryKey(run.key.conversationId, run.key.roleKey), run.slot);
        await kv.save(run.slot, {
          convId: run.key.conversationId,
          roleKey: run.key.roleKey,
          modelPath: pin.path,
          fingerprint: pin.fingerprint,
          ctxSize: pin.contextSize,
        });
      }
      return result;
    } finally {
      busy = false;
      pin.release();
    }
  });
}

async function prepareGeneration(params: Record<string, unknown>): Promise<{ slot: number; prompt: string; options: Record<string, unknown>; key?: { conversationId: string; roleKey: string } }> {
  if (testHooks && typeof params._testFault === "string") throw typedError(params._testFault, "deterministic test fault");
  const slot = typeof params.slot === "number" ? params.slot : -1;
  if (slots.slotInfo(slot) === null) throw typedError("MODEL_NOT_FOUND", "unknown model slot");
  const rawPrompt = typeof params.prompt === "string" ? params.prompt : null;
  if (rawPrompt === null && !Array.isArray(params.messages)) throw typedError("INTERNAL", "messages must be an array");
  const messages = (Array.isArray(params.messages) ? params.messages : []) as PromptTurn[];
  const merged = mergeParams(DEFAULT_GENERATION, (params.params ?? {}) as Partial<typeof DEFAULT_GENERATION>);
  const invalid = validateParams(merged);
  if (invalid !== null) throw typedError("INTERNAL", invalid);
  const rendered = rawPrompt !== null ? { prompt: rawPrompt } : await renderPrompt(slot, messages, params.constraint);
  const keyValue = typeof params.key === "object" && params.key !== null ? (params.key as { conversationId?: unknown; roleKey?: unknown }) : undefined;
  const key = typeof keyValue?.conversationId === "string" && typeof keyValue.roleKey === "string" ? { conversationId: keyValue.conversationId, roleKey: keyValue.roleKey } : undefined;
  return {
    slot,
    prompt: rendered.prompt,
    options: {
      temperature: merged.temperature,
      topP: merged.topP,
      topK: merged.topK,
      repeatPenalty: merged.repeatPenalty,
      seed: merged.seed,
      maxTokens: merged.maxTokens,
      ...(rendered.grammar !== undefined ? { grammar: rendered.grammar } : {}),
      ...(rendered.grammarPrefill !== undefined ? { grammarPrefill: rendered.grammarPrefill } : {}),
    },
    ...(key !== undefined ? { key } : {}),
  };
}

async function handleMethod(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case "engine.info":
      return { version: sockPath !== undefined ? "llm-host/2" : "llm-host/1", pid: process.pid, device: firstDevice, devices, backends: ["CPU", devices.length > 0 ? "Vulkan" : null].filter((x) => x !== null), slots: slots.stats().entries };
    case "engine.shutdown":
      // /2 addition: graceful client-requested shutdown. The reply is sent first; the exit follows on a
      // short delay so the response can flush over the socket.
      setTimeout(() => requestShutdown(), 150).unref();
      return null;
    case "model.meta":
      return modelMeta(typeof params.path === "string" ? params.path : "");
    case "model.load":
      return loadModel(params);
    case "model.unload": {
      const slot = typeof params.slot === "number" ? params.slot : -1;
      if (!slots.unloadSlot(slot)) throw typedError("MODEL_NOT_FOUND", "unknown or busy model slot");
      return null;
    }
    case "tokens.count": {
      const slot = typeof params.slot === "number" ? params.slot : -1;
      const text = typeof params.text === "string" ? params.text : "";
      if (slots.slotInfo(slot) === null) throw typedError("MODEL_NOT_FOUND", "unknown model slot");
      return { count: addon.tokenCount(slot, text) };
    }
    case "generate.start": {
      const requestId = typeof params.requestId === "string" ? params.requestId : `request-${nextInternalRequest++}`;
      try {
        const prepared = await prepareGeneration(params);
        activeByRequest.set(requestId, newGenerationRecord());
        setImmediate(() => ipc.event("phase", { requestId, phase: "answer" }));
        void startNativeGeneration({
          requestKey: requestId,
          slot: prepared.slot,
          prompt: prepared.prompt,
          options: prepared.options,
          reuse: false,
          ...(prepared.key !== undefined ? { key: prepared.key } : {}),
          onToken: (text, n) => ipc.event("token.batch", { requestId, text, n }),
          onDone: (stats) => {
            const record = activeByRequest.get(requestId);
            if (record !== undefined) {
              record.state = "complete";
              record.stats = stats;
              retireGeneration(requestId);
            }
            ipc.event("generate.done", { requestId, stats });
          },
          onError: (code, message, partialText) => {
            const record = activeByRequest.get(requestId);
            if (record !== undefined) {
              record.state = "error";
              record.error = { code, message, partialText };
              record.text = partialText;
              retireGeneration(requestId);
            }
            ipc.event("generate.error", { requestId, code, message, partialText });
          },
        }).catch(() => undefined);
        return { accepted: true };
      } catch (error) {
        if (testHooks && typeof params._testFault === "string") throw error;
        throw error;
      }
    }
    case "generate.status": {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const record = activeByRequest.get(requestId);
      if (record === undefined) throw typedError("GENERATION_NOT_FOUND", `unknown generation ${requestId}`);
      return {
        requestId,
        state: record.state,
        text: record.text,
        ...(record.stats !== undefined ? { stats: record.stats } : {}),
        ...(record.error !== undefined ? { error: record.error } : {}),
      };
    }
    case "generate.cancel": {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const active = activeByRequest.get(requestId);
      if (active !== undefined) {
        active.cancelRequested = true;
        if (active.nativeId !== undefined) addon.generateCancel(active.nativeId);
      }
      return { status: "cancelled" };
    }
    case "state.save": {
      const key = params.key as { conversationId?: string; roleKey?: string } | undefined;
      if (typeof key?.conversationId !== "string" || typeof key.roleKey !== "string") throw typedError("INTERNAL", "state key required");
      const slot = keySlots.get(entryKey(key.conversationId, key.roleKey));
      const info = slot === undefined ? null : slots.slotInfo(slot);
      if (slot === undefined || info === null) throw typedError("MODEL_NOT_FOUND", "no state for key");
      await kv.save(slot, { convId: key.conversationId, roleKey: key.roleKey, modelPath: info.path, fingerprint: info.fingerprint, ctxSize: info.contextSize });
      return null;
    }
    case "state.drop": {
      const key = params.key as { conversationId?: string; roleKey?: string } | undefined;
      if (typeof key?.conversationId !== "string" || typeof key.roleKey !== "string") throw typedError("INTERNAL", "state key required");
      kv.drop(key.conversationId, key.roleKey);
      return null;
    }
    default:
      throw typedError("INTERNAL", `unknown method: ${method}`);
  }
}

ipc = new IpcServer(sendIpc, handleMethod);
process.on("message", (message) => {
  void ipc.handle(message);
});
setInterval(() => {
  ipc.event("heartbeat", { state, busy });
}, 1000).unref();

function findModelPath(): string | null {
  return chooseModelPath(appDataDir ?? "");
}

// extraction workloads write long JSON (the fabric core never sends max_tokens; found in the spec 004 parity pass:
// a 512 ceiling truncated claims JSON mid-string)
const DEFAULT_ALIAS_MAX_TOKENS = 4096;
const configuredAliasMaxTokens = Number(process.env.CAUSERIE_ALIAS_MAX_TOKENS ?? "");
const aliasMaxTokens = Number.isInteger(configuredAliasMaxTokens) && configuredAliasMaxTokens > 0 ? configuredAliasMaxTokens : DEFAULT_ALIAS_MAX_TOKENS;

let cachedAliasSlot: number | null = null;
async function generateForAlias(request: HttpGenerationRequest): Promise<HttpGenerationResult> {
  if (cachedAliasSlot === null || slots.slotInfo(cachedAliasSlot) === null) {
    const path = findModelPath();
    if (path === null) throw new Error("no local model is available for aliases");
    const loaded = (await loadModel({ path, gpuLayers: "auto", contextSize: 16384 })) as { slot: number };
    cachedAliasSlot = loaded.slot;
  }
  const slot = cachedAliasSlot;
  const prepared = await prepareGeneration(
    {
      slot,
      messages: request.messages,
      params: { temperature: request.temperature ?? 0, maxTokens: request.maxTokens ?? aliasMaxTokens },
      constraint: request.responseFormat,
    },
  );
  const key = `http-${nextInternalRequest++}`;
  activeByRequest.set(key, newGenerationRecord());
  let stats = { promptTokens: 0, genTokens: 0, ttftMs: 0, tokPerSec: 0, reusedTokens: 0 };
  const content = await startNativeGeneration({
    requestKey: key,
    slot,
    prompt: prepared.prompt,
    options: prepared.options,
    reuse: false,
    ...(request.onToken !== undefined ? { onToken: (text: string) => request.onToken?.(text) } : {}),
    onDone: (s) => {
      stats = s;
    },
  });
  activeByRequest.delete(key);
  return { content, stats, model: request.alias };
}

async function main(): Promise<void> {
  // Publish the control socket before the slower device/fabric/http startup. A replacement extension
  // host can then adopt the engine immediately and observe heartbeats in the "starting" state instead
  // of mistaking normal initialization for a dead engine.
  if (sockPath !== undefined) {
    const graceSeconds = Number(process.env.CAUSERIE_LLM_HOST_DISCONNECT_GRACE_S ?? "30");
    transport = new SocketTransport({
      path: sockPath,
      graceMs: (Number.isFinite(graceSeconds) && graceSeconds > 0 ? graceSeconds : 30) * 1000,
      onMessage: (message, conn) => void ipc.handle(message, (reply) => transport?.sendTo(conn, reply)),
      onIdleTimeout: () => requestShutdown(),
    });
    await transport.listen();
  }
  await probeDevices();
  await startFabricService();
  const http = await startHttpServer(
    {
      device: () => firstDevice,
      contextTokens: () => 16384,
      aliases: () => [...ALIASES],
      generateForAlias,
    },
    runtimeDir ?? "",
  );
  state = "ready";
  const shutdown = () => {
    if (state === "stopped") return;
    state = "stopped";
    transport?.close();
    void http.close().finally(() => process.exit(0));
  };
  requestShutdown = shutdown;
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

void main().catch((error) => {
  state = "failed";
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
