#pragma once

#include <cstdint>

#include "llama_shim.h"

struct Slot {
  lls_model* model = nullptr;
  lls_ctx* ctx = nullptr;
  int active = 0;
  bool last_model_ref = false;
};

bool slot_acquire(int32_t slot, Slot& out);
void slot_release(int32_t slot);
bool slot_take(int32_t slot, Slot& out);
int32_t slot_insert(lls_model* model, lls_ctx* ctx);
