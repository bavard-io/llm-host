#include "addon_util.h"

#include "chat.h"
#include "json.h"

#include <stdexcept>
#include <string>

using json = common_json;

namespace {

bool json_bool(const json & obj, const char * key, bool fallback) {
    if (!obj.contains(key)) return fallback;
    const auto & v = obj.at(key);
    if (!v.is_boolean()) throw std::invalid_argument(std::string(key) + " must be a boolean");
    return v.get<bool>();
}

}  // namespace

// Input is one JSON object: {messages, addGenerationPrompt?, useJinja?, grammar?, jsonSchema?, tools?, toolChoice?}.
// Output is JSON: {prompt, grammar, grammarLazy, generationPrompt, additionalStops}.
std::string apply_chat_template_json(llama_model * model, const std::string & request_json) {
    if (model == nullptr) throw std::invalid_argument("model is null");
    const json req = json::parse(request_json);
    if (!req.is_object()) throw std::invalid_argument("chat template request must be an object");
    if (!req.contains("messages")) throw std::invalid_argument("chat template request needs messages");

    common_chat_templates_inputs inputs;
    inputs.messages              = common_chat_msgs_parse_oaicompat(req.at("messages"));
    inputs.add_generation_prompt = json_bool(req, "addGenerationPrompt", true);
    inputs.use_jinja             = json_bool(req, "useJinja", true);
    inputs.parallel_tool_calls   = json_bool(req, "parallelToolCalls", false);
    inputs.grammar               = req.value("grammar", "");
    if (req.contains("jsonSchema") && !req.at("jsonSchema").is_null()) {
        inputs.json_schema = req.at("jsonSchema").dump();
    }
    if (req.contains("tools")) inputs.tools = common_chat_tools_parse_oaicompat(req.at("tools"));
    if (req.contains("toolChoice") && req.at("toolChoice").is_string()) {
        inputs.tool_choice = common_chat_tool_choice_parse_oaicompat(req.at("toolChoice").get<std::string>());
    }

    const std::string override_src = req.value("templateOverride", "");
    auto tmpls = common_chat_templates_init(model, override_src);
    const common_chat_params params = common_chat_templates_apply(tmpls.get(), inputs);
    json stops = json::array();
    for (const auto & stop : params.additional_stops) stops.push_back(stop);

    json out = json::object();
    out["prompt"] = params.prompt.str();
    out["grammar"] = params.grammar;
    out["grammarLazy"] = params.grammar_lazy;
    out["generationPrompt"] = params.generation_prompt;
    out["additionalStops"] = stops;
    out["templateSource"] = common_chat_templates_source(tmpls.get());
    out["hasExplicitTemplate"] = common_chat_templates_was_explicit(tmpls.get());
    return out.dump();
}
