<!-- Promoted from specs/004-classic-full-move/contracts/llm-host.md (spec 004 T087). The spec copy is the design record; this file is the versioned contract. -->

# Contract: `llm-host/1`

The engine process that owns local models (`engine/llm-host`). It has two faces: an IPC channel to its supervisor (the
`causerie-chat` extension) and the unchanged `local-llm/1` HTTP endpoint for the fabric service.

## Process

- Started by the supervisor as `ELECTRON_RUN_AS_NODE=1 <shell binary> <prefix>/engine/llm-host/main.js` (or the process type the R1
  gate selects), with a Node IPC channel (`stdio: ['ignore','pipe','pipe','ipc']`). Environment: `CAUSERIE_RUNTIME_DIR`, `APP_DATA_DIR`,
  `CZ_NATIVE_DIR` (addon + ggml backends).
- Binds only `127.0.0.1`. Writes `<runtimeDir>/model.json` (0600) after the HTTP server listens: `{url, token, pid, version:
  "engine-services/1", device, contextTokens}`. Removes it on clean exit.
- Heartbeat: `{event:"heartbeat", state, busy}` every 1 s. The supervisor treats 5 s without a heartbeat (and no `busy: true` long
  decode notice) or a process exit as a crash.

## IPC messages (supervisor ↔ llm-host)

Requests `{id, method, params}`; replies `{id, ok:true, result}` or `{id, ok:false, error:{code, message, hint?}}`; events `{event, params}`.

| Method | Params | Result |
|---|---|---|
| `engine.info` | — | `{version, device, devices[], backends[], slots[]}` |
| `model.meta` | `{path}` | GGUF header meta (no load) |
| `model.load` | `{path, gpuLayers?: number \| "auto", contextSize, slot?, role?: "chat" \| "packs"}` | `{slot, device, gpuLayers, layersTotal, contextSize, hasChatTemplate?}` |
| `model.unload` | `{slot}` | — |
| `generate.start` | `{requestId, slot, key?: {conversationId, roleKey}, messages[], params, constraint?, mode?: "single" \| "fusion", planner?, executor?}` or `{requestId, slot, key?, prompt, params}` | `{accepted:true}` then events |
| `generate.cancel` | `{requestId}` | `{status:"cancelled"}` |
| `state.save` / `state.drop` | `{key}` | — |
| `tokens.count` | `{slot, text}` | `{count}` |

Events: `token.batch {requestId, text, n}` (≤ every 16 ms or 32 tokens), `phase {requestId, phase: "plan" \| "answer"}`, `generate.done
{requestId, stats:{promptTokens, genTokens, ttftMs, tokPerSec, reusedTokens}}`, `generate.error {requestId, code, partialText}`,
`model.progress {slot, fraction}`, `heartbeat`.

Error codes: `MODEL_NOT_FOUND`, `MODEL_LOAD_OOM`, `CONTEXT_TOO_LARGE`, `GPU_FAULT` (next load uses CPU), `KV_FULL`, `CANCELLED`,
`BUSY` (slot pinned and queue full), `INTERNAL`.

Rules: `role` selects the chat or pack context of a shared model and defaults to `packs`; there are at most those two contexts per model. The `prompt` form is the compatibility path used while the retained chat backend still renders ChatML itself; new callers use `messages` and the engine-owned renderer. Model loads and decodes never run on the JS thread. A `GPU_FAULT` is latched per device. Snapshots are saved after each finished
turn and restored on a cold `generate.start` with a matching key, fingerprint, context size and engine version.

## Testability

When `CAUSERIE_LLM_HOST_TEST_HOOKS=1` is set in the environment, `model.load` and `generate.start` may accept a test-only
`_testFault` string naming one of the contract error codes. The process must return or emit that typed error without corrupting
engine state, so contract tests can deterministically cover the whole error table. The hook is disabled in normal runs and must
not change production behaviour.

## `local-llm/1` serving

`llm-host` implements `engine/contracts/local-llm-endpoint.md` unchanged (aliases, `json_object` / `json_schema` via grammar, SSE,
per-model queue, 504 on timeout, bearer key). Aliases resolve to loaded slots through the roles in settings; an alias whose model is not
loaded is loaded on demand into a free slot, or the request queues. Pack requests use the pack context of the slot, never the chat
context.

## Conformance

`tests/contract/test_llm_host_ipc.py` (IPC table above) and the existing local-llm conformance suite run against `llm-host`.
`tests/integration/llm_host_crash.py` kills the process 20 times mid-stream (SC-002).
