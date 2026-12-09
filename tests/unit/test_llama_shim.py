# SYNTHETIC — direct ctypes checks for the spec-004 shim ABI (T016). Needs native output and CAUSERIE_TEST_MODEL.
import ctypes
import os
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
NATIVE = Path(os.environ.get("CZ_NATIVE_DIR", ROOT / "engine/native/out/linux-x64"))
MODEL = os.environ.get("CAUSERIE_TEST_MODEL")
pytestmark = pytest.mark.skipif(
    not ((NATIVE / "libllama_shim.so").exists() and MODEL and Path(MODEL).exists()),
    reason="build engine/native output and set CAUSERIE_TEST_MODEL to a small GGUF",
)


class CtxParams(ctypes.Structure):
    _fields_ = [
        ("n_ctx", ctypes.c_uint32),
        ("n_threads", ctypes.c_int32),
        ("n_threads_batch", ctypes.c_int32),
        ("n_batch", ctypes.c_uint32),
    ]


class GenParams(ctypes.Structure):
    _fields_ = [
        ("temperature", ctypes.c_float),
        ("top_p", ctypes.c_float),
        ("top_k", ctypes.c_int32),
        ("repeat_penalty", ctypes.c_float),
        ("seed", ctypes.c_uint32),
        ("max_tokens", ctypes.c_int32),
        ("n_threads", ctypes.c_int32),
        ("n_gpu_layers", ctypes.c_int32),
        ("n_threads_batch", ctypes.c_int32),
        ("n_batch", ctypes.c_uint32),
        ("grammar", ctypes.c_char_p),
        ("grammar_prefill", ctypes.c_char_p),
    ]


@pytest.fixture(scope="module")
def shim():
    lib = ctypes.CDLL(str(NATIVE / "libllama_shim.so"))
    lib.lls_backend_init(ctypes.c_char_p(str(NATIVE).encode()))
    lib.lls_model_load3.restype = ctypes.c_void_p
    lib.lls_model_load3.argtypes = [ctypes.c_char_p, ctypes.c_int32, ctypes.c_uint32, ctypes.POINTER(ctypes.c_char_p)]
    lib.lls_ctx_create_ex2.restype = ctypes.c_void_p
    lib.lls_ctx_create_ex2.argtypes = [ctypes.c_void_p, ctypes.POINTER(CtxParams), ctypes.POINTER(ctypes.c_char_p)]
    lib.lls_generate_begin.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(GenParams), ctypes.POINTER(ctypes.c_char_p)]
    lib.lls_step.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
    lib.lls_ctx_size.argtypes = [ctypes.c_void_p]
    lib.lls_generate_cancel.argtypes = [ctypes.c_void_p]
    lib.lls_generate_end.argtypes = [ctypes.c_void_p]
    lib.lls_ctx_free.argtypes = [ctypes.c_void_p]
    lib.lls_model_free.argtypes = [ctypes.c_void_p]
    return lib


def test_ex2_threads_batch_multiple_contexts_and_step_cancel(shim):
    err = ctypes.c_char_p()
    model = shim.lls_model_load3(str(MODEL).encode(), 0, 1, ctypes.byref(err))
    assert model, err.value
    try:
        cp = CtxParams(1024, 2, 2, 16)
        ctx1 = shim.lls_ctx_create_ex2(model, ctypes.byref(cp), ctypes.byref(err))
        ctx2 = shim.lls_ctx_create_ex2(model, ctypes.byref(cp), ctypes.byref(err))
        assert ctx1 and ctx2, err.value
        assert shim.lls_ctx_size(ctx1) == shim.lls_ctx_size(ctx2) == 1024
        try:
            gp = GenParams(0.0, 1.0, 0, 1.0, 42, 4, 2, 0, 2, 8, None, None)
            prompt = b"synthetic chunking prompt " * 24
            assert shim.lls_generate_begin(ctx1, prompt, ctypes.byref(gp), ctypes.byref(err)) == 0, err.value
            assert shim.lls_generate_begin(ctx2, b"another synthetic context", ctypes.byref(gp), ctypes.byref(err)) == 0, err.value
            shim.lls_generate_cancel(ctx1)
            buf = ctypes.create_string_buffer(64)
            out_len = ctypes.c_size_t()
            assert shim.lls_step(ctx1, buf, len(buf), ctypes.byref(out_len)) == -2
        finally:
            shim.lls_generate_end(ctx1)
            shim.lls_generate_end(ctx2)
            shim.lls_ctx_free(ctx1)
            shim.lls_ctx_free(ctx2)
    finally:
        shim.lls_model_free(model)
