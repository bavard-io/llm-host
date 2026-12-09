#include "slots.h"

#include <map>
#include <mutex>

namespace {
std::mutex g_mu;
std::map<int32_t, Slot> g_slots;
std::map<lls_model*, int> g_model_refs;
int32_t g_next_slot = 1;
}  // namespace

bool slot_acquire(int32_t slot, Slot& out) {
  std::lock_guard<std::mutex> lock(g_mu);
  auto it = g_slots.find(slot);
  if (it == g_slots.end()) return false;
  it->second.active++;
  out = it->second;
  return true;
}

void slot_release(int32_t slot) {
  std::lock_guard<std::mutex> lock(g_mu);
  auto it = g_slots.find(slot);
  if (it != g_slots.end() && it->second.active > 0) it->second.active--;
}

bool slot_take(int32_t slot, Slot& out) {
  std::lock_guard<std::mutex> lock(g_mu);
  auto it = g_slots.find(slot);
  if (it == g_slots.end() || it->second.active != 0) return false;
  out = it->second;
  g_slots.erase(it);
  auto ref = g_model_refs.find(out.model);
  if (ref != g_model_refs.end() && --ref->second <= 0) {
    g_model_refs.erase(ref);
    out.last_model_ref = true;
  }
  return true;
}

int32_t slot_insert(lls_model* model, lls_ctx* ctx) {
  std::lock_guard<std::mutex> lock(g_mu);
  const int32_t slot = g_next_slot++;
  g_slots[slot] = Slot{model, ctx, 0, false};
  g_model_refs[model]++;
  return slot;
}
