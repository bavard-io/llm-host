// N-API addon over the llama shim — spec 004 T008 (minimal: init, meta, load, free).
// Rules (research R3, contract engine/contracts/llm-host.md):
//  - model loading never runs on the JS thread (AsyncWorker);
//  - errors are typed codes on a rejected promise ({code, message}); no C++ exception crosses N-API;
//  - every shim-allocated string is freed; a model is freed when its context cannot be created.
#include <napi.h>

#include <cerrno>
#include <cstring>
#include <mutex>
#include <string>
#include <stdexcept>
#include <sys/stat.h>

#include "llama_shim.h"
#include "addon_util.h"
#include "slots.h"

namespace {

bool g_backend_ready = false;

std::string take(char* s) {  // copy and free a shim string
  std::string out = s ? s : "";
  if (s) lls_free_string(s);
  return out;
}

bool contains_ci(const std::string& hay, const char* needle) {
  std::string h = hay, n = needle;
  for (auto& c : h) c = static_cast<char>(tolower(c));
  for (auto& c : n) c = static_cast<char>(tolower(c));
  return h.find(n) != std::string::npos;
}

// Map a shim error message to a contract error code (llm-host/1).
const char* classify(const std::string& msg, bool at_context) {
  if (contains_ci(msg, "alloc") || contains_ci(msg, "memory") || contains_ci(msg, "oom")) {
    return at_context ? "CONTEXT_TOO_LARGE" : "MODEL_LOAD_OOM";
  }
  if (contains_ci(msg, "vulkan") || contains_ci(msg, "metal") || contains_ci(msg, "gpu")) return "GPU_FAULT";
  return "INTERNAL";
}

Napi::Object make_error(Napi::Env env, const std::string& code, const std::string& message) {
  Napi::Object e = Napi::Object::New(env);
  e.Set("code", code);
  e.Set("message", message);
  return e;
}

class LoadWorker : public Napi::AsyncWorker {
 public:
  LoadWorker(Napi::Env env, std::string path, int32_t gpu_layers, uint32_t n_ctx, uint32_t flags)
      : Napi::AsyncWorker(env), deferred_(Napi::Promise::Deferred::New(env)), path_(std::move(path)),
        gpu_layers_(gpu_layers), n_ctx_(n_ctx), flags_(flags) {}

  Napi::Promise Promise() { return deferred_.Promise(); }

  void Execute() override {
    struct stat st {};
    if (stat(path_.c_str(), &st) != 0) {
      code_ = "MODEL_NOT_FOUND";
      message_ = path_ + ": " + std::strerror(errno);
      return;
    }
    char* err = nullptr;
    lls_model* m = lls_model_load3(path_.c_str(), gpu_layers_, flags_, &err);
    if (!m) {
      message_ = take(err);
      code_ = classify(message_, false);
      return;
    }
    err = nullptr;
    lls_ctx* c = lls_ctx_create_ex(m, n_ctx_, &err);
    if (!c) {
      message_ = take(err);
      code_ = classify(message_, true);
      lls_model_free(m);  // the spike leaked the model here
      return;
    }
    err = nullptr;
    gpu_info_ = take(lls_model_gpu_info(m, &err));
    if (err) lls_free_string(err);
    context_size_ = lls_ctx_size(c);
    const char* tpl = lls_chat_template(m);
    has_template_ = tpl != nullptr;
    slot_ = slot_insert(m, c);
  }

  void OnOK() override {
    Napi::Env env = Env();
    if (!code_.empty()) {
      deferred_.Reject(make_error(env, code_, message_));
      return;
    }
    Napi::Object r = Napi::Object::New(env);
    r.Set("slot", slot_);
    r.Set("contextSize", context_size_);
    r.Set("gpuInfo", gpu_info_);  // JSON {gpuLayers, layersTotal, device}
    r.Set("hasChatTemplate", has_template_);
    deferred_.Resolve(r);
  }

