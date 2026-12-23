// Model slot registry (spec 004 T020): at most two models and two contexts per model.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  contextRetrySize,
  fitGpuLayers,
  gpuRetryPlan,
  isGpuFaulted,
  latchGpuFault,
  shouldRetryAsMemoryError,
  type GpuDeviceInfo,
} from "./device.ts";

export const MAX_MODEL_SLOTS = 2;
export const MAX_CONTEXTS_PER_MODEL = 2;
export type ContextRole = "chat" | "packs";

export interface LoadResult {
  slot: number;
  contextSize: number;
  gpuInfo?: string;
  hasChatTemplate?: boolean;
}

export interface SlotAddon {
  load(path: string, gpuLayers: number, contextSize: number, options?: { repack?: boolean }): Promise<LoadResult>;
  createContext(slot: number, contextSize: number): Promise<{ slot: number; contextSize: number }>;
  free(slot: number): boolean;
  meta?(path: string): Promise<string>;
}

export interface AcquireOptions {
  path: string;
  role: ContextRole;
  contextSize: number;
  gpuLayers?: number | "auto";
  device?: GpuDeviceInfo | null;
  repack?: boolean;
}

export interface ContextLease {
  slot: number;
  baseSlot: number;
  path: string;
  role: ContextRole;
  fingerprint: string;
  contextSize: number;
  gpuInfo: string;
  hasChatTemplate: boolean;
  release(): void;
}

interface LoadedContext {
  slot: number;
  role: ContextRole;
  contextSize: number;
  pinned: number;
}

interface ModelEntry {
  path: string;
  fingerprint: string;
  baseSlot: number;
  contexts: Map<ContextRole, LoadedContext>;
  gpuInfo: string;
  hasChatTemplate: boolean;
  lastUsed: number;
}

export class SlotBusyError extends Error {
  readonly code = "BUSY";
  constructor(message = "all model slots are pinned") {
    super(message);
  }
}

export class SlotLimitError extends Error {
  readonly code = "BUSY";
  constructor(message: string) {
    super(message);
  }
}

// size + mtime + hash(head64K|tail64K), per data-model.md. 128 KiB is cheap at open time.
export function modelFingerprint(path: string): string {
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

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ModelSlots {
  private readonly models = new Map<string, ModelEntry>();
  private readonly loading = new Map<string, Promise<ModelEntry>>();
  private readonly addon: SlotAddon;
  private now: () => number;

  constructor(addon: SlotAddon, options: { now?: () => number } = {}) {
    this.addon = addon;
    this.now = options.now ?? Date.now;
  }

  async acquire(options: AcquireOptions): Promise<ContextLease> {
    const fingerprint = modelFingerprint(options.path);
    const key = `${options.path}\n${fingerprint}`;
    let entry = this.models.get(key);
    if (entry === undefined) {
      let pending = this.loading.get(key);
      if (pending === undefined) {
        pending = this.loadEntry(key, options, fingerprint).finally(() => this.loading.delete(key));
        this.loading.set(key, pending);
      }
      entry = await pending;
    }

    let context = entry.contexts.get(options.role);
    if (context === undefined) {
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
      },
    };
  }

  private async loadEntry(key: string, options: AcquireOptions, fingerprint: string): Promise<ModelEntry> {
    this.evictForLoad();
    const loaded = await this.loadWithRetries(options);
    const entry: ModelEntry = {
      path: options.path,
      fingerprint,
      baseSlot: loaded.slot,
      contexts: new Map([
        [
          options.role,
          { slot: loaded.slot, role: options.role, contextSize: loaded.contextSize, pinned: 0 },
        ],
      ]),
      gpuInfo: loaded.gpuInfo ?? "",
      hasChatTemplate: loaded.hasChatTemplate === true,
      lastUsed: this.now(),
    };
    this.models.set(key, entry);
    return entry;
  }

  private evictForLoad(): void {
    if (this.models.size < MAX_MODEL_SLOTS) return;
    const candidates = [...this.models.values()].filter((entry) => [...entry.contexts.values()].every((c) => c.pinned === 0));
    if (candidates.length === 0) throw new SlotBusyError();
    candidates.sort((a, b) => a.lastUsed - b.lastUsed);
    const victim = candidates[0];
    if (victim !== undefined) this.unloadEntry(victim);
  }

  private async loadWithRetries(options: AcquireOptions): Promise<LoadResult> {
    let initial = 0;
    let totalLayers = 0;
    if (options.gpuLayers === "auto" && options.device != null && !isGpuFaulted(options.device) && this.addon.meta !== undefined) {
      try {
        const meta = JSON.parse(await this.addon.meta(options.path)) as { fileBytes?: number; nLayer?: number };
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
    let lastError: unknown;
    for (const layers of attempts) {
      for (;;) {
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


  pinSlot(slot: number): { path: string; fingerprint: string; contextSize: number; gpuInfo: string; hasChatTemplate: boolean; release(): void } | null {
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
          },
        };
      }
    }
    return null;
  }

  unloadSlot(slot: number): boolean {
    for (const entry of [...this.models.values()]) {
      if (![...entry.contexts.values()].some((context) => context.slot === slot)) continue;
      if ([...entry.contexts.values()].some((context) => context.pinned !== 0)) return false;
      this.unloadEntry(entry);
      return true;
    }
    return false;
  }

  slotInfo(slot: number): { path: string; fingerprint: string; contextSize: number; gpuInfo: string; hasChatTemplate: boolean } | null {
    for (const entry of this.models.values()) {
      for (const context of entry.contexts.values()) {
        if (context.slot === slot) {
          return {
            path: entry.path,
            fingerprint: entry.fingerprint,
            contextSize: context.contextSize,
            gpuInfo: entry.gpuInfo,
            hasChatTemplate: entry.hasChatTemplate,
          };
        }
      }
    }
    return null;
  }

  unload(path?: string): number {
    let count = 0;
    for (const entry of [...this.models.values()]) {
      if (path !== undefined && entry.path !== path) continue;
      if ([...entry.contexts.values()].some((c) => c.pinned !== 0)) continue;
      this.unloadEntry(entry);
      count++;
    }
    return count;
  }

  private unloadEntry(entry: ModelEntry): void {
    const key = `${entry.path}\n${entry.fingerprint}`;
    for (const context of entry.contexts.values()) {
      if (context.slot !== entry.baseSlot) this.addon.free(context.slot);
    }
    this.addon.free(entry.baseSlot);
    this.models.delete(key);
  }

  stats(): { models: number; contexts: number; entries: Array<{ path: string; fingerprint: string; contexts: number; pinned: boolean }> } {
    const entries = [...this.models.values()].map((entry) => ({
      path: entry.path,
      fingerprint: entry.fingerprint,
      contexts: entry.contexts.size,
      pinned: [...entry.contexts.values()].some((c) => c.pinned !== 0),
    }));
    return { models: entries.length, contexts: entries.reduce((n, e) => n + e.contexts, 0), entries };
  }
}
