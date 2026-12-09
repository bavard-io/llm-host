# SYNTHETIC — direct N-API generation checks (T018). Needs native output and CAUSERIE_TEST_MODEL.
import json
import os
from pathlib import Path
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[2]
NATIVE = Path(os.environ.get("CZ_NATIVE_DIR", ROOT / "engine/native/out/linux-x64"))
MODEL = os.environ.get("CAUSERIE_TEST_MODEL")
ADDON = NATIVE / "llama_addon.node"

pytestmark = pytest.mark.skipif(
    not (ADDON.exists() and MODEL and Path(MODEL).exists()),
    reason="build engine/native output and set CAUSERIE_TEST_MODEL to a small GGUF",
)


def test_generation_batches_stats_cancel_reuse_and_grammar():
    schema = {"type": "object", "properties": {"ok": {"type": "boolean"}}, "required": ["ok"]}
    source = f"""
const addon = require({json.dumps(str(ADDON))});
function waitEvent(events, type, id) {{
  return new Promise((resolve, reject) => {{
    const t0 = Date.now();
    const timer = setInterval(() => {{
      const event = events.find(x => x.type === type && x.requestId === id);
      if (event) {{ clearInterval(timer); resolve(event); }}
      else if (Date.now() - t0 > 10000) {{ clearInterval(timer); reject(new Error('timeout ' + type)); }}
    }}, 5);
  }});
}}
function textOf(events, id) {{ return events.filter(e => e.type === 'token' && e.requestId === id).map(e => e.text).join(''); }}
(async () => {{
  addon.init({json.dumps(str(NATIVE))});
  const loaded = await addon.load({json.dumps(MODEL or '')}, 0, 1024);
  const out = {{}};
  try {{
    const rendered = JSON.parse(addon.applyChatTemplate(loaded.slot, JSON.stringify({{messages:[{{role:'user',content:'Say hello in one short sentence.'}}]}})));
    const events1 = [];
    const id1 = addon.generateStart(loaded.slot, rendered.prompt, {{maxTokens: 12, temperature: 0}}, e => events1.push(e));
    const done1 = await waitEvent(events1, 'done', id1);
    out.normal = {{
      text: textOf(events1, id1), stats: done1.stats,
      ordered: events1.findIndex(e => e.type === 'done') > events1.findIndex(e => e.type === 'token'),
      maxBatch: Math.max(...events1.filter(e => e.type === 'token').map(e => e.n)),
    }};

    const events2 = [];
    const id2 = addon.generateStart(loaded.slot, rendered.prompt + ' ', {{maxTokens: 12, temperature: 0, reuse: true}}, e => events2.push(e));
    const done2 = await waitEvent(events2, 'done', id2);
    out.reuse = done2.stats;

    const cancelRendered = JSON.parse(addon.applyChatTemplate(loaded.slot, JSON.stringify({{messages:[{{role:'user',content:'Write a long story about a synthetic robot.'}}]}})));
    const events3 = [];
    const id3 = addon.generateStart(loaded.slot, cancelRendered.prompt, {{maxTokens: 100, temperature: 0}}, e => events3.push(e));
    await waitEvent(events3, 'token', id3);
    out.cancelAccepted = addon.generateCancel(id3);
    const err3 = await waitEvent(events3, 'error', id3);
    out.cancel = {{code: err3.code, partialTextType: typeof err3.partialText}};

    const grammar = addon.grammarFromJsonSchema({json.dumps(json.dumps(schema))});
    const events4 = [];
    const id4 = addon.generateStart(loaded.slot, rendered.prompt, {{maxTokens: 40, temperature: 0, grammar}}, e => events4.push(e));
    await waitEvent(events4, 'done', id4);
    out.grammarText = textOf(events4, id4);
  }} finally {{
    addon.free(loaded.slot);
  }}
  console.log('OUTJ:' + JSON.stringify(out));
}})().catch(e => {{ console.error(e); process.exit(1); }});
"""
    proc = subprocess.run(["node", "-e", source], cwd=ROOT, text=True, capture_output=True, timeout=40)
    assert proc.returncode == 0, proc.stderr[-4000:] + proc.stdout[-1000:]
    markers = [line[5:] for line in proc.stdout.splitlines() if line.startswith("OUTJ:")]
    assert markers, proc.stderr[-4000:] + proc.stdout[-1000:]
    out = json.loads(markers[-1])

    normal = out["normal"]
    assert normal["text"]
    assert normal["ordered"] is True
    assert normal["maxBatch"] <= 32
    stats = normal["stats"]
    assert stats["promptTokens"] > 0
    assert 0 < stats["genTokens"] <= 12
    assert stats["ttftMs"] >= 0
    assert stats["tokPerSec"] > 0
    assert stats["reusedTokens"] == 0

    assert out["reuse"]["reusedTokens"] > 0
    assert out["cancelAccepted"] is True
    assert out["cancel"] == {"code": "CANCELLED", "partialTextType": "string"}
    parsed = json.loads(out["grammarText"])
    assert isinstance(parsed["ok"], bool)
