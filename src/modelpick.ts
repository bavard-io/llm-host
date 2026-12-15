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

  const roots = [join(appDataDir, "models"), join(appDataDir, "data", "models")];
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
  if (files.length === 0) return null;

  try {
    const settings = JSON.parse(readFileSync(join(appDataDir, "data", "settings.json"), "utf8")) as { activeModelPath?: string };
    if (typeof settings.activeModelPath === "string" && settings.activeModelPath.endsWith(".gguf") && existsSync(settings.activeModelPath)) {
      return settings.activeModelPath;
    }
  } catch {
    // no settings or unreadable — fall through to largest
  }

  files.sort((a, b) => b.size - a.size);
  return files[0]?.path ?? null;
}
