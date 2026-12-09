# SYNTHETIC — llm-host/1 IPC contract tests. Live tests require the built shell, dist/main.js, native output and CAUSERIE_TEST_MODEL.
import json
import os
import queue
import re
import subprocess
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
BRIDGE = ROOT / "tests/contract/llm_host_bridge.mjs"
SHELL = Path(os.environ.get("CAUSERIE_SHELL", ROOT / "shell/build/causerie-linux-x64/causerie"))
MAIN = Path(os.environ.get("CAUSERIE_LLM_HOST_MAIN", ROOT / "engine/llm-host/dist/main.js"))
NATIVE = Path(os.environ.get("CZ_NATIVE_DIR", ROOT / "engine/native/out/linux-x64"))
MODEL = os.environ.get("CAUSERIE_TEST_MODEL")

model_required = pytest.mark.skipif(not MODEL or not Path(MODEL).exists(), reason="set CAUSERIE_TEST_MODEL to a small GGUF")


class Bridge:
    def __init__(self, tmp_path: Path):
        env = {
            **os.environ,
            "CAUSERIE_RUNTIME_DIR": str(tmp_path / "runtime"),
            "APP_DATA_DIR": str(tmp_path / "app-data"),
            "CZ_NATIVE_DIR": str(NATIVE),
            "CAUSERIE_LLM_HOST_TEST_HOOKS": "1",
        }
        (tmp_path / "runtime").mkdir()
        (tmp_path / "app-data").mkdir()
        self.proc = subprocess.Popen(
            ["node", str(BRIDGE), "--shell", str(SHELL), "--main", str(MAIN)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        self.messages: queue.Queue[dict] = queue.Queue()
        self.events: list[dict] = []
        self.next_id = 1
        import threading

        def read_stdout() -> None:
            assert self.proc.stdout is not None
            for line in self.proc.stdout:
                try:
                    self.messages.put(json.loads(line))
                except json.JSONDecodeError as exc:
                    self.messages.put({"type": "bridge-error", "message": f"bad bridge JSON: {exc}: {line!r}"})

        self._thread = threading.Thread(target=read_stdout, daemon=True)
        self._thread.start()

    def close(self) -> None:
        if self.proc.poll() is None:
            try:
                assert self.proc.stdin is not None
                self.proc.stdin.write(json.dumps({"cmd": "close"}) + "\n")
                self.proc.stdin.flush()
                self.proc.wait(5)
            except Exception:
                self.proc.kill()
                self.proc.wait(5)
        if self.proc.stderr is not None:
            self.stderr = self.proc.stderr.read()

    def send(self, method: str, params: dict | None = None) -> int:
        request_id = self.next_id
        self.next_id += 1
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps({"cmd": "send", "message": {"id": request_id, "method": method, "params": params or {}}}) + "\n")
        self.proc.stdin.flush()
        return request_id

    def read(self, timeout: float = 10) -> dict:
        try:
            return self.messages.get(timeout=timeout)
        except queue.Empty as exc:
            raise AssertionError("timed out waiting for llm-host bridge output") from exc

    def wait_for(self, predicate, timeout: float = 10) -> dict:
        end = time.time() + timeout
        seen = []
        while time.time() < end:
            msg = self.read(timeout=max(0.1, end - time.time()))
            seen.append(msg)
            if msg.get("type") == "ipc" and "event" in msg.get("message", {}):
                self.events.append(msg["message"])
            if predicate(msg):
                return msg
        raise AssertionError(f"message not seen; last messages: {seen[-8:]}")

    def reply(self, request_id: int, timeout: float = 10) -> dict:
        msg = self.wait_for(lambda m: m.get("type") == "ipc" and m.get("message", {}).get("id") == request_id, timeout)
        return msg["message"]

    def event(self, name: str | None = None, predicate=lambda m: True, timeout: float = 10) -> dict:
        msg = self.wait_for(
            lambda m: m.get("type") == "ipc"
            and "event" in m.get("message", {})
            and (name is None or m["message"].get("event") == name)
            and predicate(m["message"]),
            timeout,
        )
        return msg["message"]


@pytest.fixture
def bridge(tmp_path):
    if not (BRIDGE.exists() and SHELL.exists() and MAIN.exists() and NATIVE.exists()):
        pytest.skip("build the shell, engine/llm-host dist/main.js and native output first")
    b = Bridge(tmp_path)
    try:
        yield b
    finally:
        b.close()


def assert_error(reply: dict, code: str) -> None:
    assert reply.get("ok") is False, reply
    assert reply["error"]["code"] == code, reply
    assert isinstance(reply["error"].get("message"), str) and reply["error"]["message"]


def test_engine_info_shape_and_heartbeat(bridge):
    reply = bridge.reply(bridge.send("engine.info"))
    assert reply["ok"] is True, reply
    result = reply["result"]
    assert result["version"] == "llm-host/1"
    assert isinstance(result["device"], str)
    assert isinstance(result["devices"], list)
    assert isinstance(result["backends"], list)
    assert isinstance(result["slots"], list)
    heartbeat = bridge.event("heartbeat", timeout=2.5)
    assert heartbeat["params"]["state"] in {"starting", "ready", "restarting", "failed", "stopped"}
    assert isinstance(heartbeat["params"]["busy"], bool)


def test_model_not_found_error(bridge):
    reply = bridge.reply(bridge.send("model.load", {"path": "/definitely/missing.gguf", "contextSize": 512}))
    assert_error(reply, "MODEL_NOT_FOUND")
    reply = bridge.reply(bridge.send("model.meta", {"path": "/definitely/missing.gguf"}))
    assert_error(reply, "MODEL_NOT_FOUND")


@model_required
def test_model_meta_load_generate_snapshot_token_count_and_unload(bridge):
    meta = bridge.reply(bridge.send("model.meta", {"path": MODEL}))
    assert meta["ok"] is True, meta
    assert isinstance(meta["result"], dict) and meta["result"]

    load_id = bridge.send("model.load", {"path": MODEL, "gpuLayers": "auto", "contextSize": 4096})
    load = bridge.reply(load_id, timeout=60)
    assert load["ok"] is True, load
    slot = load["result"]["slot"]
    assert isinstance(slot, int)
    assert load["result"]["contextSize"] == 4096
    assert isinstance(load["result"]["layersTotal"], int) and load["result"]["layersTotal"] > 0
    progress = [e for e in bridge.events if e.get("event") == "model.progress" and e.get("params", {}).get("slot") == slot]
    assert progress and all(0 <= e["params"]["fraction"] <= 1 for e in progress)

    count = bridge.reply(bridge.send("tokens.count", {"slot": slot, "text": "synthetic prompt"}))
    assert count["ok"] is True and isinstance(count["result"]["count"], int) and count["result"]["count"] > 0, count

    request_id = "contract-generate-1"
    start = bridge.reply(
        bridge.send(
            "generate.start",
            {
                "requestId": request_id,
                "slot": slot,
                "key": {"conversationId": "contract", "roleKey": "writer"},
                "messages": [{"role": "user", "content": "Reply with the single word: synthetic"}],
                "params": {"temperature": 0, "maxTokens": 8, "seed": 1},
            },
        )
    )
    assert start["ok"] is True and start["result"] == {"accepted": True}, start

    batches = []
    phases = []
    end = time.time() + 60
    done = None
    while time.time() < end and done is None:
        evt = bridge.event(None, lambda m: m.get("params", {}).get("requestId") == request_id, timeout=max(0.1, end - time.time()))
        if evt["event"] == "token.batch":
            assert isinstance(evt["params"]["text"], str) and isinstance(evt["params"]["n"], int)
            batches.append(evt)
        elif evt["event"] == "phase":
            assert evt["params"]["phase"] in {"plan", "answer"}
            phases.append(evt["params"]["phase"])
        elif evt["event"] == "generate.done":
            done = evt
        elif evt["event"] == "generate.error":
            pytest.fail(f"generation failed: {evt}")
    assert done is not None, "generate.done missing"
    stats = done["params"]["stats"]
    for key in ("promptTokens", "genTokens", "ttftMs", "tokPerSec", "reusedTokens"):
        assert key in stats, stats
    assert batches, "token.batch events missing"
    assert phases, "phase events missing"

    raw_id = "contract-generate-raw"
    raw_start = bridge.reply(
        bridge.send(
            "generate.start",
            {
                "requestId": raw_id,
                "slot": slot,
                "prompt": "User: Reply with the single word synthetic\nAssistant: ",
                "params": {"temperature": 0, "maxTokens": 2, "seed": 1},
            },
        )
    )
    assert raw_start["ok"] is True and raw_start["result"] == {"accepted": True}, raw_start
    bridge.event("generate.done", lambda m: m.get("params", {}).get("requestId") == raw_id, timeout=30)

    key = {"conversationId": "contract", "roleKey": "writer"}
    assert bridge.reply(bridge.send("state.save", {"key": key}))["ok"] is True
    assert bridge.reply(bridge.send("state.drop", {"key": key}))["ok"] is True
    assert bridge.reply(bridge.send("model.unload", {"slot": slot}))["ok"] is True


@model_required
def test_generate_cancel_reports_cancelled(bridge):
    load = bridge.reply(bridge.send("model.load", {"path": MODEL, "gpuLayers": 0, "contextSize": 2048}), timeout=60)
    assert load["ok"] is True, load
    slot = load["result"]["slot"]
    request_id = "contract-cancel"
    start = bridge.reply(
        bridge.send(
            "generate.start",
            {
                "requestId": request_id,
                "slot": slot,
                "messages": [{"role": "user", "content": "Write a long synthetic story about test fixtures."}],
                "params": {"temperature": 0, "maxTokens": 256, "seed": 1},
            },
        )
    )
    assert start["ok"] is True, start
    cancel = bridge.reply(bridge.send("generate.cancel", {"requestId": request_id}))
    assert cancel["ok"] is True and cancel["result"] == {"status": "cancelled"}, cancel
    terminal = bridge.event(
        "generate.error", lambda m: m.get("params", {}).get("requestId") == request_id and m["params"].get("code") == "CANCELLED", timeout=20
    )
    assert isinstance(terminal["params"].get("partialText"), str)
    bridge.reply(bridge.send("model.unload", {"slot": slot}))


@model_required
def test_context_too_large_is_typed_error(bridge):
    load = bridge.reply(bridge.send("model.load", {"path": MODEL, "gpuLayers": 0, "contextSize": 512}), timeout=60)
    assert load["ok"] is True, load
    slot = load["result"]["slot"]
    request_id = "contract-too-large"
    prompt = "synthetic " * 1200
    start_id = bridge.send(
        "generate.start",
        {"requestId": request_id, "slot": slot, "messages": [{"role": "user", "content": prompt}], "params": {"maxTokens": 4}},
    )
    start = bridge.reply(start_id, timeout=20)
    if start.get("ok") is False:
        assert_error(start, "CONTEXT_TOO_LARGE")
    else:
        assert start["result"] == {"accepted": True}
        bridge.event(
            "generate.error",
            lambda m: m.get("params", {}).get("requestId") == request_id and m["params"].get("code") == "CONTEXT_TOO_LARGE",
            timeout=20,
        )
    bridge.reply(bridge.send("model.unload", {"slot": slot}))


@model_required
@pytest.mark.parametrize("code", ("MODEL_LOAD_OOM", "GPU_FAULT"))
def test_model_load_test_faults_are_typed_errors(bridge, code):
    reply = bridge.reply(
        bridge.send("model.load", {"path": MODEL, "gpuLayers": "auto", "contextSize": 512, "_testFault": code}),
        timeout=20,
    )
    assert_error(reply, code)


@model_required
@pytest.mark.parametrize("code", ("KV_FULL", "BUSY", "INTERNAL"))
def test_generation_test_faults_are_typed_errors(bridge, code):
    load = bridge.reply(bridge.send("model.load", {"path": MODEL, "gpuLayers": 0, "contextSize": 2048}), timeout=60)
    assert load["ok"] is True, load
    slot = load["result"]["slot"]
    request_id = f"contract-fault-{code.lower()}"
    start = bridge.reply(
        bridge.send(
            "generate.start",
            {
                "requestId": request_id,
                "slot": slot,
                "messages": [{"role": "user", "content": "synthetic"}],
                "params": {"temperature": 0, "maxTokens": 8},
                "_testFault": code,
            },
        ),
        timeout=20,
    )
    if start.get("ok") is False:
        assert_error(start, code)
    else:
        assert start["result"] == {"accepted": True}
        bridge.event(
            "generate.error",
            lambda m: m.get("params", {}).get("requestId") == request_id and m["params"].get("code") == code,
            timeout=20,
        )
    bridge.reply(bridge.send("model.unload", {"slot": slot}))


def test_contract_surface_is_the_tested_set():
    contract = (ROOT / "engine/contracts/llm-host.md").read_text()
    methods = set(re.findall(r"^\| `(engine\.info|model\.meta|model\.load|model\.unload|generate\.start|generate\.cancel|state\.save` / `state\.drop|tokens\.count)`", contract, re.M))
    expected_methods = {"engine.info", "model.meta", "model.load", "model.unload", "generate.start", "generate.cancel", "state.save` / `state.drop", "tokens.count"}
    assert methods == expected_methods
    for event in ("token.batch", "phase", "generate.done", "generate.error", "model.progress", "heartbeat"):
        assert event in contract
    for code in ("MODEL_NOT_FOUND", "MODEL_LOAD_OOM", "CONTEXT_TOO_LARGE", "GPU_FAULT", "KV_FULL", "CANCELLED", "BUSY", "INTERNAL"):
        assert f"`{code}`" in contract
