# SYNTHETIC — direct N-API checks for grammar/template helpers (T017). Needs native output; template test needs CAUSERIE_TEST_MODEL.
import json
import os
from pathlib import Path
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[2]
NATIVE = Path(os.environ.get("CZ_NATIVE_DIR", ROOT / "engine/native/out/linux-x64"))
MODEL = os.environ.get("CAUSERIE_TEST_MODEL")
ADDON = NATIVE / "llama_addon.node"

pytestmark = pytest.mark.skipif(not ADDON.exists(), reason="build engine/native output first")

SCHEMA = {
    "type": "object",
    "properties": {"answer": {"type": "string"}, "count": {"type": "integer"}},
    "required": ["answer", "count"],
}


def run_node(source: str) -> dict:
    proc = subprocess.run(["node", "-e", source], cwd=ROOT, text=True, capture_output=True, timeout=30)
    assert proc.returncode == 0, proc.stderr[-4000:] + proc.stdout[-1000:]
    markers = [line[5:] for line in proc.stdout.splitlines() if line.startswith("OUTJ:")]
    assert markers, proc.stderr[-4000:] + proc.stdout[-1000:]
    return json.loads(markers[-1])


def test_grammar_from_json_schema():
    source = f"""
const addon = require({json.dumps(str(ADDON))});
const grammar = addon.grammarFromJsonSchema({json.dumps(json.dumps(SCHEMA))});
console.log('OUTJ:' + JSON.stringify({{root: grammar.includes('root ::='), answer: grammar.includes('answer'), count: grammar.includes('count')}}));
"""
    out = run_node(source)
    assert out == {"root": True, "answer": True, "count": True}


@pytest.mark.skipif(not (MODEL and Path(MODEL).exists()), reason="set CAUSERIE_TEST_MODEL to a small GGUF")
def test_apply_jinja_chat_template_and_schema_grammar():
    request = {
        "messages": [{"role": "user", "content": "Hello synthetic"}],
        "jsonSchema": SCHEMA,
    }
    source = f"""
const addon = require({json.dumps(str(ADDON))});
(async () => {{
  addon.init({json.dumps(str(NATIVE))});
  const loaded = await addon.load({json.dumps(MODEL or '')}, 0, 1024);
  try {{
    const rendered = JSON.parse(addon.applyChatTemplate(loaded.slot, {json.dumps(json.dumps(request))}));
    console.log('OUTJ:' + JSON.stringify(rendered));
  }} finally {{ addon.free(loaded.slot); }}
}})().catch(e => {{ console.error(e); process.exit(1); }});
"""
    out = run_node(source)
    assert "Hello synthetic" in out["prompt"]
    assert "assistant" in out["prompt"]
    assert "answer" in out["grammar"]
    assert out["hasExplicitTemplate"] is True