  void OnError(const Napi::Error& e) override { deferred_.Reject(make_error(Env(), "INTERNAL", e.Message())); }

 private:
  Napi::Promise::Deferred deferred_;
  std::string path_;
  int32_t gpu_layers_;
  uint32_t n_ctx_;
  uint32_t flags_;
  std::string code_, message_, gpu_info_;
  int32_t slot_ = 0;
  int32_t context_size_ = 0;
  bool has_template_ = false;
};


class CreateContextWorker : public Napi::AsyncWorker {
 public:
  CreateContextWorker(Napi::Env env, int32_t base_slot, uint32_t n_ctx)
      : Napi::AsyncWorker(env), deferred_(Napi::Promise::Deferred::New(env)), base_slot_(base_slot), n_ctx_(n_ctx) {
    base_held_ = slot_acquire(base_slot_, base_);
  }

  Napi::Promise Promise() { return deferred_.Promise(); }

  void Execute() override {
    if (!base_held_) {
      code_ = "MODEL_NOT_FOUND";
      message_ = "unknown model slot";
      return;
    }
    lls_ctx_params params{};
    params.n_ctx = n_ctx_;
    char* err = nullptr;
    lls_ctx* c = lls_ctx_create_ex2(base_.model, &params, &err);
    if (!c) {
      message_ = take(err);
      code_ = classify(message_, true);
      return;
    }
    context_size_ = lls_ctx_size(c);
    slot_ = slot_insert(base_.model, c);
  }

  void OnOK() override {
    if (base_held_) slot_release(base_slot_);
    Napi::Env env = Env();
    if (!code_.empty()) {
      deferred_.Reject(make_error(env, code_, message_));
      return;
    }
    Napi::Object r = Napi::Object::New(env);
    r.Set("slot", slot_);
    r.Set("contextSize", context_size_);
    deferred_.Resolve(r);
  }

  void OnError(const Napi::Error& e) override {
    if (base_held_) slot_release(base_slot_);
    deferred_.Reject(make_error(Env(), "INTERNAL", e.Message()));
  }

 private:
  Napi::Promise::Deferred deferred_;
  int32_t base_slot_;
  uint32_t n_ctx_;
  Slot base_{};
  bool base_held_ = false;
  std::string code_, message_;
  int32_t slot_ = 0;
  int32_t context_size_ = 0;
};

class MetaWorker : public Napi::AsyncWorker {
 public:
  MetaWorker(Napi::Env env, std::string path)
      : Napi::AsyncWorker(env), deferred_(Napi::Promise::Deferred::New(env)), path_(std::move(path)) {}
  Napi::Promise Promise() { return deferred_.Promise(); }
  void Execute() override {
    char* err = nullptr;
    char* json = lls_gguf_meta(path_.c_str(), &err);
    if (!json) {
      message_ = take(err);
      if (message_.empty()) message_ = "could not read GGUF header";
      return;
    }
    if (err) lls_free_string(err);
    json_ = take(json);
  }
  void OnOK() override {
    if (json_.empty()) {
      deferred_.Reject(make_error(Env(), "MODEL_NOT_FOUND", path_ + ": " + message_));
      return;
    }
    deferred_.Resolve(Napi::String::New(Env(), json_));
  }
  void OnError(const Napi::Error& e) override { deferred_.Reject(make_error(Env(), "INTERNAL", e.Message())); }

