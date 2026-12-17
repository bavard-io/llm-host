// Model selection for alias serving (pipeline workloads). Precedence:
//   1. CAUSERIE_TEST_MODEL (test escape hatch)
//   2. the user's activeModelPath from settings.json, when the file still exists
//   3. the largest .gguf in the models dir — capability correlates with size, and pipelines
//      (extraction JSON above all) need the strongest local model available
// Never sort order: the alphabetical-first pick silently served Qwen2.5-0.5B over Qwen2.5-7B
// in the dev shell (spec 004 parity pass, 2026-12-15).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export function chooseModelPath(appDataDir: string, env: Record<string, string | undefined> = process.env): string | null {
  const override = env.CAUSERIE_TEST_MODEL;
  if (typeof override === "string" && existsSync(override)) return override;

  const roots = [
    ...(typeof env.MODELS_DIR === "string" && env.MODELS_DIR ? [env.MODELS_DIR] : []),
    join(appDataDir, "models"),
    join(appDataDir, "data", "models"), // legacy layout kept for migrated profiles
  ];
  const files: Array<{ path: string; size: number }> = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root)) {
      if (!name.endsWith(".gguf")) continue;
      const path = join(root, name);
      try {
        files.push({ path, size: statSync(path).size });
      } catch {
        // unreadable file — skip
      }
    }
  }

  // The active model may have been browsed outside the model library. settings.json lives directly in
  // APP_DATA_DIR in the current layout; the nested data/settings.json read remains for older dev profiles.
  for (const settingsPath of [join(appDataDir, "settings.json"), join(appDataDir, "data", "settings.json")]) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { activeModelPath?: string };
      if (typeof settings.activeModelPath === "string" && settings.activeModelPath.endsWith(".gguf") && existsSync(settings.activeModelPath)) {
        return settings.activeModelPath;
      }
    } catch {
      // no settings or unreadable — try the older layout, then fall through to largest
    }
  }
  if (files.length === 0) return null;

  files.sort((a, b) => b.size - a.size);
  return files[0]?.path ?? null;
}
