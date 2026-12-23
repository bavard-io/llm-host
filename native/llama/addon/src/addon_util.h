#pragma once

#include <string>

namespace Napi { class Env; class Object; }

struct llama_model;

std::string grammar_from_json_schema(const std::string & schema_json);
std::string apply_chat_template_json(llama_model * model, const std::string & request_json);

void register_generation(Napi::Env env, Napi::Object exports);
