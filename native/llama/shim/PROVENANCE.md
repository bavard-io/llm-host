# Provenance

`llama_shim.c`, `llama_shim.h` and `gpu_probe.c` are copied **unchanged** from
[marcionicolau/causerie](https://github.com/marcionicolau/causerie) `src/native/shim/` at commit
`dbc3756ef19b194f934e253f0fe70941e631cb5c` (pinned as `causerieShim` in `versions.json`), MIT licence, same author.

From this commit on they are owned here (spec 004 research R3): later changes (threads, GPU layers, cancel, several contexts per
model) are made in this repository and reviewed here. The classic repository is not edited from here.

Not copied: the classic `CMakeLists.txt` (it also builds the classic script host, which spec 004 does not port — scripts run
through the fabric service kernels). The build for these sources is `engine/native/llama/CMakeLists.txt`.

## Changes made here

| Date | Change | Why |
|---|---|---|
| 2026-12-07 | `lls_model_load3(path, n_gpu_layers, flags, err)` with `LLS_LOAD_NO_REPACK`; `lls_model_load2` now calls it with defaults | spec 004 gate G1: CPU repack allocation traps inside Electron processes (`specs/004-classic-full-move/evidence/g1-7b-load.md`) |
