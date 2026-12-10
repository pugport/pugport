"""Token budgeting checks without loading model weights or requiring CUDA."""
import importlib.util
import json
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location(
    "laya_worker", Path(__file__).resolve().parents[1] / "scripts" / "laya-worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class CharacterTokenizer:
    mask_token = "[MASK]"

    def __call__(self, text, *, add_special_tokens, truncation):
        assert add_special_tokens is False
        assert truncation is False
        return {"input_ids": list(map(ord, text))}

    def decode(self, ids, *, clean_up_tokenization_spaces):
        assert clean_up_tokenization_spaces is False
        return "".join(map(chr, ids))


def state(message="Hello"):
    return {"message": message, "recent_context": "", "reference_text": "",
            "attachments": [], "candidate_executors": []}


class PackingTest(unittest.TestCase):
    def test_short_input_is_unchanged(self):
        original = state("只需要解释概念，不要修改代码。")
        packed, usage = worker.pack_state(original, CharacterTokenizer(), 874)
        self.assertEqual(original, packed)
        self.assertFalse(usage["input_compacted"])
        self.assertEqual(usage["original_state_tokens"], usage["packed_state_tokens"])

    def test_long_background_keeps_final_question_and_small_metadata(self):
        question = "Can we train a model for this, and which training and serving hardware is needed?"
        original = state("Only investigate, do not change files. " + "Business process background. " * 150 + question)
        original["recent_context"] = "We are comparing a model with deterministic rules."
        original["attachments"] = [{"kind": "image", "name": "diagram.png"}]
        original["candidate_executors"] = ["Muse", "Claude"]
        packed, usage = worker.pack_state(original, CharacterTokenizer(), 874)
        self.assertTrue(packed["message"].startswith("Only investigate, do not change files."))
        self.assertTrue(packed["message"].endswith(question))
        self.assertEqual(original["attachments"], packed["attachments"])
        self.assertEqual(original["candidate_executors"], packed["candidate_executors"])
        self.assertGreater(usage["original_state_tokens"], 874)
        self.assertLessEqual(usage["packed_state_tokens"], 874)
        self.assertTrue(usage["input_compacted"])
        self.assertIn("message", usage["compacted_fields"])
        self.assertNotIn("omitted", original["message"])

    def test_large_context_references_and_metadata_are_bounded_and_reported(self):
        original = state("Explain the attached files.")
        original["recent_context"] = "old context " * 1000 + "Newest relevant context."
        original["reference_text"] = "Reference " * 1000
        original["attachments"] = [{"kind": "image", "name": "a" * 512} for _ in range(32)]
        original["candidate_executors"] = ["A" * 128 for _ in range(32)]
        before = json.dumps(original)
        packed, usage = worker.pack_state(original, CharacterTokenizer(), 874)
        self.assertEqual(set(original), set(packed))
        self.assertEqual(packed["message"], original["message"])
        self.assertLessEqual(usage["packed_state_tokens"], 874)
        self.assertTrue(packed["recent_context"].endswith("Newest relevant context."))
        self.assertIn("attachments", usage["compacted_fields"])
        self.assertIn("candidate_executors", usage["compacted_fields"])
        self.assertEqual(before, json.dumps(original))

    def test_impossible_budget_does_not_silently_drop_schema(self):
        with self.assertRaisesRegex(ValueError, "state_budget_too_small"):
            worker.pack_state(state("Hi"), CharacterTokenizer(), 1)

    def test_metadata_pressure_keeps_a_short_request_tail(self):
        question = "Only compare the costs; do not buy anything."
        original = state(question)
        original["attachments"] = [{"kind": "image", "name": "图" * 512} for _ in range(32)]
        original["candidate_executors"] = ["代理" * 64 for _ in range(32)]
        packed, usage = worker.pack_state(original, CharacterTokenizer(), 874)
        self.assertEqual(packed["message"], question)
        self.assertTrue(usage["input_compacted"])
        self.assertLessEqual(usage["packed_state_tokens"], 874)
        self.assertTrue(worker.valid_state(packed))

    def test_empty_request_with_only_metadata_remains_a_valid_state(self):
        original = state("")
        original["attachments"] = [{"kind": "image", "name": "图" * 512} for _ in range(32)]
        packed, usage = worker.pack_state(original, CharacterTokenizer(), 874)
        self.assertEqual(packed["message"], "")
        self.assertTrue(worker.valid_state(packed))
        self.assertTrue(usage["input_compacted"])
        self.assertLessEqual(usage["packed_state_tokens"], 874)

    def test_short_input_fast_path_calls_tokenizer_once(self):
        calls = 0

        class CountingTokenizer(CharacterTokenizer):
            def __call__(self, text, *, add_special_tokens, truncation):
                nonlocal calls
                calls += 1
                return super().__call__(text, add_special_tokens=add_special_tokens, truncation=truncation)

        original = state("Explain this error briefly.")
        packed, usage = worker.pack_state(original, CountingTokenizer(), 874)
        self.assertEqual(packed, original)
        self.assertFalse(usage["input_compacted"])
        self.assertEqual(calls, 1)


class OnnxAndSchemaTest(unittest.TestCase):
    def test_select_onnx_providers_by_platform_and_override(self):
        # macOS defaults to CPUExecutionProvider (empirically 2.6x-7x faster than CoreML on dynamic-shape mmBERT).
        self.assertEqual(
            worker.select_onnx_providers(["CoreMLExecutionProvider", "CPUExecutionProvider"], platform_name="darwin"),
            ["CPUExecutionProvider"],
        )
        self.assertEqual(
            worker.select_onnx_providers(["CoreMLExecutionProvider", "CPUExecutionProvider"], platform_name="darwin", requested="coreml"),
            ["CoreMLExecutionProvider", "CPUExecutionProvider"],
        )
        self.assertEqual(
            worker.select_onnx_providers(["CPUExecutionProvider"], platform_name="darwin"),
            ["CPUExecutionProvider"],
        )
        self.assertEqual(
            worker.select_onnx_providers(
                ["DmlExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"], platform_name="win32"
            ),
            ["DmlExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"],
        )
        self.assertEqual(
            worker.select_onnx_providers(["CoreMLExecutionProvider", "CPUExecutionProvider"], platform_name="darwin", requested="cpu"),
            ["CPUExecutionProvider"],
        )
        with self.assertRaises(RuntimeError):
            worker.select_onnx_providers(["CPUExecutionProvider"], platform_name="darwin", requested="coreml")

    def test_create_onnx_session_falls_back_to_cpu_on_provider_init_error(self):
        calls = []

        class FakeOrt:
            def InferenceSession(self, path, sess_options=None, providers=None):
                calls.append(list(providers))
                if providers != ["CPUExecutionProvider"]:
                    raise RuntimeError("accelerated provider init failed")
                return "cpu-session"

        session = worker._create_onnx_session(
            FakeOrt(), Path("laya.onnx"), object(), ["CoreMLExecutionProvider", "CPUExecutionProvider"]
        )
        self.assertEqual(session, "cpu-session")
        self.assertEqual(
            calls,
            [["CoreMLExecutionProvider", "CPUExecutionProvider"], ["CPUExecutionProvider"]],
        )

    def test_validate_questions_accepts_core10_and_optional_v6_heads_only(self):
        core = {
            k: {"type": "choice", "criteria": {v: v for v in vals}}
            for k, vals in worker.CHOICES.items()
        }
        self.assertEqual(set(worker.validate_questions(core)), set(worker.CHOICES))
        extended = dict(core)
        for k, vals in worker.OPTIONAL_CHOICES.items():
            extended[k] = {"type": "choice", "criteria": {v: v for v in vals}}
        self.assertEqual(set(worker.validate_questions(extended)), set(worker.CHOICES) | set(worker.OPTIONAL_CHOICES))
        bad_extra = dict(extended, unexpected={"type": "choice", "criteria": {"a": "a"}})
        with self.assertRaises(ValueError):
            worker.validate_questions(bad_extra)
        bad_missing = dict(core)
        bad_missing.pop("difficulty")
        with self.assertRaises(ValueError):
            worker.validate_questions(bad_missing)

    def test_verify_onnx_manifest_validates_digests_and_rejects_tampering(self):
        import hashlib
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            payloads = {
                "laya.onnx": b"synthetic-onnx-graph",
                "questions.json": b"{}",
                "rl_agent_config.json": b"{}",
            }
            files_meta = {}
            for name, raw in payloads.items():
                p = root / name
                p.write_bytes(raw)
                files_meta[name] = {"sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}
            manifest = {
                "model_version": worker.MODEL_VERSION,
                "source_model_sha256": worker.MODEL_SHA256,
                "files": files_meta,
            }
            (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            ver, sha, _ = worker.verify_onnx_manifest(root)
            self.assertEqual((ver, sha), (worker.MODEL_VERSION, worker.MODEL_SHA256))

            # Verified v6 bundle is accepted cleanly too
            manifest_v6 = {
                "model_version": worker.V6_MODEL_VERSION,
                "source_model_sha256": worker.V6_MODEL_SHA256,
                "files": files_meta,
            }
            (root / "manifest.json").write_text(json.dumps(manifest_v6), encoding="utf-8")
            ver6, sha6, _ = worker.verify_onnx_manifest(root)
            self.assertEqual((ver6, sha6), (worker.V6_MODEL_VERSION, worker.V6_MODEL_SHA256))
            (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

            # Tamper with payload
            (root / "laya.onnx").write_bytes(b"tampered-onnx-graph!")
            with self.assertRaisesRegex(ValueError, "onnx_payload_digest_mismatch"):
                worker.verify_onnx_manifest(root)
            (root / "laya.onnx").write_bytes(payloads["laya.onnx"])

            # Untracked extra file refused
            (root / "extra.bin").write_bytes(b"extra")
            with self.assertRaisesRegex(ValueError, "onnx_manifest_inventory_mismatch"):
                worker.verify_onnx_manifest(root)
            (root / "extra.bin").unlink()

            # Unknown source SHA refused
            manifest["source_model_sha256"] = "0" * 64
            (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "unknown_model_sha256"):
                worker.verify_onnx_manifest(root)


if __name__ == "__main__":
    unittest.main()
