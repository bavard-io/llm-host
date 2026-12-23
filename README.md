# Souffleur

Named after the theatre prompter, who feeds actors their lines from out of sight.

A local model host: one Node.js process that runs GGUF models through llama.cpp, with no proxy or external service.
It was extracted, with its history, from `causerie-code` (`engine/llm-host`, `engine/native/llama`). The prebuilt native
libraries came from the copy in `spec-agents` (`host/`).

This repository was called `llm-host` until 2026-12-23. That is still the technical name: the `llm-host/2` control
protocol, its socket and its environment variables keep it, so existing clients need no change.

It offers two interfaces, described in [contracts/](contracts/):

- **HTTP**: OpenAI-compatible `POST /v1/chat/completions` on loopback, with a bearer token, streaming, and JSON output
  constrained by a grammar (`local-llm-endpoint.md`).
- **Control**: messages over Node IPC or a unix socket, for an application that manages models (`llm-host.md`).

## Layout

| Path | Contents |
|---|---|
| `bin/souffleur.mjs` | Command line of the npm package |
| `src/`, `test/` | TypeScript sources and their tests |
| `dist/main.js` | Bundled entry point; committed, so users need no build step |
| `native/linux-x64/` | Prebuilt llama.cpp libraries and addon (CPU variants and Vulkan); committed |
| `native/llama/` | Sources of the shim, the N-API addon and the GPU probe |
| `contracts/` | Interface contracts |
| `tests/` | Python tests against the real process and native libraries |
| `harness/` | Model-loading reliability harness |
| `versions.json` | Pinned llama.cpp, Electron and toolchain versions |

## Run from npm

Needs Node.js 24 or newer on 64-bit Intel/AMD Linux (glibc). The package is not published yet; `npm pack` makes one to try.

```sh
npx @bavard-io/souffleur model.gguf
```

The address and token are written to `$XDG_RUNTIME_DIR/souffleur/model.json`. `--help` lists the options.

## Run for an application

```sh
CZ_NATIVE_DIR=$PWD/native/linux-x64 \
CAUSERIE_RUNTIME_DIR=<private dir> \
APP_DATA_DIR=<data dir> \
CAUSERIE_TEST_MODEL=<model.gguf> \
node dist/main.js
```

When ready it writes `model.json` (`url`, `token`, `pid`, `model`) to `CAUSERIE_RUNTIME_DIR`. If a `fabric_service/`
folder sits one or two levels above `dist/`, as in Causerie, it also starts and supervises that service.

## Develop

```sh
npm ci
npm run typecheck && npm test && npm run build     # commit dist/main.js when it changes
CAUSERIE_TEST_MODEL=<small.gguf> python -m pytest tests

(cd native/llama/addon && npm ci)
scripts/build-native.sh                            # CAUSERIE_GPU=off for CPU only
```

`build-native.sh` writes to `native/out/<platform>/`, which is ignored. Set `CZ_NATIVE_DIR` to test that build. The
libraries in `native/linux-x64/` are replaced deliberately, not by every build. After replacing them, run
`scripts/flatten-native.sh native/linux-x64`: npm drops symlinks, so each library is stored under the name the loader uses.

## Licence

MIT. The native libraries include llama.cpp, also MIT: `native/llama/LICENSE.llama.cpp`.
