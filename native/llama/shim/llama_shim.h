// llama_shim.h - stable C11 ABI between bun:ffi and llama.cpp.
//
// Threading model: pull-based, single-threaded. All calls run on the JS
// thread. Generation is stepped: each lls_step returns one sampled token's
// bytes through a caller-provided buffer, then decodes it on the next call.
// No C worker threads and no JSCallback are used.
//
// Ownership rules (normative):
//   - handles are owned by the caller; every create/begin has a matching
//     free/end
//   - char** err out-params are shim-allocated; caller frees via
//     lls_free_string
//   - buf in lls_step is caller-allocated; the shim writes at most cap bytes
//     per call and never retains the pointer
//   - shutdown order: lls_generate_end (if generating) -> lls_ctx_free ->
//     lls_model_free -> library close

#ifndef LLAMA_SHIM_H
#define LLAMA_SHIM_H

#include <stddef.h>
#include <stdint.h>

#if defined(_WIN32)
#  define LLS_API __declspec(dllexport)
#else
#  define LLS_API __attribute__((visibility("default")))
#endif

#ifdef __cplusplus
extern "C" {
#endif

typedef struct lls_model lls_model;
typedef struct lls_ctx lls_ctx;
struct llama_model;

// static string; never freed
LLS_API const char * lls_version(void);

// NULL on failure; err is set and must be freed via lls_free_string
LLS_API lls_model * lls_model_load(const char * path, char ** err);

// feature 029: like lls_model_load but offloads n_gpu_layers layers to
// GPU devices registered by lls_backend_init_gpu.
//   0 = CPU only (identical to lls_model_load);
//   N > 0 = first N layers on GPU, remainder on CPU;
//   -1 = all layers on GPU (llama clamps to the real layer count; used
//        when the GGUF block_count is unavailable).
// With no GPU backend registered this still works — n_gpu_layers is a
// no-op and the load is CPU. NULL on failure; err is set.
LLS_API lls_model * lls_model_load2(const char * path,
                                    int32_t n_gpu_layers, char ** err);

// spec 004 (owned here since dbc3756): load with option flags.
//   LLS_LOAD_NO_REPACK: no CPU weight-repack buffers (use_extra_bufts = false). Required inside Electron processes,
//   where the multi-GB repack allocation traps in Chromium's allocator (spec 004 evidence g1-7b-load.md).
#define LLS_LOAD_DEFAULT   0u
#define LLS_LOAD_NO_REPACK 1u
LLS_API lls_model * lls_model_load3(const char * path, int32_t n_gpu_layers,
                                    uint32_t flags, char ** err);
// shim-allocated JSON describing where the model landed:
//   {"gpuLayers":<int>, "layersTotal":<int>, "device":<string|null>}
// gpuLayers is the effective request clamped to the model's layer count
// when a GPU device is registered (llama assigns the first N layers to
// GPU buffer types); device is that GPU's ggml device name, else null.
// Free via lls_free_string either way. NULL on failure (err is set).
LLS_API char * lls_model_gpu_info(lls_model * m, char ** err);

// feature 029: probes GPU-class ggml backends (vulkan/metal/…) from dir —
// the gpu/ subdirectory beside the shim, NOT the flat dir
// lls_backend_init scans. Call only after a successful external probe;
// later calls and NULL dirs are handled (no-op).
LLS_API void lls_backend_init_gpu(const char * dir);

// borrowed llama.cpp model handle for the C++ addon (template/grammar helpers); never freed by the caller
LLS_API struct llama_model * lls_model_llama(lls_model * m);

// NULL-safe; must be called after all contexts are freed
LLS_API void lls_model_free(lls_model * m);

// several independent contexts may exist for one model (chat, packs, fusion). NULL on failure, err is set.
// n_ctx == 0 -> 4096; effective = min(n_ctx, trained maximum) when the
// model reports one (feature 030, contracts/ffi.md)
typedef struct lls_ctx_params {
    uint32_t n_ctx;          // 0 = 4096 capped by the trained maximum
    int32_t  n_threads;      // 0 = llama default
    int32_t  n_threads_batch;// 0 = n_threads when set, otherwise llama default
    uint32_t n_batch;        // logical decode batch; 0 = llama default
} lls_ctx_params;
LLS_API lls_ctx * lls_ctx_create_ex2(lls_model * m, const lls_ctx_params * params, char ** err);
LLS_API lls_ctx * lls_ctx_create_ex(lls_model * m, uint32_t n_ctx, char ** err);
LLS_API lls_ctx * lls_ctx_create(lls_model * m, char ** err);

// NULL-safe; requires lls_generate_end first if generation is active
LLS_API void lls_ctx_free(lls_ctx * c);

// Borrowed pointer into model metadata (no free); NULL when the model has
// no template. JS-side prompt formatting (ChatML vs plain) keys off this.
LLS_API const char * lls_chat_template(lls_model * m);

// configured context size; 0 when c is NULL
LLS_API int32_t lls_ctx_size(lls_ctx * c);

// generation parameters for lls_generate_begin. p == NULL selects defaults
// (greedy, 512-token cap honoring the LLS_MAX_GEN env override).
// n_threads and n_batch are honoured at generation start; n_gpu_layers is load-time only (reserved here).
typedef struct lls_gen_params {
    float    temperature;    // 0.0-2.0; <= 0 selects greedy decoding
    float    top_p;          // 0.0-1.0; >= 1.0 = off
    int32_t  top_k;          // 0 = off
    float    repeat_penalty; // 1.0 = off
    uint32_t seed;           // 0 = random
    int32_t  max_tokens;     // 0 = no cap (bounded by context size)
    int32_t  n_threads;      // 0 = keep the context setting
    int32_t  n_gpu_layers;   // reserved; choose layers in lls_model_load3
    int32_t  n_threads_batch;// 0 = n_threads when set, otherwise keep the context setting
    uint32_t n_batch;        // 0 = context n_batch; larger values are clamped to it
    const char * grammar;  // optional GBNF grammar, borrowed only during begin/continue
    const char * grammar_prefill; // optional prompt suffix already consumed by that grammar
} lls_gen_params;

// tokenizes the prompt, clears the KV cache, primes generation
// returns 0 on success, nonzero on failure (err is set)
LLS_API int lls_generate_begin(lls_ctx * c, const char * prompt,
                               const lls_gen_params * p, char ** err);

// like lls_generate_begin but reuses the KV prefix when the new prompt's
// leading tokens match the previous decode exactly (verified by hash).
// returns 0 = prefix reused, 2 = fell back to full decode, nonzero = error
LLS_API int lls_generate_continue(lls_ctx * c, const char * prompt,
                                  const lls_gen_params * p, char ** err);

// prompt tokens reused from the KV mirror by the most recent begin/continue on this context; 0 after full decode/error
LLS_API int32_t lls_generate_reused_tokens(lls_ctx * c);

// token count for text (special tokens included); <= 0 on error
LLS_API int32_t lls_token_count(lls_ctx * c, const char * text);

// requests cancellation of the active generation. Safe from another thread.
// lls_generate_begin/continue return 3 when cancelled between prompt chunks;
// lls_step returns -2. The flag is reset by the next generate_begin/continue.
LLS_API void lls_generate_cancel(lls_ctx * c);

// 1 = token emitted (out_len = byte count; may be 0 for suppressed
// control/unknown tokens), 0 = done, -2 = cancelled, other <0 = error.
// The emitted token is decoded at the start of the next call (emit-then-decode).
LLS_API int lls_step(lls_ctx * c, char * buf, size_t cap, size_t * out_len);

// releases generation state; idempotent; NULL-safe
LLS_API void lls_generate_end(lls_ctx * c);

// probes dynamic ggml backends from dir (the shim's own directory —
// variant libs sit beside it in the bundle), then inits llama. Safe to
// call once after dlopen; later calls and NULL dirs are handled.
LLS_API void lls_backend_init(const char * dir);

// parses GGUF header metadata without loading the model; returns a
// shim-allocated JSON string {name,architecture,paramCount,quantization,
// contextTrain} (fields null when absent) or NULL on failure — free via
// lls_free_string either way
LLS_API char * lls_gguf_meta(const char * path, char ** err);

// frees any char* the shim allocated
LLS_API void lls_free_string(char * s);

// feature 010: whole-ctx KV state persistence. load rebuilds the KV
// mirror so lls_generate_continue resumes at the saved boundary.
// Neither may be called while generation is active.
LLS_API int lls_state_save(lls_ctx * c, const char * path, char ** err);
LLS_API int lls_state_load(lls_ctx * c, const char * path, char ** err);

#ifdef __cplusplus
}
#endif

#endif // LLAMA_SHIM_H

