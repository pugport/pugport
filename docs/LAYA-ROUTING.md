# Task Router routing and review records

Task Router (v4 `pugport-laya-v4` and multilingual v6 `pugport-laya-v6`) provides routing advice. PugPort still owns executor availability, explicit user selections, strict routing rules, account quotas, permission ceilings, budgets and the actual execution. Model output never grants a tool or write permission, and optional v6 heads (`orchestration` and `schedule_intent`) are advisory hints only—they never auto-enable Pug Pack or create background schedules. Conflicting advice is discarded. Compacted input has a separate, bounded parallel assessment path described below; ordinary fallback does not call a second classifier.

## When it is asked

The built-in rules in `src/server/task-rules.ts` grade each message first. Task Router is asked only when they are split (`confidence: 'close'`); a settled message is recorded as `skipped` with the reason `rules` and nothing is sent. If the classifier is busy, slow or offline, the rules' tier stands: unavailability is not a reason to use the strongest model. Choosing Jev in Settings is a deliberate choice of judge, so Jev is still asked every time.

## Settings and runtime

Open **Settings → Advanced → Routing advice**. The inference service is off on a fresh installation until you supply the absolute Python executable and checkpoint directories. The checkpoint is not distributed with PugPort. The Python worker is local, offline and persistent; it warms the model before declaring itself ready. It verifies the fixed weight digest (`pugport-laya-v4`: `4445f9401b321a94ebc3614d231847dc08beaa0c9ccc3fded8dc39f90e8bb4b9`; `pugport-laya-v6`: `a8d2094d9ea54f1a124c65f741826782d2eb97570a0c69d71c84476e709204d0`) and does not download models or install dependencies.

