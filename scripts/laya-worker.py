"""Offline Laya worker (ONNX Runtime primary, PyTorch CUDA/MPS GPU fallback). NDJSON on stdio."""
import argparse
from contextlib import redirect_stdout, redirect_stderr
import gc
import hashlib
import json
import os
from pathlib import Path
import sys

MODEL_VERSION = "pugport-laya-v4"
MODEL_SHA256 = "4445f9401b321a94ebc3614d231847dc08beaa0c9ccc3fded8dc39f90e8bb4b9"
V6_MODEL_VERSION = "pugport-laya-v6"
V6_MODEL_SHA256 = "a8d2094d9ea54f1a124c65f741826782d2eb97570a0c69d71c84476e709204d0"
V6_ONNX_FP32_MANIFEST_SHA256 = "3168980571da2fceb2b0aaeb520b6a8c8160552bd713277633b7c87e48c2a4e1"
# Populated with verified checkpoints only; untrusted weight digests are always refused.
KNOWN_MODELS = {
    MODEL_SHA256: MODEL_VERSION,
    V6_MODEL_SHA256: V6_MODEL_VERSION,
}
# Pin exact verified ONNX bundle manifest.json digests so a tampered ONNX graph cannot self-attest.
KNOWN_ONNX_MANIFESTS = {
    V6_ONNX_FP32_MANIFEST_SHA256: (V6_MODEL_VERSION, V6_MODEL_SHA256),
}
MAX_INPUT = 64 * 1024
MAX_OUTPUT = 256 * 1024
CHOICES = {
    "task_type": ["conversation", "coding", "research", "writing", "translation", "data_analysis", "media", "automation", "mixed", "unclear"],
    "difficulty": ["simple", "standard", "complex", "unclear"],
    "web_search": ["yes", "no", "unclear"],
    "input_modality": ["text", "image", "audio", "video", "mixed", "unclear"],
    "document_read": ["yes", "no", "unclear"],
    "media_output": ["none", "image_create", "image_edit", "speech", "music", "video_generate", "video_render", "mixed", "unclear"],
    "project_access": ["none", "read", "write", "unclear"],
    "run_commands": ["yes", "no", "unclear"],
    "browser_use": ["yes", "no", "unclear"],
    "executor_intent": ["none", "assign", "exclude", "reassign", "mention_only", "unclear"],
}
OPTIONAL_CHOICES = {
    "orchestration": ["direct", "single_agent", "swarm"],
    "schedule_intent": ["none", "once", "recurring"],
}
PROVIDER_DEVICES = {
    "CoreMLExecutionProvider": "onnx:coreml",
    "DmlExecutionProvider": "onnx:dml",
    "CUDAExecutionProvider": "onnx:cuda",
    "CPUExecutionProvider": "onnx:cpu",
}
PROVIDER_ALIASES = {
    "coreml": "CoreMLExecutionProvider",
    "dml": "DmlExecutionProvider",
    "directml": "DmlExecutionProvider",
    "cuda": "CUDAExecutionProvider",
    "cpu": "CPUExecutionProvider",
}

for key, value in {
    "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "USE_TF": "0",
    "HF_HUB_DISABLE_TELEMETRY": "1", "TOKENIZERS_PARALLELISM": "false",
    "OMP_NUM_THREADS": "2", "MKL_NUM_THREADS": "2",
}.items():
    os.environ[key] = value


def emit(message):
    line = json.dumps(message, ensure_ascii=False, allow_nan=False).encode("utf-8") + b"\n"
    if len(line) > MAX_OUTPUT:
        raise ValueError("output_too_large")
    sys.stdout.buffer.write(line)
    sys.stdout.buffer.flush()


def valid_text(value, maximum):
    return isinstance(value, str) and len(value) <= maximum


def valid_state(state):
    if not isinstance(state, dict) or set(state) != {"message", "recent_context", "reference_text", "attachments", "candidate_executors"}:
        return False
    if any(not valid_text(state.get(key), 32768) for key in ["message", "recent_context", "reference_text"]):
        return False
    attachments = state["attachments"]
    executors = state["candidate_executors"]
    return (
        isinstance(attachments, list) and len(attachments) <= 32
        and all(isinstance(item, dict) and set(item) <= {"kind", "name", "mime_type"}
                and valid_text(item.get("kind"), 64) and valid_text(item.get("name"), 512)
                and ("mime_type" not in item or valid_text(item["mime_type"], 256)) for item in attachments)
        and isinstance(executors, list) and len(executors) <= 32
        and all(valid_text(item, 128) for item in executors)
    )


