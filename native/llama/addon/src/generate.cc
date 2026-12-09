#include <napi.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

#include "llama_shim.h"
#include "slots.h"

namespace {

struct GenState {
  int32_t request_id = 0;
  int32_t slot = 0;
  lls_ctx* ctx = nullptr;
  std::atomic<bool> cancel_requested{false};
};

std::mutex g_gen_mu;
std::map<int32_t, std::shared_ptr<GenState>> g_requests;
std::atomic<int32_t> g_next_request{1};

struct GenEvent {
  std::string type;
  int32_t request_id = 0;
  std::string text;
  int32_t n = 0;
  std::string code;
  std::string message;
  std::string partial_text;
  int32_t prompt_tokens = 0;
  int32_t gen_tokens = 0;
  double ttft_ms = 0;
  double tok_per_sec = 0;
  int32_t reused_tokens = 0;
};

void call_js(Napi::Env env, Napi::Function callback, GenEvent* event) {
  Napi::Object obj = Napi::Object::New(env);
  obj.Set("type", event->type);
  obj.Set("requestId", event->request_id);
  if (event->type == "token") {
    obj.Set("text", event->text);
    obj.Set("n", event->n);
  } else if (event->type == "done") {
    Napi::Object stats = Napi::Object::New(env);
    stats.Set("promptTokens", event->prompt_tokens);
    stats.Set("genTokens", event->gen_tokens);
    stats.Set("ttftMs", event->ttft_ms);
    stats.Set("tokPerSec", event->tok_per_sec);
    stats.Set("reusedTokens", event->reused_tokens);
    obj.Set("stats", stats);
  } else {
    obj.Set("code", event->code);
    obj.Set("message", event->message);
    obj.Set("partialText", event->partial_text);
  }
  callback.Call({obj});
  delete event;
}

// One long-lived decode thread for every generation (issue #21). ggml's CPU backend is built with OpenMP, and
// libgomp keeps a separate worker team per calling OS thread. AsyncWorker ran each generation on whichever libuv
// pool thread was free, so after two generations several teams coexisted and contended for the cores: decode
// tok/s fell ~35% from the third generation on (142 -> 92 on 8 cores). Pinning the pool to one thread
// (UV_THREADPOOL_SIZE=1) removed the drop entirely; a longer libgomp spin made it worse. llama-server decodes on
// one thread; so do we. Generations on different slots therefore run one after another (FIFO).
class DecodeThread {
 public:
  void post(std::function<void()> job) {
    {
      std::lock_guard<std::mutex> lock(mu_);
      if (stopping_) return;
      if (!thread_.joinable()) thread_ = std::thread([this] { run(); });
      jobs_.push_back(std::move(job));
    }
    cv_.notify_one();
  }

  // Env teardown: queued jobs are dropped; the running one was cancelled by the caller and is joined.
  void shutdown() {
    {
      std::lock_guard<std::mutex> lock(mu_);
      stopping_ = true;
      jobs_.clear();
    }
    cv_.notify_all();
    if (thread_.joinable()) thread_.join();
  }

 private:
  void run() {
    for (;;) {
      std::function<void()> job;
      {
        std::unique_lock<std::mutex> lock(mu_);
        cv_.wait(lock, [this] { return stopping_ || !jobs_.empty(); });
        if (jobs_.empty()) return;
        job = std::move(jobs_.front());
        jobs_.pop_front();
      }
      job();
    }
  }

  std::mutex mu_;
  std::condition_variable cv_;
  std::deque<std::function<void()>> jobs_;
  bool stopping_ = false;
  std::thread thread_;
};

// Leaked on purpose: a joinable std::thread destroyed at exit() calls std::terminate, and env cleanup hooks
// are not guaranteed to run on process.exit().
DecodeThread& decode_thread() {
  static DecodeThread* instance = new DecodeThread();
  return *instance;
}

size_t utf8_complete_len(const std::string& s) {
  size_t i = 0;
  size_t complete = 0;
  while (i < s.size()) {
    const unsigned char c = static_cast<unsigned char>(s[i]);
    size_t need = 1;
    if ((c & 0x80) == 0) need = 1;
    else if ((c & 0xE0) == 0xC0) need = 2;
    else if ((c & 0xF0) == 0xE0) need = 3;
    else if ((c & 0xF8) == 0xF0) need = 4;
    else {
      complete = i + 1;  // malformed input: do not stall the batch forever
      i++;
      continue;
    }
    if (i + need > s.size()) break;
    bool ok = true;
    for (size_t j = 1; j < need; j++) {
      if ((static_cast<unsigned char>(s[i + j]) & 0xC0) != 0x80) {
        ok = false;
        break;
      }
    }
    if (!ok) {
      complete = i + 1;
      i++;
      continue;
    }
    i += need;
    complete = i;
  }
  return complete;
}

class GenerateJob {
 public:
  GenerateJob(std::shared_ptr<GenState> state, Napi::ThreadSafeFunction tsfn,
              std::string prompt, lls_gen_params params, bool reuse, std::string grammar, std::string grammar_prefill)
      : state_(std::move(state)), tsfn_(tsfn), prompt_(std::move(prompt)),
        params_(params), reuse_(reuse), grammar_(std::move(grammar)), grammar_prefill_(std::move(grammar_prefill)) {
    params_.grammar = grammar_.empty() ? nullptr : grammar_.c_str();
    params_.grammar_prefill = grammar_prefill_.empty() ? nullptr : grammar_prefill_.c_str();
  }