`scripts/laya-worker.py` unifies local inference around **ONNX Runtime** whenever a manifest-verified `laya.onnx` bundle is present (checking `manifest.json`, `source_model_sha256`, and every payload file's SHA-256 and byte length before session creation), and falls back to **PyTorch GPU** (`cuda` on NVIDIA GPUs, `mps` FP32 on Apple Silicon) when pointing at a `model.safetensors` checkpoint without `laya.onnx`. Bare PyTorch CPU remains refused (`cuda_unsupported` / `invalid_model_identity`).

- **ONNX Runtime provider selection & Apple Silicon benchmark (Apple M5 Ultra, macOS):**
  - Export FP32 ONNX bundles via `scripts/laya-export-onnx.py --model-version pugport-laya-v6 --expected-sha256 <sha256>`.
  - **FP32 ONNX agreement vs PyTorch MPS FP32:** **100.000%** (2,200/2,200 Core-10 decisions across `eval_v6_slices.jsonl` + `test.jsonl`, and 1,920/1,920 All-12 decisions). Dynamic per-tensor QInt8 MatMul ONNX scored 99.318% Core-10 agreement (below the 99.5% release gate) and ran slightly slower than FP32 on Apple Silicon CPU, so **FP32 ONNX** is the verified ONNX precision.
  - **macOS (`darwin`):** ONNX defaults to `CPUExecutionProvider` (260–327 ms p50 short 10-head, 368 ms p50 `test.jsonl`, 460 ms p50 12-head eval; `CoreMLExecutionProvider` is opt-in via `--provider coreml` / `LAYA_ONNX_PROVIDER=coreml` because CoreML's dynamic-shape subgraph partitioning ran 2.6x–7x slower on `mmBERT-base` and `MLProgram` fails dynamic-axis init). For sub-100 ms local Mac latency when PyTorch is installed, use the PyTorch **MPS FP32** path (**38.8 ms p50 / 40.2 ms p95** short 10-head; **44.0 ms p50 / 53.5 ms p95** `test.jsonl`; **56.3 ms p50 / 69.5 ms p95** 160-row 12-head eval).
  - **Windows (`win32`):** ONNX prefers `DmlExecutionProvider` → `CUDAExecutionProvider` → `CPUExecutionProvider`, with automatic fallback to `CPUExecutionProvider` if an accelerated provider fails initialization (Windows runtime must be verified on a Windows host).
- Missing supported accelerator/ONNX bundle, invalid files, loading, a busy worker or a failed prediction immediately falls back to local rules. Each prediction has an 8-second deadline (`PREDICT_MS` in `src/server/laya-runtime.ts`), and a message waits at most 5 seconds for its judgment. A cloud request that runs into either limit counts as a failure and pauses Task Router for 30 seconds (`COOLDOWN_MS`); a task you cancel doesn't. Startup runs separately in the background. There is no inference queue and no per-message reload. Changing the runtime configuration stops only PugPort's own worker. No existing AI subscription or API key is used by this classifier.

## Task Router v6 evaluation summary

Task Router v6 (`pugport-laya-v6`, trained on 1,259 ZH/EN/FR/code-switching synthetic rows from pinned `convaiinnovations/laya-multilingual@1720e3e` with post-hoc temperature scaling `T = 3.141` reducing calibration ECE from `0.0736` to `0.0249` on 150 family-disjoint calibration rows) preserves all ten core heads and adds two optional advisory heads (`orchestration`: `direct | single_agent | swarm`; `schedule_intent`: `none | once | recurring`):

| Held-out split | v4 | v6 | Notes |
| --- | ---: | ---: | --- |
| 4-slice multilingual eval (160 rows, zero family overlap, Core-10 mean / exact) | 90.00% / 40.00% | **96.31% / 66.88%** | `everyday_general` 96.0%, `french_codeswitch` 96.75%, `pug_pack_vs_direct` 97.25%, `bot_routine_intent` 95.25% |
| 4-slice optional 2 heads (`orchestration`, `schedule_intent`) | 60.62% (zero-shot) | **97.81%** | `orchestration` 97.50% (F1 0.971), `schedule_intent` 98.12% (F1 0.957); All-12 mean 96.56% |
| Synthetic `test.jsonl` (60 rows, Core-10 mean / exact) | 97.83% / 78.33% | **99.17% / 91.67%** | Zero regression |
| Synthetic `blind_test_v4.jsonl` (20 rows, Core-10 mean) | 99.50% | **99.50%** | Zero regression |

The private 30-item sealed real-traffic holdout (where published v4 scored 72.0% and v5 scored 91.0%) is not stored in this repository and requires offline evaluation on the host holding that sealed split.

Input separates the current message, up to four recent trusted messages, quoted reference text, attachment names/types and the dynamic executor directory. It never reads attachment contents. The worker calculates a shared state budget from all active question heads (10 core or 12 v6 heads) with per-field token-count caching, then packs input before inference. It retains the beginning and end of the current question/reference, recent context and bounded metadata, rather than silently discarding the final question. Original messages are not rewritten into a different task. Explicit assignment/exclusion parsing is deliberately narrow; conditional or ambiguous instructions are recorded as conflicts. Project read-only and command prohibition can narrow existing authority, never expand it.

Advice about task type and difficulty is used only where normal automatic routing has left a choice open. Human model/effort pins and approved/strict routes remain authoritative. Search, document and media judgments are retained for review; they do not by themselves enable unavailable capabilities or authorize an action. This first integration is not a guarantee that every one of the ten heads is correct.

### Long input and parallel assessment

Packing, an underlying truncation flag, or a request exceeding the classifier's byte limit makes the classification incomplete. Its task-type/difficulty choices are not trusted for routing. Automatic routing provisionally requests a strong tier and high effort, subject to the existing account/model constraints. This is a resource precaution, not a claim that all long messages are difficult.

After the foreground run starts, a separate tool-less, read-only assessment may run if execution capacity remains. It receives the full current question and quotations, bounded recent context, and attachment metadata. It uses normal routing and budgets, has a 30-second deadline, cannot call tools or delegate, and never changes the active answering model. Valid advice applies only to subsequent unstarted steps. Explicitly selected routes, continuations, delegated/coordinator tasks and inputs larger than 128,000 characters skip this assessment; unavailable capacity, cancellation or invalid output leaves the provisional advice intact. Disabling Task Router also disables this long-input assessment path. The auxiliary run can consume ordinary executor/API allowance; it is not a second local Task Router prediction.

`raw.usage` records `input_compacted`, original and packed state token counts, the state budget and changed fields. `source_compacted` records transport-level shortening of the current question/quotations. `outcome.assessment` links the auxiliary run, its status, advice and reason. The record retains the original policy separately from the final routes, so a reviewer can distinguish an initial decision from later advice.

Command prohibition is enforced at the shared bridge and native adapter boundary. It closes opaque external tools as well as command helpers. Cursor uses its native read-only mode for this restriction, which also limits native file editing; Grok closes its MCP tool path. These are explicit restrictions on that turn, not new account defaults. Native CLI implementations are tested with synthetic protocol fixtures; this does not certify third-party CLIs against arbitrary malicious behavior.

## Fixed local record directory

**Save local routing records for review and model training** is checked by default. It saves data locally; it does not upload, export or train a model. Turning it off stops new records and preserves old ones. Incognito chats, delegated worker messages and background-triggered prompts are excluded. Mid-task user supplements are logged as `origin: steering`; their predictions are for review and do not reroute the already-running executor.

The directory is always `<PugPort dataDir>/routing-training/`, independent of the source checkout. The layout is:

```text
<dataDir>\routing-training\
  2026-10-26\
    <message UUID>.json
  2026-10-27\
    <message UUID>.json
```

Dates use local time from the message's saved timestamp. Open the fixed folder from the Task Router settings panel. The record ID is `YYYY-MM-DD/UUID`, stable across retries of the same message. New user messages get distinct IDs even if their wording repeats. Do not use the wording alone as an identity.

Each JSON record includes the user question, exact bounded classifier input, v4 version/digest, prediction/probabilities, constraints and conflicts, fallback reason, and final executor/model/effort routes. An initial queued placeholder is filled once after judgment; it is not a second sample. Later retries cannot overwrite an existing real observation or reset its training status. Final route/outcome evidence may still update as the task finishes. `capture.redacted` and `capture.truncated` identify credential redaction and capture limits. These are raw observations, not approved training labels; the classifier's own prediction must not be treated as ground truth.

Known credential patterns are redacted, and limits are marked explicitly. Redaction is not a complete personal-data anonymizer. The files may contain private question/context text. They are application data, outside the Git repository, and must be reviewed before a manual export. Permanently clearing a project's PugPort data also deletes its routing records while preserving the linked source directory.

## Review and avoiding duplicate training

Use these states, in order:

1. `pending`: a new observation waiting for review.
2. `reviewed`: a reviewer corrected and approved the expected output.
3. `reserved`: a training/export batch claims the reviewed record using a unique `batchId`.
4. `used`: that batch successfully used the record, with its `modelVersion` recorded. This state is terminal.

`excluded` keeps unsuitable data out of training. Reservation release requires the same batch ID and returns the sample to `reviewed`. A different batch cannot take a reservation or mark it used. Repeated calls from the same batch are idempotent. A crash does not automatically release reservations: reconcile the original batch before releasing it. A multi-record transition is atomic per file, not one transaction over the whole batch; reread IDs after any interrupted transition.

Never train directly from all dated files. Select reviewed samples, deduplicate by task/template cluster, keep translations and related variants in one split, reserve the IDs, export to the training package, and mark them `used` only after the actual training succeeds. Used and excluded IDs must stay out of future exports. An agent can resume an interrupted batch by its stable ID. No automated export or training is started by PugPort.

The local HTTP API requires the UI session token for reads and writes:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/laya/status` | Runtime state, settings, fixed folder and recording error |
| `GET /api/laya/records?date=2026-10-26&status=reviewed&limit=200` | Bounded date/status selection |
| `POST /api/laya/records/transition` | `{ids, status, batchId?, modelVersion?}` |
| `DELETE /api/laya/records` | Clear only local routing records |
| `PATCH /api/settings` | `{laya: {enabled?, recordTraining?, pythonPath?, checkpointPath?}}` |

Do not print or embed the session token in reports. Retrieval is limited to 200 records per request; use date filters rather than assuming a truncated response covers every sample. Files remain directly readable by date when a larger offline review is needed.

## Verification boundaries

The default test suite uses synthetic model/CLI responses and temporary data directories. Real local GPU inference is a separate smoke check; it must not start paid executor tasks, train a model or read user secrets. Keep real smoke output and dated acceptance counts outside the tracked source tree. CPU fallback performance and other operating systems are not certified by a Windows/CUDA smoke result.
