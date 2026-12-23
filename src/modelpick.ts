// Model selection for alias serving (pipeline workloads). Precedence:
//   1. CAUSERIE_TEST_MODEL (test escape hatch)
//   2. the user's activeModelPath from settings.json, when the file still exists
//   3. the largest .gguf in the merged model library — capability correlates with size, and pipelines
//      (extraction JSON above all) need the strongest local model available
// MODELS_DIR is the primary writable library; /opt/causerie/models is a read-only administrator seed.
// Never sort order: the alphabetical-first pick silently served Qwen2.5-0.5B over Qwen2.5-7B
// in the dev shell (spec 004 parity pass, 2026-12-15).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ADMIN_SEED = "/opt/causerie/models";

function settingsModel(appDataDir: string): string | null {
  for (const file of [join(appDataDir, "settings.json"), join(appDataDir, "data", "settings.json")]) {
    try {
      const settings = JSON.parse(readFileSync(file, "utf8")) as { activeModelPath?: string };
      if (typeof settings.activeModelPath === "string" && settings.activeModelPath.endsWith(".gguf") && existsSync(settings.activeModelPath)) {
        return settings.activeModelPath;
      }
    } catch {
      // no settings or unreadable — try the legacy location / fall through to largest
    }
  }
  return null;
}

export function chooseModelPath(appDataDir: string, env: Record<string, string | undefined> = process.env): string | null {
  const override = env.CAUSERIE_TEST_MODEL;
  if (typeof override === "string" && existsSync(override)) return override;

  const configured = settingsModel(appDataDir);
  if (configured !== null) return configured;

  const primary = env.MODELS_DIR || join(appDataDir, "models");
  const seed = env.CAUSERIE_ADMIN_MODELS_DIR || ADMIN_SEED;
  const roots = [...new Set([primary, seed, join(appDataDir, "data", "models")])];
  const byName = new Map<string, { path: string; size: number }>();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root)) {
      if (!name.endsWith(".gguf") || byName.has(name)) continue;
      const path = join(root, name);
      try {
        byName.set(name, { path, size: statSync(path).size });
      } catch {
        // unreadable file — skip
      }
    }
  }
  const files = [...byName.values()];
  files.sort((a, b) => b.size - a.size);
  return files[0]?.path ?? null;
}
