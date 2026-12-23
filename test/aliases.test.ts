// the legal pack's skills/agents call these aliases (legal-saas config/agents, skills/*/SKILL.md);
// a missing one fails every pipeline step with 404 unknown model alias (found in the spec 004 parity pass)
import assert from "node:assert/strict";
import test from "node:test";
import { ALIASES } from "../src/http.ts";

test("llm-host serves every model alias the legal pack uses", () => {
  for (const alias of ["local-planner", "local-planner-fallback", "local-writer", "local-fast", "local-extract"]) {
    assert.ok(ALIASES.includes(alias), `missing alias ${alias}`);
  }
});

test("the alias default output ceiling fits extraction workloads", async () => {
  const src = await import("node:fs").then((fs) => fs.readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"));
  const m = src.match(/DEFAULT_ALIAS_MAX_TOKENS = (\d+)/);
  assert.ok(m, "constant missing");
  assert.ok(Number(m[1]) >= 4096, `ceiling ${m[1]} truncates claims JSON mid-string`);
});