 private:
  Napi::Promise::Deferred deferred_;
  std::string path_, json_, message_;
};

// init(backendDir: string, gpuDir?: string): {version}
Napi::Value Init(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "init(backendDir, gpuDir?)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  std::string dir = info[0].As<Napi::String>();
  if (!g_backend_ready) {
    lls_backend_init(dir.c_str());
    if (info.Length() > 1 && info[1].IsString()) {
      std::string gpu = info[1].As<Napi::String>();
      lls_backend_init_gpu(gpu.c_str());  // caller runs lls_probe first (classic feature 029 rule)
    }
    g_backend_ready = true;
  }
  Napi::Object r = Napi::Object::New(env);
  r.Set("version", lls_version());
  return r;
}

// meta(path): Promise<string JSON>
Napi::Value Meta(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "meta(path)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* w = new MetaWorker(env, info[0].As<Napi::String>());
  Napi::Promise p = w->Promise();
  w->Queue();
  return p;
}

// load(path, gpuLayers, contextSize, options?: {repack?: boolean}): Promise<{slot, contextSize, gpuInfo, hasChatTemplate}>
// repack defaults to false: CPU weight repacking traps inside Electron processes (gate G1); callers opt in explicitly.
Napi::Value Load(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 3 || !info[0].IsString() || !info[1].IsNumber() || !info[2].IsNumber()) {
    Napi::TypeError::New(env, "load(path, gpuLayers, contextSize)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  if (!g_backend_ready) {
    Napi::Error::New(env, "init() must be called first").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  uint32_t flags = LLS_LOAD_NO_REPACK;
  if (info.Length() > 3 && info[3].IsObject()) {
    Napi::Value r = info[3].As<Napi::Object>().Get("repack");
    if (r.IsBoolean() && r.As<Napi::Boolean>().Value()) flags = LLS_LOAD_DEFAULT;
  }
  auto* w = new LoadWorker(env, info[0].As<Napi::String>(), info[1].As<Napi::Number>().Int32Value(),
                           info[2].As<Napi::Number>().Uint32Value(), flags);
  Napi::Promise p = w->Promise();
  w->Queue();
  return p;
}



class StateWorker : public Napi::AsyncWorker {
 public:
  StateWorker(Napi::Env env, int32_t slot, std::string path, bool save)
      : Napi::AsyncWorker(env), deferred_(Napi::Promise::Deferred::New(env)), slot_(slot), path_(std::move(path)), save_(save) {
    held_ = slot_acquire(slot_, slot_value_);
  }
  Napi::Promise Promise() { return deferred_.Promise(); }
  void Execute() override {
    if (!held_) {
      code_ = "MODEL_NOT_FOUND";
      message_ = "unknown model slot";
      return;
    }
    char* err = nullptr;
    const int rc = save_ ? lls_state_save(slot_value_.ctx, path_.c_str(), &err) : lls_state_load(slot_value_.ctx, path_.c_str(), &err);
    if (rc != 0) {
      message_ = take(err);
      if (message_.empty()) message_ = save_ ? "state save failed" : "state load failed";
      code_ = "INTERNAL";
    }
  }
  void OnOK() override {
    if (held_) slot_release(slot_);
    Napi::Env env = Env();
    if (!code_.empty()) {
      deferred_.Reject(make_error(env, code_, message_));
      return;
    }
    deferred_.Resolve(Napi::Boolean::New(env, true));
  }
  void OnError(const Napi::Error& e) override {
    if (held_) slot_release(slot_);
    deferred_.Reject(make_error(Env(), "INTERNAL", e.Message()));
  }

 private:
  Napi::Promise::Deferred deferred_;
  int32_t slot_;
  std::string path_;
  bool save_;
  Slot slot_value_{};
  bool held_ = false;
  std::string code_, message_;
};


// tokenCount(slot,text): number. Tokenization is synchronous but small compared with model load/decode.
Napi::Value TokenCount(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsString()) {
    Napi::TypeError::New(env, "tokenCount(slot,text)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  const int32_t slot_id = info[0].As<Napi::Number>().Int32Value();
  Slot slot;
  if (!slot_acquire(slot_id, slot)) return Napi::Number::New(env, -1);
  const int32_t count = lls_token_count(slot.ctx, info[1].As<Napi::String>().Utf8Value().c_str());
  slot_release(slot_id);
  return Napi::Number::New(env, count);
}

// stateSave(slot,path) / stateLoad(slot,path): Promise<boolean>; path is a caller-chosen temporary/validated snapshot path.
Napi::Value StateSave(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsString()) {
    Napi::TypeError::New(env, "stateSave(slot,path)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* w = new StateWorker(env, info[0].As<Napi::Number>().Int32Value(), info[1].As<Napi::String>(), true);
  Napi::Promise p = w->Promise();
  w->Queue();
  return p;
}

Napi::Value StateLoad(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsString()) {
    Napi::TypeError::New(env, "stateLoad(slot,path)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* w = new StateWorker(env, info[0].As<Napi::Number>().Int32Value(), info[1].As<Napi::String>(), false);
  Napi::Promise p = w->Promise();
  w->Queue();
  return p;
}

// createContext(slot, contextSize): Promise<{slot, contextSize}> — shares the already loaded model.
Napi::Value CreateContext(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsNumber()) {
    Napi::TypeError::New(env, "createContext(slot, contextSize)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* w = new CreateContextWorker(env, info[0].As<Napi::Number>().Int32Value(), info[1].As<Napi::Number>().Uint32Value());
  Napi::Promise p = w->Promise();
  w->Queue();
  return p;
}

// free(slot): boolean
Napi::Value Free(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsNumber()) {
    Napi::TypeError::New(env, "free(slot)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  int32_t slot = info[0].As<Napi::Number>().Int32Value();
  Slot s;
  if (!slot_take(slot, s)) return Napi::Boolean::New(env, false);
  lls_ctx_free(s.ctx);
  if (s.last_model_ref) lls_model_free(s.model);
  return Napi::Boolean::New(env, true);
}




// grammarFromJsonSchema(schemaJson): string GBNF. Conversion is small and synchronous; generation uses it later on the worker.
Napi::Value GrammarFromJsonSchema(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "grammarFromJsonSchema(schemaJson)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  try {
    return Napi::String::New(env, grammar_from_json_schema(info[0].As<Napi::String>().Utf8Value()));
  } catch (const std::exception& e) {
    Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
    return env.Undefined();
  }
}

// applyChatTemplate(slot, requestJson): JSON string {prompt, grammar, ...}; see template.cc for the request shape.
Napi::Value ApplyChatTemplate(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsString()) {
    Napi::TypeError::New(env, "applyChatTemplate(slot, requestJson)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  int32_t slot = info[0].As<Napi::Number>().Int32Value();
  try {
    Slot s;
    if (!slot_acquire(slot, s)) throw std::invalid_argument("unknown model slot");
    try {
      const std::string rendered = apply_chat_template_json(lls_model_llama(s.model), info[1].As<Napi::String>().Utf8Value());
      slot_release(slot);
      return Napi::String::New(env, rendered);
    } catch (...) {
      slot_release(slot);
      throw;
    }
  } catch (const std::exception& e) {
    Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
    return env.Undefined();
  }
}

Napi::Object Register(Napi::Env env, Napi::Object exports) {
  exports.Set("init", Napi::Function::New(env, Init));
  exports.Set("meta", Napi::Function::New(env, Meta));
  exports.Set("load", Napi::Function::New(env, Load));
  exports.Set("free", Napi::Function::New(env, Free));
  exports.Set("createContext", Napi::Function::New(env, CreateContext));
  exports.Set("tokenCount", Napi::Function::New(env, TokenCount));
  exports.Set("stateSave", Napi::Function::New(env, StateSave));
  exports.Set("stateLoad", Napi::Function::New(env, StateLoad));
  exports.Set("grammarFromJsonSchema", Napi::Function::New(env, GrammarFromJsonSchema));
  exports.Set("applyChatTemplate", Napi::Function::New(env, ApplyChatTemplate));
  register_generation(env, exports);
  return exports;
}

}  // namespace

NODE_API_MODULE(llama_addon, Register)