  void Execute() {
    const auto started = std::chrono::steady_clock::now();
    try {
      if (state_->cancel_requested.load()) {
        emit_error("CANCELLED", "cancelled", "");
        finish();
        return;
      }

      char* err = nullptr;
      const int32_t prompt_tokens = lls_token_count(state_->ctx, prompt_.c_str());
      const int rc = reuse_ ? lls_generate_continue(state_->ctx, prompt_.c_str(), &params_, &err)
                            : lls_generate_begin(state_->ctx, prompt_.c_str(), &params_, &err);
      if (rc != 0 && rc != 2) {
        const std::string message = take_error(err);
        emit_error(rc == 3 ? "CANCELLED" : "INTERNAL", message.empty() ? "generation failed" : message, "");
        finish();
        return;
      }
      if (err != nullptr) lls_free_string(err);

      const auto prompt_done = std::chrono::steady_clock::now();
      const int32_t reused_tokens = lls_generate_reused_tokens(state_->ctx);
      std::string pending;
      std::string generated;
      char piece[256];
      int32_t batch_tokens = 0;
      int32_t gen_tokens = 0;
      bool have_first = false;
      bool sent_text = false;
      double ttft_ms = 0;
      auto last_flush = prompt_done;

      for (;;) {
        size_t out_len = 0;
        const int step = lls_step(state_->ctx, piece, sizeof(piece), &out_len);
        if (step == 0) break;
        if (step < 0) {
          if (step == -2) {
            emit_error("CANCELLED", "cancelled", generated);
          } else {
            emit_error("INTERNAL", "token decode failed", generated);
          }
          finish();
          return;
        }
        gen_tokens++;
        batch_tokens++;
        if (!have_first) {
          have_first = true;
          ttft_ms = std::chrono::duration<double, std::milli>(prompt_done - started).count();
        }
        if (out_len > 0) {
          pending.append(piece, out_len);
          generated.append(piece, out_len);
        }
        const auto now = std::chrono::steady_clock::now();
        const double since_flush = std::chrono::duration<double, std::milli>(now - last_flush).count();
        // The first visible text goes out at once (TTFT, T030); later tokens batch (<= 16 ms or 32 tokens).
        if ((!sent_text && !pending.empty()) || batch_tokens >= 32 || since_flush >= 16.0) {
          const size_t before = pending.size();
          flush_tokens(pending, batch_tokens, false);
          if (pending.size() < before) sent_text = true;
          last_flush = now;
        }
      }
      flush_tokens(pending, batch_tokens, true);

      const auto done_at = std::chrono::steady_clock::now();
      const double gen_secs = std::chrono::duration<double>(done_at - prompt_done).count();
      auto* event = new GenEvent();
      event->type = "done";
      event->request_id = state_->request_id;
      event->prompt_tokens = prompt_tokens;
      event->gen_tokens = gen_tokens;
      event->ttft_ms = ttft_ms;
      event->tok_per_sec = gen_secs > 0 ? gen_tokens / gen_secs : 0;
      event->reused_tokens = reused_tokens;
      emit(event);
      finish();
    } catch (const std::exception& e) {
      emit_error("INTERNAL", e.what(), "");
      finish();
    } catch (...) {
      emit_error("INTERNAL", "generation failed", "");
      finish();
    }
  }

 private:
  static std::string take_error(char* err) {
    std::string out = err == nullptr ? "" : err;
    if (err != nullptr) lls_free_string(err);
    return out;
  }

  void emit(GenEvent* event) {
    const napi_status status = tsfn_.NonBlockingCall(event, call_js);
    if (status != napi_ok) delete event;
  }

  void emit_error(const std::string& code, const std::string& message, const std::string& partial) {
    auto* event = new GenEvent();
    event->type = "error";
    event->request_id = state_->request_id;
    event->code = code;
    event->message = message;
    event->partial_text = partial;
    emit(event);
  }

  void flush_tokens(std::string& pending, int32_t& batch_tokens, bool force) {
    if (batch_tokens == 0) return;
    const size_t n = force ? pending.size() : utf8_complete_len(pending);
    if (n == 0 && !force) return;
    if (n == 0) {
      batch_tokens = 0;
      return;
    }
    auto* event = new GenEvent();
    event->type = "token";
    event->request_id = state_->request_id;
    event->text = pending.substr(0, n);
    event->n = batch_tokens;
    pending.erase(0, n);
    batch_tokens = 0;
    emit(event);
  }

