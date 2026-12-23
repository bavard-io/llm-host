// src/main.ts
import { createRequire } from "node:module";
import { spawn as spawn2 } from "node:child_process";
import { randomBytes as randomBytes2 } from "node:crypto";
import { existsSync as existsSync5, mkdirSync as mkdirSync2, readFileSync as readFileSync4 } from "node:fs";
import { createServer as createServer3 } from "node:net";
import { dirname, join as join5, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// src/ipc.ts
var IpcServer = class {
  send;
  handler;
  constructor(send, handler) {
    this.send = send;
    this.handler = handler;
  }
  async handle(message, send = this.send) {
    if (typeof message !== "object" || message === null) return;
    const request = message;
    if (typeof request.method !== "string" || request.id === void 0) return;
    try {
      const result = await this.handler(request.method, request.params ?? {});
      send({ id: request.id, ok: true, result: result ?? null });
    } catch (error) {
      const e = error;
      send({
        id: request.id,
        ok: false,
        error: {
          code: typeof e.code === "string" ? e.code : "INTERNAL",
          message: typeof e.message === "string" ? e.message : String(error),
          ...typeof e.hint === "string" ? { hint: e.hint } : {}
        }
      });
    }
  }
  event(event, params) {
    this.send({ event, params });
  }
};
function typedError(code, message, hint) {
  const error = new Error(message);
  error.code = code;
  if (hint !== void 0) error.hint = hint;
  return error;
}

// src/sock.ts
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
var SocketTransport = class _SocketTransport {
  path;
  onMessage;
  onIdleTimeout;
  graceMs;
  bufferLimit;
  server = null;
  client = null;
  candidate = null;
  candidateTimer = null;
  everConnected = false;
  buffer = [];
  graceTimer = null;
  closed = false;
  constructor(options) {
    this.path = options.path;
    this.onMessage = options.onMessage;
    this.onIdleTimeout = options.onIdleTimeout;
    this.graceMs = options.graceMs;
    this.bufferLimit = options.bufferLimit ?? 256;
  }
  pidFileAlive() {
    try {
      const pid = Number(readFileSync(this.pidFile(), "utf8").trim());
      if (!Number.isInteger(pid) || pid <= 0) return false;
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  static async accepting(path) {
    return new Promise((resolve2) => {
      const conn = createConnection(path);
      let settled2 = false;
      const done = (value) => {
        if (settled2) return;
        settled2 = true;
        conn.destroy();
        resolve2(value);
      };
      const timer = setTimeout(() => done(false), 150);
      timer.unref();
      conn.once("connect", () => {
        clearTimeout(timer);
        done(true);
      });
      conn.once("error", () => {
        clearTimeout(timer);
        done(false);
      });
    });
  }
  async listen() {
    if (existsSync(this.path)) {
      if (await _SocketTransport.accepting(this.path) || this.pidFileAlive()) {
        throw new Error(`another llm-host engine already listens on ${this.path}`);
      }
      try {
        unlinkSync(this.path);
      } catch {
      }
    }
    return new Promise((resolveListen, reject) => {
      const server = createServer((conn) => this.accept(conn));
      server.once("error", reject);
      server.listen(this.path, () => {
        try {
          chmodSync(this.path, 384);
        } catch {
        }
        writeFileSync(this.pidFile(), `${process.pid}
`, { mode: 384 });
        this.server = server;
        resolveListen();
      });
    });
  }
  pidFile() {
    return `${this.path}.pid`;
  }
  accept(conn) {
    if (this.client !== null || this.candidate !== null || this.closed) {
      conn.destroy();
      return;
    }
    this.candidate = conn;
    this.candidateTimer = setTimeout(() => {
      if (this.candidate === conn) {
        this.candidate = null;
        conn.destroy();
      }
    }, 1e3);
    this.candidateTimer.unref();
    conn.setEncoding("utf8");
    let pending = "";
    conn.on("data", (chunk) => {
      pending += chunk;
      for (; ; ) {
        const newline = pending.indexOf("\n");
        if (newline < 0) break;
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line.length === 0) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof message !== "object" || message === null) continue;
        if (this.client !== conn) {
          if (this.candidate !== conn) continue;
          this.client = conn;
          this.candidate = null;
          if (this.candidateTimer !== null) {
            clearTimeout(this.candidateTimer);
            this.candidateTimer = null;
          }
          this.everConnected = true;
          this.cancelGrace();
          if (message.ack === true) conn.write('{"handshake":"ok"}\n');
          const replay = this.buffer;
          this.buffer = [];
          for (const replayLine of replay) conn.write(replayLine);
        }
        if (message.handshake === true) continue;
        this.onMessage(message, conn);
      }
    });
    conn.on("error", () => void 0);
    conn.on("close", () => {
      if (this.candidate === conn) {
        this.candidate = null;
        if (this.candidateTimer !== null) {
          clearTimeout(this.candidateTimer);
          this.candidateTimer = null;
        }
      }
      if (this.client !== conn) return;
      this.client = null;
      this.startGrace();
    });
  }
  sendTo(conn, message) {
    if (this.closed || conn.destroyed || !conn.writable) return;
    conn.write(`${JSON.stringify(message)}
`);
  }
  send(message) {
    if (this.closed) return;
    const line = `${JSON.stringify(message)}
`;
    if (this.client !== null) {
      this.client.write(line);
      return;
    }
    const event = typeof message.event === "string" ? message.event : null;
    if (event === null || event === "heartbeat") return;
    this.buffer.push(line);
    if (this.buffer.length > this.bufferLimit) this.buffer.splice(0, this.buffer.length - this.bufferLimit);
  }
  cancelGrace() {
    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
  }
  startGrace() {
    if (!this.everConnected || this.closed || this.graceTimer !== null) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      if (this.client === null) this.onIdleTimeout();
    }, this.graceMs);
    this.graceTimer.unref();
  }
  cleanupFiles() {
    for (const file of [this.path, this.pidFile()]) {
      try {
        if (existsSync(file)) unlinkSync(file);
      } catch {
      }
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.cancelGrace();
    this.candidate?.destroy();
    this.candidate = null;
    this.client?.destroy();
    this.client = null;
    this.server?.close();
    this.server = null;
    this.cleanupFiles();
  }
};

