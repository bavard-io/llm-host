# Contract: Local LLM Endpoint (fabric ↔ app-served models)

**Version**: `local-llm/1` (promoted from `/0`; spec 002 FR-002/FR-003 — context ≥ 16000, GPU device in handshake) · **Research**: spec 001 R3, R4

The app serves its local models through an OpenAI-compatible subset so that spec-agents packs run unmodified:
the fabric's LiteLLM backend only needs `LITELLM_BASE_URL` and `LITELLM_API_KEY` to point here.

## Transport

`http://127.0.0.1:<port>/v1`, bearer key generated per launch (passed to the fabric service via env). Loopback only.

## Aliases

The `model` field is an **alias**, never a file name (spec-agents golden rule 6).

| Alias | Default Causerie binding (role/tag, spec 004) | Defaults |
|---|---|---|
| `local-planner` | role `planner` | temperature 0.1, JSON discipline |
| `local-planner-fallback` | planner fallback chain #2 | temperature 0.1 |
| `local-writer` | role `writer` | temperature 0.2, ctx ≥ 16384, timeout 900 s |
| `local-fast` | role `fast` | temperature 0.0 |
| `<pack-pinned alias>` | user-mapped in settings | from mapping |

Unknown alias ⇒ `404 {"error":{"type":"model_not_found"}}`. Fallback chains (max 3) apply on load failure or timeout,
mirroring LiteLLM fallbacks.

## Endpoints (required subset)

| Endpoint | Required features |
|---|---|
| `GET /v1/models` | lists aliases (`id`), `owned_by: "causerie"` |
| `POST /v1/chat/completions` | `messages`, `model`, `temperature`, `max_tokens`, `response_format: {"type":"json_object"}` and `{"type":"json_schema", ...}` (grammar-constrained), `stream` (SSE `data:` chunks + `[DONE]`), `usage` in final response |

Optional (needed by PydanticAI tool mode, VS Code/Positron chat): `tools`, `tool_choice`, `tool_calls` in responses.
Their absence must be reported in `GET /v1/models` as `capabilities.tools: false`, not faked.

## Behaviour rules

- Concurrency: requests are queued per loaded model; the queue position is not exposed (single user).
- Timeouts: per-alias; exceeded ⇒ `504` with partial text discarded.
- KV/session reuse (spec 010) is an internal optimisation and must not change outputs.
- No request or response is logged outside the app's local stats (spec 016); never sent off-machine.

## Conformance (evaluation)

1. `agent-fabric run` on `examples/notes` (spec-agents, Markdown-only) completes against this endpoint.
2. The statistics pack's planner produces a valid plan with `json_mode` on.
3. The S1 harness measures TTFT and tok/s through this endpoint for the `bun-sidecar` arm.
