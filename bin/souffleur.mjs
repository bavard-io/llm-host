#!/usr/bin/env node
// Command line for the npm package: fills in the settings an application would pass, then runs the engine.
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HELP = `Usage: souffleur <model.gguf> [options]

Serves a GGUF model on an OpenAI-compatible API, on this computer only.

Options:
  --runtime-dir <dir>  where model.json (address and token) is written
  --data-dir <dir>     where the engine keeps its data
  -h, --help           show this help
  -v, --version        show the version
`;

function fail(message) {
  console.error(`souffleur: ${message}`);
  process.exit(2);
}

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      "runtime-dir": { type: "string" },
      "data-dir": { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
} catch (error) {
  fail(error.message);
}
const { values, positionals } = args;
if (values.help) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (values.version) {
  console.log(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version);
  process.exit(0);
}
if (positionals.length !== 1) fail("give one model file, for example: souffleur model.gguf (--help for more)");

// checked here and not with "os" in package.json, which would also stop `npm ci` for developers on other systems
const platform = `${process.platform}-${process.arch}`;
const native = process.env.CZ_NATIVE_DIR || join(root, "native", platform);
if (!existsSync(join(native, "llama_addon.node"))) fail(`no engine for ${platform}: this package supports linux-x64 only`);

const model = resolve(positionals[0]);
try {
  accessSync(model, constants.R_OK);
  if (!statSync(model).isFile()) throw new Error("not a file");
} catch {
  fail(`cannot read model file ${model}`);
}
if (!model.endsWith(".gguf")) fail(`not a .gguf file: ${model}`);

const data = resolve(values["data-dir"] ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "souffleur"));
const runtime = resolve(values["runtime-dir"] ?? (process.env.XDG_RUNTIME_DIR ? join(process.env.XDG_RUNTIME_DIR, "souffleur") : join(data, "run")));
mkdirSync(runtime, { recursive: true, mode: 0o700 });

process.env.CZ_NATIVE_DIR = native;
process.env.CAUSERIE_RUNTIME_DIR = runtime;
process.env.APP_DATA_DIR = data;
process.env.CAUSERIE_TEST_MODEL = model; // the engine's explicit model choice
delete process.env.CAUSERIE_LLM_HOST_SOCK; // only for applications that control the engine

console.error(`souffleur: address and token: ${join(runtime, "model.json")} (Ctrl+C to stop)`);
await import(new URL("../dist/main.js", import.meta.url).href);