// src/http.ts
import { createServer as createServer2 } from "node:http";
import { randomBytes } from "node:crypto";
import { chmodSync as chmodSync2, writeFileSync as writeFileSync2, rmSync } from "node:fs";
import { join } from "node:path";
var ALIASES = ["local-planner", "local-planner-fallback", "local-writer", "local-fast", "local-extract"];
function sendJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}
async function readBody(req) {
  let data = "";
  for await (const chunk of req) data += String(chunk);
  return data.length > 0 ? JSON.parse(data) : {};
}
function errorPayload(type, message) {
  return { error: { type, message } };
}
async function startHttpServer(host, runtimeDir2) {
  const token = randomBytes(24).toString("hex");
  const server = createServer2((req, res) => {
    void (async () => {
      try {
        if ((req.headers.authorization ?? "") !== `Bearer ${token}`) {
          sendJson(res, 401, errorPayload("unauthorized", "bearer key required"));
          return;
        }
        const url2 = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && url2.pathname === "/v1/models") {
          sendJson(res, 200, {
            object: "list",
            data: host.aliases().map((id) => ({ id, object: "model", owned_by: "causerie", capabilities: { tools: false } }))
          });
          return;
        }
        if (req.method === "POST" && url2.pathname === "/v1/chat/completions") {
          const body = await readBody(req);
          if (typeof body.model !== "string" || !host.aliases().includes(body.model)) {
            sendJson(res, 404, errorPayload("model_not_found", "unknown model alias"));
            return;
          }
          if (!Array.isArray(body.messages)) {
            sendJson(res, 400, errorPayload("invalid_request", "messages must be an array"));
            return;
          }
          if (body.stream === true) {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
            const id = `chatcmpl-${randomBytes(8).toString("hex")}`;
            const writeChunk = (value) => res.write(`data: ${JSON.stringify(value)}

`);
            try {
              const result = await host.generateForAlias({
                alias: body.model,
                messages: body.messages,
                temperature: body.temperature,
                maxTokens: body.max_tokens,
                responseFormat: body.response_format,
                onToken: (text) => {
                  writeChunk({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
                }
              });
              writeChunk({ id, object: "chat.completion.chunk", model: result.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
              writeChunk({
                id,
                object: "chat.completion.chunk",
                model: result.model,
                choices: [],
                usage: {
                  prompt_tokens: result.stats.promptTokens,
                  completion_tokens: result.stats.genTokens,
                  total_tokens: result.stats.promptTokens + result.stats.genTokens
                }
              });
              res.write("data: [DONE]\n\n");
              res.end();
            } catch (error) {
              res.end();
            }
            return;
          }
          const timeoutMs = Number(process.env.CAUSERIE_LOCAL_LLM_TIMEOUT_MS ?? 9e5);
          let timer;
          try {
            const result = await Promise.race([
              host.generateForAlias({
                alias: body.model,
                messages: body.messages,
                temperature: body.temperature,
                maxTokens: body.max_tokens,
                responseFormat: body.response_format
              }),
              new Promise((_resolve, reject) => {
                timer = setTimeout(() => reject(Object.assign(new Error("alias timeout"), { timeout: true })), timeoutMs);
              })
            ]);
            sendJson(res, 200, {
              id: `chatcmpl-${randomBytes(8).toString("hex")}`,
              object: "chat.completion",
              created: Math.floor(Date.now() / 1e3),
              model: result.model,
              choices: [{ index: 0, message: { role: "assistant", content: result.content }, finish_reason: "stop" }],
              usage: {
                prompt_tokens: result.stats.promptTokens,
                completion_tokens: result.stats.genTokens,
                total_tokens: result.stats.promptTokens + result.stats.genTokens
              }
            });
          } catch (error) {
            if (error.timeout === true) sendJson(res, 504, errorPayload("timeout", "alias timeout"));
            else sendJson(res, 500, errorPayload("internal_error", error instanceof Error ? error.message : String(error)));
          } finally {
            if (timer !== void 0) clearTimeout(timer);
          }
          return;
        }
        sendJson(res, 404, errorPayload("not_found", "not found"));
      } catch (error) {
        sendJson(res, 500, errorPayload("internal_error", error instanceof Error ? error.message : String(error)));
      }
    })();
  });
  await new Promise((resolve2, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve2());
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("HTTP server has no address");
  const url = `http://127.0.0.1:${address.port}/v1`;
  const handshake = join(runtimeDir2, "model.json");
  writeFileSync2(
    handshake,
    JSON.stringify({ url, token, pid: process.pid, version: "engine-services/1", device: host.device(), contextTokens: host.contextTokens() }),
    { mode: 384 }
  );
  chmodSync2(handshake, 384);
  return {
    server,
    url,
    token,
    close: async () => {
      rmSync(handshake, { force: true });
      await new Promise((resolve2) => server.close(() => resolve2()));
    }
  };
}

// src/device.ts
import { spawn } from "node:child_process";
import { existsSync as existsSync2 } from "node:fs";
import { join as join2 } from "node:path";
var PROBE_TIMEOUT_MS = 900;
var FIT_SAFETY = 0.8;
var MAX_GPU_RETRIES = 4;
var FALLBACK_CONTEXT_SIZE = 4096;
var nodeRunner = async (exe, gpuDir, timeoutMs) => {
  const child = spawn(exe, [gpuDir], { stdio: ["ignore", "pipe", "ignore"] });
  let stdout = "";
  let timedOut = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  const code = await new Promise((resolve2) => {
    child.on("error", () => resolve2(-1));
    child.on("close", (codeValue) => resolve2(codeValue ?? -1));
  });
  clearTimeout(timer);
  return { code, stdout, timedOut };
};
function parseProbeStdout(text) {
  let parsed;
  try {
    parsed = JSON.parse(text.trim());
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || !Array.isArray(parsed.devices)) return null;
  const out = [];
  for (const item of parsed.devices) {
    if (typeof item !== "object" || item === null) return null;
    const d = item;
    if (typeof d.name !== "string" || typeof d.backend !== "string" || typeof d.freeBytes !== "number" || typeof d.totalBytes !== "number") {
      return null;
    }
    out.push({ name: d.name, backend: d.backend, freeBytes: d.freeBytes, totalBytes: d.totalBytes });
  }
  return out;
}
async function runProbe(nativeDir2, deps = {}) {
  const exists = deps.exists ?? existsSync2;
  const runner = deps.runner ?? nodeRunner;
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  const exe = join2(nativeDir2, process.platform === "win32" ? "lls_probe.exe" : "lls_probe");
  const gpuDir = join2(nativeDir2, "gpu");
  if (!exists(exe)) return { status: "unavailable", devices: [], reason: "probe binary missing" };
  if (!exists(gpuDir)) return { status: "unavailable", devices: [], reason: "no gpu backends staged" };
  let result;
  try {
    result = await runner(exe, gpuDir, timeoutMs);
  } catch (error) {
    return { status: "error", devices: [], reason: `probe spawn: ${String(error)}` };
  }
  if (result.timedOut) return { status: "timeout", devices: [], reason: "probe killed" };
  if (result.code !== 0) return { status: "error", devices: [], reason: `probe exit ${result.code}` };
  const devices2 = parseProbeStdout(result.stdout);
  if (devices2 === null) return { status: "error", devices: [], reason: "probe output invalid" };
  return devices2.length > 0 ? { status: "available", devices: devices2 } : { status: "unavailable", devices: [], reason: "no devices" };
}
var inFlight = null;
var settled = null;
var faultedDevices = /* @__PURE__ */ new Set();
function startProbe(nativeDir2, deps = {}) {
  if (inFlight !== null || settled !== null) return;
  inFlight = runProbe(nativeDir2, deps).then((result) => {
    settled = result;
    inFlight = null;
    return result;
  });
}
async function awaitProbe(budgetMs = PROBE_TIMEOUT_MS) {
  if (settled !== null) return settled;
  if (inFlight === null) return { status: "unavailable", devices: [], reason: "probe not started" };
  let timedOut = false;
  const timeout = new Promise((resolve2) => {
    setTimeout(() => {
      timedOut = true;
      resolve2({ status: "timeout", devices: [], reason: "probe budget elapsed" });
    }, budgetMs);
  });
  const result = await Promise.race([inFlight, timeout]);
  if (timedOut) return result;
  return result;
}
function deviceKey(device) {
  return `${device.backend}:${device.name}`;
}
function latchGpuFault(device) {
  faultedDevices.add(deviceKey(device));
}
function isGpuFaulted(device) {
  return faultedDevices.has(deviceKey(device));
}
function fitGpuLayers(model, device) {
  if (model.layersTotal <= 0 || model.fileBytes <= 0) return 0;
  const budget = Math.floor(device.freeBytes * FIT_SAFETY);
  if (model.fileBytes <= budget) return model.layersTotal;
  const perLayer = model.fileBytes / model.layersTotal;
  return Math.max(0, Math.min(model.layersTotal, Math.floor(budget / perLayer)));
}
function gpuRetryPlan(initialLayers, layersTotal) {
  const out = [];
  let current = Math.max(0, Math.min(initialLayers, layersTotal));
  for (let retry = 0; retry <= MAX_GPU_RETRIES && current > 0; retry++) {
    out.push(current);
    current = Math.floor(current / 2);
  }
  if (out[out.length - 1] !== 0) out.push(0);
  return out;
}
function shouldRetryAsMemoryError(message) {
  const m = message.toLowerCase();
  return m.includes("alloc") || m.includes("memory") || m.includes("oom") || m.includes("out of memory");
}
function contextRetrySize(contextSize) {
  return contextSize === FALLBACK_CONTEXT_SIZE ? null : FALLBACK_CONTEXT_SIZE;
}

// src/slots.ts
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
var MAX_MODEL_SLOTS = 2;
var MAX_CONTEXTS_PER_MODEL = 2;
var SlotBusyError = class extends Error {
  code = "BUSY";
  constructor(message = "all model slots are pinned") {
    super(message);
  }
};
var SlotLimitError = class extends Error {
  code = "BUSY";
  constructor(message) {
    super(message);
  }
};
function modelFingerprint(path) {
  const st = statSync(path);
  const width = 64 * 1024;
  const fd = openSync(path, "r");
  try {
    const len = Math.min(width, st.size);
    const head = Buffer.alloc(len);
    const tail = Buffer.alloc(len);
    readSync(fd, head, 0, len, 0);
    readSync(fd, tail, 0, len, Math.max(0, st.size - len));
    const hash = createHash("sha256").update(head).update(tail).digest("hex");
    return `${st.size}:${st.mtimeMs}:${hash}`;
  } finally {
    closeSync(fd);
  }
}
function errorCode(error) {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
var ModelSlots = class {
  models = /* @__PURE__ */ new Map();
  loading = /* @__PURE__ */ new Map();
  addon;
  now;
  constructor(addon2, options = {}) {
    this.addon = addon2;
    this.now = options.now ?? Date.now;
  }
  async acquire(options) {
    const fingerprint = modelFingerprint(options.path);
    const key = `${options.path}
${fingerprint}`;
    let entry = this.models.get(key);
    if (entry === void 0) {
      let pending = this.loading.get(key);
      if (pending === void 0) {
        pending = this.loadEntry(key, options, fingerprint).finally(() => this.loading.delete(key));
        this.loading.set(key, pending);
      }
      entry = await pending;
    }
    let context = entry.contexts.get(options.role);
    if (context === void 0) {
      if (entry.contexts.size >= MAX_CONTEXTS_PER_MODEL) throw new SlotLimitError("model context limit reached");
      const created = await this.addon.createContext(entry.baseSlot, options.contextSize);
      context = { slot: created.slot, role: options.role, contextSize: created.contextSize, pinned: 0 };
      entry.contexts.set(options.role, context);
    }
    if (context.pinned >= 1) throw new SlotBusyError(`${options.role} context is busy`);
    context.pinned++;
    entry.lastUsed = this.now();
    let released = false;
    return {
      slot: context.slot,
      baseSlot: entry.baseSlot,
      path: entry.path,
      role: options.role,
      fingerprint: entry.fingerprint,
      contextSize: context.contextSize,
      gpuInfo: entry.gpuInfo,
      hasChatTemplate: entry.hasChatTemplate,
      release: () => {
        if (released) return;
        released = true;
        context.pinned = Math.max(0, context.pinned - 1);
        entry.lastUsed = this.now();
      }
    };
  }
  async loadEntry(key, options, fingerprint) {
    this.evictForLoad();
    const loaded = await this.loadWithRetries(options);
    const entry = {
      path: options.path,
      fingerprint,
      baseSlot: loaded.slot,
      contexts: /* @__PURE__ */ new Map([
        [
          options.role,
          { slot: loaded.slot, role: options.role, contextSize: loaded.contextSize, pinned: 0 }
        ]
      ]),
      gpuInfo: loaded.gpuInfo ?? "",
      hasChatTemplate: loaded.hasChatTemplate === true,
      lastUsed: this.now()
    };
    this.models.set(key, entry);
    return entry;
  }
  evictForLoad() {
    if (this.models.size < MAX_MODEL_SLOTS) return;
    const candidates = [...this.models.values()].filter((entry) => [...entry.contexts.values()].every((c) => c.pinned === 0));
    if (candidates.length === 0) throw new SlotBusyError();
    candidates.sort((a, b) => a.lastUsed - b.lastUsed);
    const victim = candidates[0];
    if (victim !== void 0) this.unloadEntry(victim);
  }
  async loadWithRetries(options) {
    let initial = 0;
    let totalLayers = 0;
    if (options.gpuLayers === "auto" && options.device != null && !isGpuFaulted(options.device) && this.addon.meta !== void 0) {
      try {
        const meta = JSON.parse(await this.addon.meta(options.path));
        totalLayers = meta.nLayer ?? 0;
        initial = fitGpuLayers({ fileBytes: meta.fileBytes ?? 0, layersTotal: totalLayers }, options.device);
      } catch {
        initial = 0;
      }
    } else if (typeof options.gpuLayers === "number") {
      initial = options.gpuLayers;
    }
    const attempts = options.device == null || initial === 0 ? [initial] : gpuRetryPlan(initial, totalLayers || initial);
    let contextSize = options.contextSize;
    let lastError;
    for (const layers of attempts) {
      for (; ; ) {
        try {
          return await this.addon.load(options.path, layers, contextSize, { repack: options.repack === true });
        } catch (error) {
          lastError = error;
          if (errorCode(error) === "GPU_FAULT" && options.device != null) latchGpuFault(options.device);
          const retryContext = contextRetrySize(contextSize);
          if ((errorCode(error) === "MODEL_LOAD_OOM" || errorCode(error) === "CONTEXT_TOO_LARGE" || shouldRetryAsMemoryError(errorMessage(error))) && retryContext !== null) {
            contextSize = retryContext;
            continue;
          }
          break;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
  pinSlot(slot) {
    for (const entry of this.models.values()) {
      for (const context of entry.contexts.values()) {
        if (context.slot !== slot) continue;
        if (context.pinned >= 1) throw new SlotBusyError("model context is busy");
        context.pinned++;
        entry.lastUsed = this.now();
        let released = false;
        return {
          path: entry.path,
          fingerprint: entry.fingerprint,
          contextSize: context.contextSize,
          gpuInfo: entry.gpuInfo,
          hasChatTemplate: entry.hasChatTemplate,
          release: () => {
            if (released) return;
            released = true;
            context.pinned = Math.max(0, context.pinned - 1);
            entry.lastUsed = this.now();
          }
        };
      }
    }
    return null;
  }
  unloadSlot(slot) {
    for (const entry of [...this.models.values()]) {
      if (![...entry.contexts.values()].some((context) => context.slot === slot)) continue;
      if ([...entry.contexts.values()].some((context) => context.pinned !== 0)) return false;
      this.unloadEntry(entry);
      return true;
    }
    return false;
  }
  slotInfo(slot) {
    for (const entry of this.models.values()) {
      for (const context of entry.contexts.values()) {
        if (context.slot === slot) {
          return {
            path: entry.path,
            fingerprint: entry.fingerprint,
            contextSize: context.contextSize,
            gpuInfo: entry.gpuInfo,
            hasChatTemplate: entry.hasChatTemplate
          };
        }
      }
    }
    return null;
  }
  unload(path) {
    let count = 0;
    for (const entry of [...this.models.values()]) {
      if (path !== void 0 && entry.path !== path) continue;
      if ([...entry.contexts.values()].some((c) => c.pinned !== 0)) continue;
      this.unloadEntry(entry);
      count++;
    }
    return count;
  }
  unloadEntry(entry) {
    const key = `${entry.path}
${entry.fingerprint}`;
    for (const context of entry.contexts.values()) {
      if (context.slot !== entry.baseSlot) this.addon.free(context.slot);
    }
    this.addon.free(entry.baseSlot);
    this.models.delete(key);
  }
  stats() {
    const entries = [...this.models.values()].map((entry) => ({
      path: entry.path,
      fingerprint: entry.fingerprint,
      contexts: entry.contexts.size,
      pinned: [...entry.contexts.values()].some((c) => c.pinned !== 0)
    }));
    return { models: entries.length, contexts: entries.reduce((n, e) => n + e.contexts, 0), entries };
  }
};

// src/fabric-restart.ts
var HEALTHY_UPTIME_MS = 12e4;
var MAX_QUICK_EXITS = 6;
var BASE_DELAY_MS = 1e3;
var MAX_DELAY_MS = 3e4;
var FabricRestartPolicy = class {
  quickExits = 0;
  get gaveUp() {
    return this.quickExits >= MAX_QUICK_EXITS;
  }
  /** Delay before the next launch, or null when the service should stay down. */
  onExit(uptimeMs) {
    this.quickExits = uptimeMs >= HEALTHY_UPTIME_MS ? 0 : this.quickExits + 1;
    if (this.gaveUp) return null;
    return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, this.quickExits - 1));
  }
};

// src/modelpick.ts
import { existsSync as existsSync3, readdirSync, readFileSync as readFileSync2, statSync as statSync2 } from "node:fs";
import { join as join3 } from "node:path";
var ADMIN_SEED = "/opt/causerie/models";
function settingsModel(appDataDir2) {
  for (const file of [join3(appDataDir2, "settings.json"), join3(appDataDir2, "data", "settings.json")]) {
    try {
      const settings = JSON.parse(readFileSync2(file, "utf8"));
      if (typeof settings.activeModelPath === "string" && settings.activeModelPath.endsWith(".gguf") && existsSync3(settings.activeModelPath)) {
        return settings.activeModelPath;
      }
    } catch {
    }
  }
  return null;
}
function chooseModelPath(appDataDir2, env = process.env) {
  const override = env.CAUSERIE_TEST_MODEL;
  if (typeof override === "string" && existsSync3(override)) return override;
  const configured = settingsModel(appDataDir2);
  if (configured !== null) return configured;
  const primary = env.MODELS_DIR || join3(appDataDir2, "models");
  const seed = env.CAUSERIE_ADMIN_MODELS_DIR || ADMIN_SEED;
  const roots = [.../* @__PURE__ */ new Set([primary, seed, join3(appDataDir2, "data", "models")])];
  const byName = /* @__PURE__ */ new Map();
  for (const root of roots) {
    if (!existsSync3(root)) continue;
    for (const name of readdirSync(root)) {
      if (!name.endsWith(".gguf") || byName.has(name)) continue;
      const path = join3(root, name);
      try {
        byName.set(name, { path, size: statSync2(path).size });
      } catch {
      }
    }
  }
  const files = [...byName.values()];
  files.sort((a, b) => b.size - a.size);
  return files[0]?.path ?? null;
}

// src/kv.ts
import {
  existsSync as existsSync4,
  mkdirSync,
  readFileSync as readFileSync3,
  readdirSync as readdirSync2,
  renameSync,
  rmSync as rmSync2,
  statSync as statSync3,
  writeFileSync as writeFileSync3
} from "node:fs";
import { join as join4 } from "node:path";
var DEFAULT_SNAPSHOT_MAX_BYTES = 2147483648;
var DEFAULT_SNAPSHOT_POLICY = { enabled: true, maxBytes: DEFAULT_SNAPSHOT_MAX_BYTES };
var entryKey = (convId, roleKey) => `${convId}/${roleKey}`;
var fileName = (key) => key.replace(/[^\w.-]+/g, "_") + ".kv";
var SnapshotStore = class {
  entries = /* @__PURE__ */ new Map();
  manifestPath;
  dir;
  policy;
  constructor(dir, policy = DEFAULT_SNAPSHOT_POLICY) {
    this.dir = dir;
    this.policy = policy;
    mkdirSync(dir, { recursive: true });
    this.manifestPath = join4(dir, "index.json");
    try {
      const manifest = JSON.parse(readFileSync3(this.manifestPath, "utf8"));
      for (const entry of manifest.entries ?? []) this.entries.set(entry.key, entry);
    } catch {
    }
    this.sweep();
  }
  sweep() {
    const live = /* @__PURE__ */ new Set();
    for (const [key, entry] of this.entries) {
      if (existsSync4(join4(this.dir, entry.file))) live.add(entry.file);
      else this.entries.delete(key);
    }
    for (const file of readdirSync2(this.dir)) {
      if (file === "index.json") continue;
      if (file.endsWith(".tmp") || !live.has(file)) rmSync2(join4(this.dir, file), { force: true });
    }
  }
  flush() {
    const tmp = this.manifestPath + ".tmp";
    writeFileSync3(tmp, JSON.stringify({ entries: [...this.entries.values()] }));
    renameSync(tmp, this.manifestPath);
  }
  blobPath(key) {
    return join4(this.dir, fileName(key));
  }
  tmpPath(key) {
    return join4(this.dir, fileName(key) + ".tmp");
  }
  save(entry) {
    if (!this.policy.enabled) return;
    const file = fileName(entry.key);
    const sizeBytes = statSync3(join4(this.dir, file)).size;
    const prior = this.entries.get(entry.key);
    this.entries.set(entry.key, { ...entry, file, sizeBytes, updatedAt: (/* @__PURE__ */ new Date()).toISOString() });
    if (prior !== void 0 && prior.file !== file) rmSync2(join4(this.dir, prior.file), { force: true });
    this.enforce();
    this.flush();
  }
  lookup(key, fingerprint, ctxSize, engineVersion) {
    if (!this.policy.enabled) return null;
    const entry = this.entries.get(key);
    if (entry === void 0 || entry.fingerprint !== fingerprint || entry.ctxSize !== ctxSize || entry.engineVersion !== engineVersion) {
      return null;
    }
    const path = join4(this.dir, entry.file);
    if (!existsSync4(path)) {
      this.entries.delete(key);
      this.flush();
      return null;
    }
    return path;
  }
  touch(key) {
    const entry = this.entries.get(key);
    if (entry === void 0) return;
    entry.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    this.flush();
  }
  drop(key) {
    const entry = this.entries.get(key);
    if (entry === void 0) return false;
    this.entries.delete(key);
    rmSync2(join4(this.dir, entry.file), { force: true });
    this.flush();
    return true;
  }
  clear() {
    const count = this.entries.size;
    for (const entry of this.entries.values()) rmSync2(join4(this.dir, entry.file), { force: true });
    this.entries.clear();
    this.flush();
    return count;
  }
  stats() {
    let bytes = 0;
    for (const entry of this.entries.values()) bytes += entry.sizeBytes;
    return { entries: this.entries.size, bytes };
  }
  enforce() {
    if (this.policy.maxBytes <= 0) return;
    let total = 0;
    for (const entry of this.entries.values()) total += entry.sizeBytes;
    if (total <= this.policy.maxBytes) return;
    const byAge = [...this.entries.values()].toSorted((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    for (const entry of byAge) {
      if (total <= this.policy.maxBytes) break;
      total -= entry.sizeBytes;
      this.entries.delete(entry.key);
      rmSync2(join4(this.dir, entry.file), { force: true });
    }
  }
};
var KvSnapshots = class {
  store;
  addon;
  engineVersion;
  constructor(store, addon2, engineVersion) {
    this.store = store;
    this.addon = addon2;
    this.engineVersion = engineVersion;
  }
  async save(slot, identity) {
    if (!this.store.policy.enabled) return false;
    const key = entryKey(identity.convId, identity.roleKey);
    const tmp = this.store.tmpPath(key);
    try {
      await this.addon.stateSave(slot, tmp);
      renameSync(tmp, this.store.blobPath(key));
      this.store.save({ key, ...identity, engineVersion: this.engineVersion });
      return true;
    } catch {
      rmSync2(tmp, { force: true });
      return false;
    }
  }
  async restore(slot, identity) {
    const key = entryKey(identity.convId, identity.roleKey);
    const path = this.store.lookup(key, identity.fingerprint, identity.ctxSize, this.engineVersion);
    if (path === null) return false;
    try {
      await this.addon.stateLoad(slot, path);
      this.store.touch(key);
      return true;
    } catch {
      return false;
    }
  }
  drop(convId, roleKey) {
    return this.store.drop(entryKey(convId, roleKey));
  }
};

// src/prompt.ts
function render(turns, chatml) {
  const open = "<|im_start|>";
  const close = "<|im_end|>";
  const labels = { system: "System: ", user: "User: ", assistant: "Assistant: " };
  return chatml ? turns.map((turn) => open + turn.role + "\n" + turn.content + close + "\n").join("") + open + "assistant\n" : turns.map((turn) => labels[turn.role] + turn.content + "\n").join("") + "Assistant: ";
}
async function renderWithChatTemplate(turns, renderer) {
  const raw = await renderer(
    JSON.stringify({
      messages: turns.map((turn) => ({ role: turn.role, content: turn.content })),
      addGenerationPrompt: true,
      useJinja: true
    })
  );
  const parsed = JSON.parse(raw);
  if (typeof parsed.prompt !== "string") throw new Error("chat template renderer returned no prompt");
  return parsed.prompt;
}

// src/params.ts
var DEFAULT_GENERATION = {
  temperature: 0.7,
  topP: 0.9,
  topK: 40,
  repeatPenalty: 1.1,
  seed: 0,
  maxTokens: 512,
  nThreads: 0,
  nGpuLayers: 0
};
function mergeParams(base, override) {
  return { ...base, ...override };
}
function validateParams(p) {
  const rules = [
    ["temperature", 0, 2],
    ["topP", 0, 1],
    ["topK", 0, Number.MAX_SAFE_INTEGER],
    ["repeatPenalty", 0, Number.MAX_SAFE_INTEGER],
    ["seed", 0, 4294967295],
    ["maxTokens", 0, Number.MAX_SAFE_INTEGER],
    ["nThreads", 0, Number.MAX_SAFE_INTEGER],
    ["nGpuLayers", 0, Number.MAX_SAFE_INTEGER]
  ];
  for (const [key, min, max] of rules) {
    const value = p[key];
    if (value === void 0) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) return `${key} out of range (${min}..${max})`;
  }
  return null;
}

// src/main.ts
var require2 = createRequire(import.meta.url);
var nativeDir = process.env.CZ_NATIVE_DIR;
var runtimeDir = process.env.CAUSERIE_RUNTIME_DIR;
var appDataDir = process.env.APP_DATA_DIR;
if (nativeDir === void 0 || runtimeDir === void 0 || appDataDir === void 0) {
  console.error("CZ_NATIVE_DIR, CAUSERIE_RUNTIME_DIR and APP_DATA_DIR are required");
  process.exit(2);
}
mkdirSync2(runtimeDir, { recursive: true });
mkdirSync2(appDataDir, { recursive: true });
var addon = require2(join5(nativeDir, "llama_addon.node"));
addon.init(nativeDir, join5(nativeDir, "gpu"));
startProbe(nativeDir);
var fabricChild = null;
var fabricRestart = null;
var fabricMonitor = null;
var fabricStarting = false;
var fabricAdoptedPid = null;
var fabricRestartPolicy = new FabricRestartPolicy();
function publishedFabric() {
  try {
    const row = JSON.parse(readFileSync4(join5(runtimeDir ?? "", "fabric.json"), "utf8"));
    if (typeof row.pid !== "number" || row.pid <= 0) return null;
    if (typeof row.url !== "string" || !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(row.url)) return null;
    if (typeof row.token !== "string" || row.token === "") return null;
    return { pid: row.pid, url: row.url.replace(/\/$/, ""), token: row.token };
  } catch {
    return null;
  }
}
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function isFabricProcess(pid) {
  try {
    return readFileSync4(`/proc/${pid}/cmdline`, "utf8").includes("fabric_service");
  } catch {
    return false;
  }
}
function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer3();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}
async function publishedFabricResponsive(published) {
  if (!pidAlive(published.pid)) return false;
  try {
    const res = await fetch(`${published.url}/v1/health`, {
      headers: { authorization: `Bearer ${published.token}` },
      signal: AbortSignal.timeout(1500)
    });
    return res.ok;
  } catch {
    return false;
  }
}
function watchFabricService() {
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
  }, 2e3);
  fabricMonitor.unref();
}
async function startFabricService() {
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
    const engineRoot = [resolve(here, "..", ".."), resolve(here, "..")].find((candidate) => existsSync5(join5(candidate, "fabric_service", "app.py")));
    if (engineRoot === void 0) {
      console.error("fabric service is not installed next to llm-host");
      return;
    }
    const python = join5(engineRoot, ".venv", "bin", "python");
    const app = join5(engineRoot, "fabric_service", "app.py");
    if (!existsSync5(python) || !existsSync5(app)) {
      console.error("fabric service is not installed next to llm-host");
      return;
    }
    const port = await freePort();
    const token = randomBytes2(16).toString("hex");
    const granted = process.env.FABRIC_GRANTED_ROOTS ?? appDataDir;
    const child = spawn2(python, [app], {
      env: {
        ...process.env,
        FABRIC_DATA_DIR: appDataDir,
        FABRIC_TOKEN: token,
        FABRIC_PORT: String(port),
        FABRIC_GRANTED_ROOTS: granted,
        FABRIC_DOMAIN_ROOTS: process.env.FABRIC_DOMAIN_ROOTS ?? ""
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    fabricChild = child;
    const startedAt = performance.now();
    fabricAdoptedPid = null;
    child.stdout?.on("data", (data) => {
      for (const line of data.toString().split("\n")) if (line.trim()) console.error(`[fabric] ${line}`);
    });
    child.stderr?.on("data", (data) => {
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
var sockPath = process.env.CAUSERIE_LLM_HOST_SOCK;
var transport = null;
var requestShutdown = () => process.exit(0);
process.once("exit", () => {
  if (fabricRestart !== null) clearTimeout(fabricRestart);
  fabricChild?.kill("SIGTERM");
  if (fabricAdoptedPid !== null && isFabricProcess(fabricAdoptedPid)) process.kill(fabricAdoptedPid, "SIGTERM");
  transport?.cleanupFiles();
});
var slots = new ModelSlots(addon);
var kv = new KvSnapshots(new SnapshotStore(join5(appDataDir, "kv")), addon, "llm-host/1");
var testHooks = process.env.CAUSERIE_LLM_HOST_TEST_HOOKS === "1";
var busy = false;
var state = "starting";
var firstDevice = "CPU";
var devices = [];
function sendIpc(message) {
  if (transport !== null) {
    transport.send(message);
    return;
  }
  const p = process;
  if (typeof p.send === "function") p.send(message);
}
var ipc;
var activeByRequest = /* @__PURE__ */ new Map();
var GENERATION_RESULT_RETENTION_MS = 10 * 60 * 1e3;
function retireGeneration(requestId) {
  setTimeout(() => activeByRequest.delete(requestId), GENERATION_RESULT_RETENTION_MS).unref();
}
function newGenerationRecord() {
  return { cancelRequested: false, text: "", state: "active" };
}
var queues = /* @__PURE__ */ new Map();
var keySlots = /* @__PURE__ */ new Map();
var nextInternalRequest = 1;
function enqueue(slot, work) {
  const prior = queues.get(slot) ?? Promise.resolve();
  const result = prior.then(work);
  queues.set(slot, result.then(() => void 0, () => void 0));
  return result;
}
function classifyGenerationError(code, message) {
  if (code === "CANCELLED") return "CANCELLED";
  const text = `${code ?? ""} ${message ?? ""}`.toLowerCase();
  if (text.includes("context") || text.includes("kv") && text.includes("full")) return text.includes("kv") ? "KV_FULL" : "CONTEXT_TOO_LARGE";
  return code === "KV_FULL" || code === "BUSY" || code === "INTERNAL" ? code : "INTERNAL";
}
async function probeDevices() {
  const probe = await awaitProbe();
  devices = probe.devices;
  const first = probe.devices[0];
  firstDevice = first === void 0 ? "CPU" : `${first.backend}:${first.name}`;
  return probe.devices;
}
async function modelMeta(path) {
  try {
    return JSON.parse(await addon.meta(path));
  } catch (error) {
    throw typedError("MODEL_NOT_FOUND", error instanceof Error ? error.message : String(error));
  }
}
async function loadModel(params) {
  const path = typeof params.path === "string" ? params.path : "";
  if (path.length === 0 || !existsSync5(path)) throw typedError("MODEL_NOT_FOUND", `model not found: ${path}`);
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
  const gpuInfo = lease.gpuInfo.length > 0 ? JSON.parse(lease.gpuInfo) : {};
  lease.release();
  ipc.event("model.progress", { slot, fraction: 1 });
  return {
    slot,
    device: gpuInfo.device ?? null,
    gpuLayers: gpuInfo.gpuLayers ?? 0,
    layersTotal: gpuInfo.layersTotal ?? meta.nLayer ?? 0,
    contextSize: lease.contextSize,
    hasChatTemplate: lease.hasChatTemplate
  };
}
async function renderPrompt(slot, messages, constraint) {
  const info = slots.slotInfo(slot);
  if (info === null) throw typedError("MODEL_NOT_FOUND", "unknown model slot");
  let grammar;
  let schema;
  if (typeof constraint === "object" && constraint !== null) {
    const c = constraint;
    schema = c.schema ?? c.jsonSchema ?? c.json_schema?.schema;
    if (schema === void 0 && c.type === "json_object") schema = { type: "object" };
  }
  if (schema !== void 0) grammar = addon.grammarFromJsonSchema(JSON.stringify(schema));
  if (info.hasChatTemplate) {
    try {
      const prompt = await renderWithChatTemplate(messages, (request) => Promise.resolve(addon.applyChatTemplate(slot, request)));
      return { prompt, ...grammar !== void 0 ? { grammar } : {} };
    } catch {
    }
  }
  return { prompt: render(messages, false), ...grammar !== void 0 ? { grammar } : {} };
}
function startNativeGeneration(run) {
  return enqueue(run.slot, async () => {
    const pin = slots.pinSlot(run.slot);
    if (pin === null) throw typedError("MODEL_NOT_FOUND", "unknown model slot");
    busy = true;
    let content = "";
    try {
      if (run.key !== void 0) {
        const restored = await kv.restore(run.slot, {
          convId: run.key.conversationId,
          roleKey: run.key.roleKey,
          modelPath: pin.path,
          fingerprint: pin.fingerprint,
          ctxSize: pin.contextSize
        });
        if (restored) run.reuse = true;
      }
      const active = activeByRequest.get(run.requestKey);
      const donePromise = new Promise((resolve2, reject) => {
        const nativeId = addon.generateStart(
          run.slot,
          run.prompt,
          { ...run.options, reuse: run.reuse },
          (event) => {
            if (event.type === "token") {
              const text = event.text ?? "";
              content += text;
              if (active !== void 0) active.text += text;
              run.onToken?.(text, event.n ?? 0);
              return;
            }
            if (event.type === "done" && event.stats !== void 0) {
              if (active !== void 0) {
                active.state = "complete";
                active.stats = event.stats;
                retireGeneration(run.requestKey);
              }
              run.onDone?.(event.stats);
              resolve2(content);
              return;
            }
            const code = classifyGenerationError(event.code, event.message);
            if (active !== void 0) {
              active.state = "error";
              active.error = { code, message: event.message ?? "generation failed", partialText: event.partialText ?? content };
              active.text = event.partialText ?? content;
              retireGeneration(run.requestKey);
            }
            run.onError?.(code, event.message ?? "generation failed", event.partialText ?? content);
            reject(Object.assign(new Error(event.message ?? "generation failed"), { code }));
          }
        );
        if (active !== void 0) {
          active.nativeId = nativeId;
          if (active.cancelRequested) addon.generateCancel(nativeId);
        }
      });
      const result = await donePromise;
      if (run.key !== void 0) {
        keySlots.set(entryKey(run.key.conversationId, run.key.roleKey), run.slot);
        await kv.save(run.slot, {
          convId: run.key.conversationId,
          roleKey: run.key.roleKey,
          modelPath: pin.path,
          fingerprint: pin.fingerprint,
          ctxSize: pin.contextSize
        });
      }
      return result;
    } finally {
      busy = false;
      pin.release();
    }
  });
}
async function prepareGeneration(params) {
  if (testHooks && typeof params._testFault === "string") throw typedError(params._testFault, "deterministic test fault");
  const slot = typeof params.slot === "number" ? params.slot : -1;
  if (slots.slotInfo(slot) === null) throw typedError("MODEL_NOT_FOUND", "unknown model slot");
  const rawPrompt = typeof params.prompt === "string" ? params.prompt : null;
  if (rawPrompt === null && !Array.isArray(params.messages)) throw typedError("INTERNAL", "messages must be an array");
  const messages = Array.isArray(params.messages) ? params.messages : [];
  const merged = mergeParams(DEFAULT_GENERATION, params.params ?? {});
  const invalid = validateParams(merged);
  if (invalid !== null) throw typedError("INTERNAL", invalid);
  const rendered = rawPrompt !== null ? { prompt: rawPrompt } : await renderPrompt(slot, messages, params.constraint);
  const keyValue = typeof params.key === "object" && params.key !== null ? params.key : void 0;
  const key = typeof keyValue?.conversationId === "string" && typeof keyValue.roleKey === "string" ? { conversationId: keyValue.conversationId, roleKey: keyValue.roleKey } : void 0;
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
      ...rendered.grammar !== void 0 ? { grammar: rendered.grammar } : {},
      ...rendered.grammarPrefill !== void 0 ? { grammarPrefill: rendered.grammarPrefill } : {}
    },
    ...key !== void 0 ? { key } : {}
  };
}
async function handleMethod(method, params) {
  switch (method) {
    case "engine.info":
      return { version: sockPath !== void 0 ? "llm-host/2" : "llm-host/1", pid: process.pid, device: firstDevice, devices, backends: ["CPU", devices.length > 0 ? "Vulkan" : null].filter((x) => x !== null), slots: slots.stats().entries };
    case "engine.shutdown":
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
          ...prepared.key !== void 0 ? { key: prepared.key } : {},
          onToken: (text, n) => ipc.event("token.batch", { requestId, text, n }),
          onDone: (stats) => {
            const record = activeByRequest.get(requestId);
            if (record !== void 0) {
              record.state = "complete";
              record.stats = stats;
              retireGeneration(requestId);
            }
            ipc.event("generate.done", { requestId, stats });
          },
          onError: (code, message, partialText) => {
            const record = activeByRequest.get(requestId);
            if (record !== void 0) {
              record.state = "error";
              record.error = { code, message, partialText };
              record.text = partialText;
              retireGeneration(requestId);
            }
            ipc.event("generate.error", { requestId, code, message, partialText });
          }
        }).catch(() => void 0);
        return { accepted: true };
      } catch (error) {
        if (testHooks && typeof params._testFault === "string") throw error;
        throw error;
      }
    }
    case "generate.status": {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const record = activeByRequest.get(requestId);
      if (record === void 0) throw typedError("GENERATION_NOT_FOUND", `unknown generation ${requestId}`);
      return {
        requestId,
        state: record.state,
        text: record.text,
        ...record.stats !== void 0 ? { stats: record.stats } : {},
        ...record.error !== void 0 ? { error: record.error } : {}
      };
    }
    case "generate.cancel": {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const active = activeByRequest.get(requestId);
      if (active !== void 0) {
        active.cancelRequested = true;
        if (active.nativeId !== void 0) addon.generateCancel(active.nativeId);
      }
      return { status: "cancelled" };
    }
    case "state.save": {
      const key = params.key;
      if (typeof key?.conversationId !== "string" || typeof key.roleKey !== "string") throw typedError("INTERNAL", "state key required");
      const slot = keySlots.get(entryKey(key.conversationId, key.roleKey));
      const info = slot === void 0 ? null : slots.slotInfo(slot);
      if (slot === void 0 || info === null) throw typedError("MODEL_NOT_FOUND", "no state for key");
      await kv.save(slot, { convId: key.conversationId, roleKey: key.roleKey, modelPath: info.path, fingerprint: info.fingerprint, ctxSize: info.contextSize });
      return null;
    }
    case "state.drop": {
      const key = params.key;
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
}, 1e3).unref();
function findModelPath() {
  return chooseModelPath(appDataDir ?? "");
}
var DEFAULT_ALIAS_MAX_TOKENS = 4096;
var configuredAliasMaxTokens = Number(process.env.CAUSERIE_ALIAS_MAX_TOKENS ?? "");
var aliasMaxTokens = Number.isInteger(configuredAliasMaxTokens) && configuredAliasMaxTokens > 0 ? configuredAliasMaxTokens : DEFAULT_ALIAS_MAX_TOKENS;
var cachedAliasSlot = null;
async function generateForAlias(request) {
  if (cachedAliasSlot === null || slots.slotInfo(cachedAliasSlot) === null) {
    const path = findModelPath();
    if (path === null) throw new Error("no local model is available for aliases");
    const loaded = await loadModel({ path, gpuLayers: "auto", contextSize: 16384 });
    cachedAliasSlot = loaded.slot;
  }
  const slot = cachedAliasSlot;
  const prepared = await prepareGeneration(
    {
      slot,
      messages: request.messages,
      params: { temperature: request.temperature ?? 0, maxTokens: request.maxTokens ?? aliasMaxTokens },
      constraint: request.responseFormat
    }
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
    ...request.onToken !== void 0 ? { onToken: (text) => request.onToken?.(text) } : {},
    onDone: (s) => {
      stats = s;
    }
  });
  activeByRequest.delete(key);
  return { content, stats, model: request.alias };
}
async function main() {
  if (sockPath !== void 0) {
    const graceSeconds = Number(process.env.CAUSERIE_LLM_HOST_DISCONNECT_GRACE_S ?? "30");
    transport = new SocketTransport({
      path: sockPath,
      graceMs: (Number.isFinite(graceSeconds) && graceSeconds > 0 ? graceSeconds : 30) * 1e3,
      onMessage: (message, conn) => void ipc.handle(message, (reply) => transport?.sendTo(conn, reply)),
      onIdleTimeout: () => requestShutdown()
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
      generateForAlias
    },
    runtimeDir ?? ""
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