def validate_questions(questions):
    """Validate required 10 core heads plus any optional v6 heads."""
    if not isinstance(questions, dict):
        raise ValueError("invalid_questions")
    keys = set(questions)
    allowed = set(CHOICES) | set(OPTIONAL_CHOICES)
    if not set(CHOICES) <= keys or not keys <= allowed:
        raise ValueError("invalid_questions")
    all_specs = dict(CHOICES, **OPTIONAL_CHOICES)
    for key in keys:
        choices = all_specs[key]
        question = questions[key]
        if (not isinstance(question, dict) or question.get("type") != "choice"
                or not isinstance(question.get("criteria"), dict)
                or set(question["criteria"]) != set(choices)):
            raise ValueError("invalid_questions")
    return questions


def load_questions(checkpoint, model_version=MODEL_VERSION):
    """Load questions_v6.json only for verified v6 checkpoints; v4 always uses 10-head questions.json."""
    question_file = checkpoint / "questions_v6.json" if model_version == V6_MODEL_VERSION else checkpoint / "questions.json"
    if not question_file.is_file():
        question_file = checkpoint / "questions.json"
    if question_file.stat().st_size > MAX_INPUT:
        raise ValueError("questions_too_large")
    return validate_questions(json.loads(question_file.read_text(encoding="utf-8")))


