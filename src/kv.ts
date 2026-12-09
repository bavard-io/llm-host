// KV snapshot store ported from classic src/bun/kv/store.ts, with the engine-version match required by spec 004.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const DEFAULT_SNAPSHOT_MAX_BYTES = 2_147_483_648;

export interface SnapshotPolicy {
  enabled: boolean;
  maxBytes: number;
}

export const DEFAULT_SNAPSHOT_POLICY: SnapshotPolicy = { enabled: true, maxBytes: DEFAULT_SNAPSHOT_MAX_BYTES };

export interface SnapshotEntry {
  key: string;
  convId: string;
  roleKey: string;
  modelPath: string;
  fingerprint: string;
  ctxSize: number;
  engineVersion: string;
  file: string;
  sizeBytes: number;
  updatedAt: string;
}

export const entryKey = (convId: string, roleKey: string): string => `${convId}/${roleKey}`;
const fileName = (key: string): string => key.replace(/[^\w.-]+/g, "_") + ".kv";

interface Manifest {
  entries: SnapshotEntry[];
}

export class SnapshotStore {
  private readonly entries = new Map<string, SnapshotEntry>();
  private readonly manifestPath: string;

  readonly dir: string;
  public policy: SnapshotPolicy;

  constructor(dir: string, policy: SnapshotPolicy = DEFAULT_SNAPSHOT_POLICY) {
    this.dir = dir;
    this.policy = policy;
    mkdirSync(dir, { recursive: true });
    this.manifestPath = join(dir, "index.json");
    try {
      const manifest = JSON.parse(readFileSync(this.manifestPath, "utf8")) as Manifest;
      for (const entry of manifest.entries ?? []) this.entries.set(entry.key, entry);
    } catch {
      // Missing or corrupt manifest means an empty store.
    }
    this.sweep();
  }

  private sweep(): void {
    const live = new Set<string>();
    for (const [key, entry] of this.entries) {
      if (existsSync(join(this.dir, entry.file))) live.add(entry.file);
      else this.entries.delete(key);
    }
    for (const file of readdirSync(this.dir)) {
      if (file === "index.json") continue;
      if (file.endsWith(".tmp") || !live.has(file)) rmSync(join(this.dir, file), { force: true });
    }
  }

  private flush(): void {
    const tmp = this.manifestPath + ".tmp";
    writeFileSync(tmp, JSON.stringify({ entries: [...this.entries.values()] }));
    renameSync(tmp, this.manifestPath);
  }

  blobPath(key: string): string {
    return join(this.dir, fileName(key));
  }

  tmpPath(key: string): string {
    return join(this.dir, fileName(key) + ".tmp");
  }

  save(entry: Omit<SnapshotEntry, "file" | "sizeBytes" | "updatedAt">): void {
    if (!this.policy.enabled) return;
    const file = fileName(entry.key);
    const sizeBytes = statSync(join(this.dir, file)).size;
    const prior = this.entries.get(entry.key);
    this.entries.set(entry.key, { ...entry, file, sizeBytes, updatedAt: new Date().toISOString() });
    if (prior !== undefined && prior.file !== file) rmSync(join(this.dir, prior.file), { force: true });
    this.enforce();
    this.flush();
  }

  lookup(key: string, fingerprint: string, ctxSize: number, engineVersion: string): string | null {
    if (!this.policy.enabled) return null;
    const entry = this.entries.get(key);
    if (
      entry === undefined ||
      entry.fingerprint !== fingerprint ||
      entry.ctxSize !== ctxSize ||
      entry.engineVersion !== engineVersion
    ) {
      return null;
    }
    const path = join(this.dir, entry.file);
    if (!existsSync(path)) {
      this.entries.delete(key);
      this.flush();
      return null;
    }
    return path;
  }

  touch(key: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    entry.updatedAt = new Date().toISOString();
    this.flush();
  }

  drop(key: string): boolean {
    const entry = this.entries.get(key);
    if (entry === undefined) return false;
    this.entries.delete(key);
    rmSync(join(this.dir, entry.file), { force: true });
    this.flush();
    return true;
  }

  clear(): number {
    const count = this.entries.size;
    for (const entry of this.entries.values()) rmSync(join(this.dir, entry.file), { force: true });
    this.entries.clear();
    this.flush();
    return count;
  }

  stats(): { entries: number; bytes: number } {
    let bytes = 0;
    for (const entry of this.entries.values()) bytes += entry.sizeBytes;
    return { entries: this.entries.size, bytes };
  }

  private enforce(): void {
    if (this.policy.maxBytes <= 0) return;
    let total = 0;
    for (const entry of this.entries.values()) total += entry.sizeBytes;
    if (total <= this.policy.maxBytes) return;
    const byAge = [...this.entries.values()].toSorted((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    for (const entry of byAge) {
      if (total <= this.policy.maxBytes) break;
      total -= entry.sizeBytes;
      this.entries.delete(entry.key);
      rmSync(join(this.dir, entry.file), { force: true });
    }
  }
}

export interface SnapshotAddon {
  stateSave(slot: number, path: string): Promise<boolean>;
  stateLoad(slot: number, path: string): Promise<boolean>;
}

export interface SnapshotIdentity {
  convId: string;
  roleKey: string;
  modelPath: string;
  fingerprint: string;
  ctxSize: number;
}

export class KvSnapshots {
  private readonly store: SnapshotStore;
  private readonly addon: SnapshotAddon;
  private readonly engineVersion: string;

  constructor(store: SnapshotStore, addon: SnapshotAddon, engineVersion: string) {
    this.store = store;
    this.addon = addon;
    this.engineVersion = engineVersion;
  }

  async save(slot: number, identity: SnapshotIdentity): Promise<boolean> {
    if (!this.store.policy.enabled) return false;
    const key = entryKey(identity.convId, identity.roleKey);
    const tmp = this.store.tmpPath(key);
    try {
      await this.addon.stateSave(slot, tmp);
      renameSync(tmp, this.store.blobPath(key));
      this.store.save({ key, ...identity, engineVersion: this.engineVersion });
      return true;
    } catch {
      rmSync(tmp, { force: true });
      return false;
    }
  }

  async restore(slot: number, identity: SnapshotIdentity): Promise<boolean> {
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

  drop(convId: string, roleKey: string): boolean {
    return this.store.drop(entryKey(convId, roleKey));
  }
}
