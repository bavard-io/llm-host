#include "addon_util.h"

#include "json-schema-to-grammar.h"
#include "json.h"

std::string grammar_from_json_schema(const std::string & schema_json) {
    return json_schema_to_grammar(common_json::parse(schema_json), /* force_gbnf */ true);
}