def file_sha256(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def verify_onnx_manifest(checkpoint, known_manifests=None):
    """Verify pinned ONNX manifest digest and every payload file digest before loading."""
    manifests = KNOWN_ONNX_MANIFESTS if known_manifests is None else known_manifests
    manifest_path = checkpoint / "manifest.json"
    if not manifest_path.is_file() or manifest_path.stat().st_size > 4 * MAX_INPUT:
        raise ValueError("invalid_onnx_manifest")
    manifest_sha = file_sha256(manifest_path)
    if manifest_sha not in manifests:
        raise ValueError("unknown_onnx_manifest_sha256")
    expected_version, expected_source_sha = manifests[manifest_sha]
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    source_sha = manifest.get("source_model_sha256")
    if source_sha != expected_source_sha:
        raise ValueError("unknown_model_sha256")
    if manifest.get("model_version") != expected_version:
        raise ValueError("model_version_mismatch")
    files = manifest.get("files")
    if not isinstance(files, dict) or not {"laya.onnx", "questions.json", "rl_agent_config.json"} <= set(files):
        raise ValueError("invalid_onnx_manifest")
    root = checkpoint.resolve(strict=True)
    actual_files = {
        path.relative_to(root).as_posix(): path
        for path in root.rglob("*")
        if path.is_file() and path.name != "manifest.json"
    }
    if set(actual_files) != set(files):
        raise ValueError("onnx_manifest_inventory_mismatch")
    for rel, path in actual_files.items():
        resolved = path.resolve(strict=True)
        if not resolved.is_relative_to(root):
            raise ValueError("unsafe_onnx_path")
        meta = files[rel]
        if (not isinstance(meta, dict) or meta.get("bytes") != resolved.stat().st_size
                or meta.get("sha256") != file_sha256(resolved)):
            raise ValueError("onnx_payload_digest_mismatch")
    return expected_version, expected_source_sha, manifest


def select_onnx_providers(available_providers, platform_name=None, requested=None):
    """Choose OS-appropriate ONNX Runtime providers with safe CPU fallback."""
    plat = sys.platform if platform_name is None else platform_name
    avail = [p for p in available_providers if p in PROVIDER_DEVICES]
    if not avail:
        raise RuntimeError("onnx_provider_unavailable")
    req = (requested or os.environ.get("LAYA_ONNX_PROVIDER", "")).strip().lower()
    if req:
        mapped = PROVIDER_ALIASES.get(req)
        if mapped and mapped in avail:
            chain = [mapped]
            if mapped != "CPUExecutionProvider" and "CPUExecutionProvider" in avail:
                chain.append("CPUExecutionProvider")
            return chain
        raise RuntimeError("requested_onnx_provider_unavailable")
    if plat == "darwin":
        # Empirical Apple Silicon benchmark (M5 Ultra): CPUExecutionProvider runs dynamic-shape
        # mmBERT 2.6x-7x faster than CoreML NeuralNetwork (and CoreML MLProgram fails init on
        # dynamic axes). CoreML remains explicitly selectable via --provider coreml / LAYA_ONNX_PROVIDER.
        preferred = ["CPUExecutionProvider"]
    elif plat.startswith("win"):
        preferred = ["DmlExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"]
    else:
        preferred = ["CUDAExecutionProvider", "CPUExecutionProvider"]
    selected = [provider for provider in preferred if provider in avail]
    return selected or ["CPUExecutionProvider"]


def onnx_device_label(active_providers):
    for provider in active_providers:
        if provider in PROVIDER_DEVICES:
            return PROVIDER_DEVICES[provider]
    return "onnx:cpu"


def pack_state(state, tokenizer, budget):
    """Keep both ends of the request and budget all fields before Laya's prefix clamp."""
    def encode(text):
        return tokenizer(text.replace(tokenizer.mask_token, " "),
                         add_special_tokens=False, truncation=False)["input_ids"]

    def size(value):
        return len(encode(json.dumps(value, ensure_ascii=False)))

    original_size = size(state)
    packed = dict(state)
    changed = set()
    packed_size = original_size
    if packed_size > budget:
        # The current instruction gets most room; context and metadata still get a share.
        weights = {"message": 6, "recent_context": 1, "reference_text": 2,
                   "attachments": 2, "candidate_executors": 1}
        text_keys = {"message", "recent_context", "reference_text"}
        text_ids = {}
        limits = {}
        field_sizes = {key: size(value) if value else 0 for key, value in packed.items()}
        while packed_size > budget:
            candidates = [key for key, value in packed.items() if value]
            if not candidates:
                raise ValueError("state_budget_too_small")
            key = max(candidates, key=lambda name: field_sizes[name] / weights[name])
            if key in text_keys:
                if key not in text_ids:
                    ids = text_ids[key] = encode(state[key])
                    limits[key] = len(ids)
                limit = limits[key] = max(0, limits[key] // 2)
                ids = text_ids[key]
                if limit < 16:
                    packed[key] = ""
                elif key == "recent_context":
                    packed[key] = tokenizer.decode(ids[-limit:], clean_up_tokenization_spaces=False)
                else:
                    head = limit // 3
                    packed[key] = (tokenizer.decode(ids[:head], clean_up_tokenization_spaces=False)
                                   + "\n[... omitted ...]\n"
                                   + tokenizer.decode(ids[-(limit - head):], clean_up_tokenization_spaces=False))
            else:
                packed[key] = packed[key][:len(packed[key]) // 2]
            field_sizes[key] = size(packed[key]) if packed[key] else 0
            changed.add(key)
            packed_size = size(packed)
    return packed, {
        "input_compacted": bool(changed),
        "original_state_tokens": original_size,
        "packed_state_tokens": packed_size,
        "state_token_budget": budget,
        "compacted_fields": sorted(changed),
    }


def _onnx_thread_count():
    default = min(8, max(2, (os.cpu_count() or 4) // 2))
    raw = os.environ.get("LAYA_ONNX_THREADS", "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError("invalid_onnx_threads") from exc
    if value < 1 or value > 32:
        raise ValueError("invalid_onnx_threads")
    return value


def _create_onnx_session(ort, onnx_path, options, providers):
    """Create an ORT session with safe fallback to CPU if an accelerated provider fails init."""
    try:
        return ort.InferenceSession(str(onnx_path), sess_options=options, providers=providers)
    except Exception:
        if "CPUExecutionProvider" in providers and providers != ["CPUExecutionProvider"]:
            return ort.InferenceSession(str(onnx_path), sess_options=options, providers=["CPUExecutionProvider"])
        raise


def _load_onnx_agent(checkpoint, questions=None, provider_override=None):
    import onnxruntime as ort
    from laya.common import state_room
    from laya.onnx_agent import ONNXAgent

    model_version, model_sha256, _manifest = verify_onnx_manifest(checkpoint)
    resolved_questions = load_questions(checkpoint, model_version) if questions is None else questions
    onnx_path = checkpoint / "laya.onnx"
    providers = select_onnx_providers(ort.get_available_providers(), requested=provider_override)
    options = ort.SessionOptions()
    options.intra_op_num_threads = _onnx_thread_count()
    options.inter_op_num_threads = 1
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    options.add_session_config_entry("session.inter_op.allow_spinning", "0")

    # Construct the configured InferenceSession once inside ONNXAgent instead of loading the 1.3 GB graph twice.
    orig_session_cls = ort.InferenceSession
    def _configured_session(path, **_ignored):
        ort.InferenceSession = orig_session_cls
        return _create_onnx_session(ort, path, options, providers)

    ort.InferenceSession = _configured_session
    try:
        agent = ONNXAgent(str(checkpoint), onnx_path=str(onnx_path))
    finally:
        ort.InferenceSession = orig_session_cls
    device = onnx_device_label(agent.session.get_providers())
    state_budget = min(state_room(agent.tok, agent._to_internal(question),
                                  agent.cfg.get("max_len", 512),
                                  agent.cfg.get("head_max_len", 192))
                       for question in resolved_questions.values())
    agent.predict({"message": "Hello.", "recent_context": "", "reference_text": "",
                   "attachments": [], "candidate_executors": []}, resolved_questions)
    return agent, resolved_questions, state_budget, model_version, model_sha256, device, lambda: None


def _mps_available(torch):
    backends = getattr(torch, "backends", None)
    mps = getattr(backends, "mps", None)
    return bool(mps is not None and callable(getattr(mps, "is_available", None)) and mps.is_available())


def _load_cuda_agent(checkpoint, questions=None):
    """Load PyTorch GPU fallback (CUDA on NVIDIA, MPS FP32 on Apple Silicon)."""
    import torch
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    if torch.cuda.is_available():
        target = "cuda"
        sync = torch.cuda.synchronize
    elif _mps_available(torch):
        target = "mps"
        sync = torch.mps.synchronize
    else:
        return None
    weights_path = checkpoint / "model.safetensors"
    if weights_path.is_file():
        model_sha256 = file_sha256(weights_path)
        if model_sha256 not in KNOWN_MODELS:
            raise ValueError("unknown_model_sha256")
        model_version = KNOWN_MODELS[model_sha256]
    else:
        # Delegate missing-file refusal to laya.load's expected_sha256 guard (preserves stubbed tests).
        model_sha256 = MODEL_SHA256
        model_version = MODEL_VERSION
    resolved_questions = load_questions(checkpoint, model_version) if questions is None else questions
    proof = torch.tensor([1.0, 2.0, 3.0], device=target)
    if proof.device.type != target or proof.sum().item() != 6.0:
        raise RuntimeError(f"{target}_verification_failed")
    sync()
    import laya
    with torch.device(target):
        agent = laya.load(str(checkpoint), device=target, compile=False,
                          expected_sha256={"model.safetensors": model_sha256})
    if agent.device.type != target:
        raise RuntimeError(f"{target}_verification_failed")
    if target == "mps":
        # Apple Silicon MPS runs Task Router in FP32 to match reference predictions (38.8ms p50 short).
        agent.model.float()
        agent.amp_enabled = False
        agent.dtype = torch.float32
    from laya.common import state_room
    state_budget = min(state_room(agent.tok, agent._to_internal(question),
                                  agent.cfg.get("max_len", 512),
                                  agent.cfg.get("head_max_len", 192))
                       for question in resolved_questions.values())
    with torch.inference_mode():
        agent.predict({"message": "Hello.", "recent_context": "", "reference_text": "",
                       "attachments": [], "candidate_executors": []}, resolved_questions)
    sync()
    return agent, resolved_questions, state_budget, model_version, model_sha256, str(agent.device), sync


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkpoint", required=True)
    parser.add_argument("--backend", choices=("auto", "onnx", "cuda"), default="auto")
    parser.add_argument("--provider", default=None, help="Optional ONNX provider override (coreml|dml|cuda|cpu)")
    args = parser.parse_args()
    checkpoint = Path(args.checkpoint).resolve(strict=True)
    use_onnx = args.backend == "onnx" or (args.backend == "auto" and (checkpoint / "laya.onnx").is_file())

    # Dependency output is fully redacted; only the bounded protocol reaches the parent.
    with open(os.devnull, "w", encoding="utf-8") as quiet, redirect_stdout(quiet), redirect_stderr(quiet):
        if use_onnx:
            loaded = _load_onnx_agent(checkpoint, provider_override=args.provider)
            inference_ctx = None
        else:
            loaded = _load_cuda_agent(checkpoint)
            if loaded is not None:
                import torch
                inference_ctx = torch.inference_mode
            else:
                inference_ctx = None

    if loaded is None:
        emit({"type": "unsupported", "reason": "cuda_unavailable"})
        return
    agent, questions, state_budget, model_version, model_sha256, device, sync = loaded
    emit({"type": "ready", "modelVersion": model_version, "modelSha256": model_sha256, "device": device})

    while True:
        line = sys.stdin.buffer.readline(MAX_INPUT + 1)
        if not line:
            return
        if len(line) > MAX_INPUT or not line.endswith(b"\n"):
            raise ValueError("input_too_large")
        request = json.loads(line)
        if not isinstance(request, dict) or set(request) != {"type", "id", "state"} or request["type"] != "predict" or not valid_text(request["id"], 64) or not request["id"] or not valid_state(request["state"]):
            raise ValueError("invalid_request")
        with open(os.devnull, "w", encoding="utf-8") as quiet, redirect_stdout(quiet), redirect_stderr(quiet):
            state, packing = pack_state(request["state"], agent.tok, state_budget)
            if inference_ctx is not None:
                with inference_ctx():
                    raw = agent.predict(state, questions)
                    sync()
            else:
                raw = agent.predict(state, questions)
                sync()
            raw.setdefault("usage", {}).update(packing)
        emit({"type": "result", "id": request["id"], "raw": raw})


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Exception text can include input data or paths. Never put it in the protocol/log.
        emit({"type": "error", "reason": "worker_failed"})
        sys.exit(1)