  void finish() {
    lls_generate_end(state_->ctx);
    {
      std::lock_guard<std::mutex> lock(g_gen_mu);
      g_requests.erase(state_->request_id);
    }
    slot_release(state_->slot);
    tsfn_.Release();
  }

  std::shared_ptr<GenState> state_;
  Napi::ThreadSafeFunction tsfn_;
  std::string prompt_;
  lls_gen_params params_{};
  bool reuse_ = false;
  std::string grammar_;
  std::string grammar_prefill_;
};

double number_option(const Napi::Object& obj, const char* name, double fallback) {
  Napi::Value v = obj.Get(name);
  return v.IsNumber() ? v.As<Napi::Number>().DoubleValue() : fallback;
}

int32_t int_option(const Napi::Object& obj, const char* name, int32_t fallback) {
  Napi::Value v = obj.Get(name);
  return v.IsNumber() ? v.As<Napi::Number>().Int32Value() : fallback;
}

bool bool_option(const Napi::Object& obj, const char* name, bool fallback) {
  Napi::Value v = obj.Get(name);
  return v.IsBoolean() ? v.As<Napi::Boolean>().Value() : fallback;
}

// generateStart(slot, prompt, params?, onEvent): requestId. Events are token/done/error objects.
Napi::Value GenerateStart(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 4 || !info[0].IsNumber() || !info[1].IsString() || !info[2].IsObject() || !info[3].IsFunction()) {
    Napi::TypeError::New(env, "generateStart(slot, prompt, params, onEvent)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  const int32_t slot_id = info[0].As<Napi::Number>().Int32Value();
  Slot slot;
  if (!slot_acquire(slot_id, slot)) {
    Napi::Error::New(env, "unknown model slot").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  Napi::Object opts = info[2].As<Napi::Object>();
  lls_gen_params params{};
  params.temperature = static_cast<float>(number_option(opts, "temperature", 0.0));
  params.top_p = static_cast<float>(number_option(opts, "topP", 1.0));
  params.top_k = int_option(opts, "topK", 0);
  params.repeat_penalty = static_cast<float>(number_option(opts, "repeatPenalty", 1.0));
  params.seed = static_cast<uint32_t>(int_option(opts, "seed", 0));
  params.max_tokens = int_option(opts, "maxTokens", 512);
  params.n_threads = int_option(opts, "threads", 0);
  params.n_gpu_layers = 0;
  params.n_threads_batch = int_option(opts, "threadsBatch", 0);
  params.n_batch = static_cast<uint32_t>(int_option(opts, "batch", 0));
  std::string grammar;
  Napi::Value g = opts.Get("grammar");
  if (g.IsString()) grammar = g.As<Napi::String>().Utf8Value();
  std::string grammar_prefill;
  Napi::Value gp = opts.Get("grammarPrefill");
  if (gp.IsString()) grammar_prefill = gp.As<Napi::String>().Utf8Value();
  const bool reuse = bool_option(opts, "reuse", false);

  auto state = std::make_shared<GenState>();
  state->request_id = g_next_request++;
  state->slot = slot_id;
  state->ctx = slot.ctx;
  {
    std::lock_guard<std::mutex> lock(g_gen_mu);
    g_requests[state->request_id] = state;
  }

  Napi::ThreadSafeFunction tsfn = Napi::ThreadSafeFunction::New(
      env, info[3].As<Napi::Function>(), "llama-generate", 0, 1);
  auto job = std::make_shared<GenerateJob>(state, tsfn, info[1].As<Napi::String>().Utf8Value(), params, reuse, grammar, grammar_prefill);
  decode_thread().post([job] { job->Execute(); });
  return Napi::Number::New(env, state->request_id);
}

// generateCancel(requestId): boolean
Napi::Value GenerateCancel(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsNumber()) {
    Napi::TypeError::New(env, "generateCancel(requestId)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  std::shared_ptr<GenState> state;
  {
    std::lock_guard<std::mutex> lock(g_gen_mu);
    auto it = g_requests.find(info[0].As<Napi::Number>().Int32Value());
    if (it == g_requests.end()) return Napi::Boolean::New(env, false);
    state = it->second;
  }
  state->cancel_requested.store(true);
  lls_generate_cancel(state->ctx);
  return Napi::Boolean::New(env, true);
}

}  // namespace

void register_generation(Napi::Env env, Napi::Object exports) {
  // Stop the decode thread before the process tears down the llama contexts it may still be using.
  napi_add_env_cleanup_hook(
      env,
      [](void*) {
        {
          std::lock_guard<std::mutex> lock(g_gen_mu);
          for (auto& entry : g_requests) {
            entry.second->cancel_requested.store(true);
            lls_generate_cancel(entry.second->ctx);
          }
        }
        decode_thread().shutdown();
      },
      nullptr);
  exports.Set("generateStart", Napi::Function::New(env, GenerateStart));
  exports.Set("generateCancel", Napi::Function::New(env, GenerateCancel));
}
