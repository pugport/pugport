# Difficulty, Task Router and review records

PugPort still owns executor availability, explicit user selections, strict routing rules, account quotas, permission ceilings, budgets and the actual execution. What this page describes only answers one question: how capable a model does this message need?

## How difficulty is judged

`judgeDifficulty()` in `src/server/difficulty.ts` judges every message on this computer, before anything is sent. The model file ships with the app (`src/server/difficulty-model.bin`, 37 MB); nothing is downloaded, and there is no process to keep running.

1. **It reads** the message (the start and the end of a long one), the request before it, the end of the last answer, and 65 signs counted by `task-rules.ts`: files and folders named, steps listed, code or errors pasted, how many steps of the last answer failed, words such as "root cause" or "just".
2. **It gives three chances:** that a light model is not enough, that only the strongest one is, and, on a follow-up, that the message says the last answer did not do it. The model is the 12 layers of [multilingual-e5-small](https://huggingface.co/intfloat/multilingual-e5-small) with the 37,551 word pieces these messages use most, stored in 8 bits. `src/server/small-transformer.ts` runs it in WebAssembly, in bytes: about 12 ms for a usual message on an M5 Ultra Mac and about 75 ms for the longest, since a message of any length stays within 224 pieces. The shared Windows machine that tests the installer takes about 200 ms for the longest. It uses some 70 MB of memory, and gives them back after ten minutes without a message.
3. **The chances become a tier** by what a wrong guess costs. A model that is too weak costs a second round, one that is too strong costs usage, so General starts at a 40% chance that light is not enough, and Advanced at a 50% chance that nothing less will do (Lightweight goal: 50% and 60%). The Quality goal always takes the strongest model; there the tier only sets how long it thinks. These lines rest on list prices and on an assumed failure rate per tier, not on measured savings.
4. **Close to the next tier, a message gets the step in between** (`near`; not with the Lightweight goal). General work with a chance of at least 30% that only the strongest model will do gets high effort. Light work with a chance of at least 25% that a light model is not enough goes to the next model up at low effort, and so does light work on the files of a project (`worksOnFiles()` in `task-rules.ts` goes by the kind of work the model sees and by the words). On the [Artificial Analysis index](https://artificialanalysis.ai/leaderboards/models) (read on December 25, 2026) Terra at low effort scores 25 against 9 for Luna, Sonnet 46 against 17 for Haiku, for a few cents or tens of cents more per task there; letting the small model think longer costs as much and stays behind.
5. **`chooseTier()` in `src/server/tier-choice.ts` has the last word**, in this order. **Redo with a stronger model** goes one tier up. Then comes a tier you chose for the message, then one you order in words, then one you keep for the whole chat; each is taken as it is. `said-model.ts` hears "use a stronger model", "换成 Opus 重做" and the like in English, Chinese and French, but only where a clause says that and the work and nothing else. Quoted text, code, what follows a colon, conditions, plans for later and a different model for each step count for nothing; in 240,864 public messages it heard four, all of them real orders. What a program is to do with a model ("build a support bot, use Haiku to classify the tickets") is no order either. A model called by its name is a preference: if no subscription can run it, or an enforced rule names another, routing goes on without it and says so. The same request typed again (more than a few words), a second complaint in a row and more of a task the last run could not finish go one tier up. A first complaint does so only if the last model was probably too weak for that request; that sum takes a model that is too weak to fail six times in ten and one that is strong enough once, and both are estimates. Everything else follows the judgment, and "go on" or "still wrong" never moves the chat to a weaker model: thanks in between are passed over, a turn that could not start counts as what it was meant to run on, and a branch remembers what its messages ran on. On the strongest tier, up means longer thinking. An account, the network or a stop of your own that ended the last run doesn't count against its model.

A greeting, thanks or praise, a sentence to repeat and a plain look at one file are settled before the model is asked. "Perfect" or "yes, thanks" right after a question or an offer may mean "go ahead", so that one is judged; plain thanks only after a question.

## How often it is right

Measured once, on 1,965 public messages that nobody used while building it: requests to chat assistants and coding agents in English (35%), Chinese (34%), French (19%) and others, first messages and follow-ups. Two AI annotators (Claude Opus 5.6 and Claude Sonnet 5.6) labelled each message without seeing the other's answer, and agreed on 84.6%; a third pass settled the rest. No person checked the labels.

| Judge | Right | Too low | Too high |
| --- | ---: | ---: | ---: |
| **The built-in judgment** | **77.1%** (95% interval 75.2–79.0%) | 12.5% | 10.4% |
| Counting characters, with the best limits for it | 54.7% | 29.9% | 15.4% |
| Task Router v4, which 0.3.0 asked about every message | 54.0% | 19.3% | 26.7% |
| Always General | 49.4% | 8.5% | 42.1% |
| The keyword rules of 0.3.0 | 48.1% | 8.5% | 43.3% |

"Too low" is the share sent to a weaker model than the label, "too high" the share sent to a stronger one.

- **By language:** French 79.5%, Chinese 78.3%, English 76.1%, others 72.9%.
- **By kind:** chats 83.9%, coding-agent logs 78.4%, agent sessions 73.0%; first messages 79.7%, follow-ups 72.9%.
- **By distance:** the third of the messages least like anything it learned from 73.1%, the third most like it 81.4%.
- **When it is wrong, it is wrong by one tier.** One message of 1,965 was off by two. It gives 43% of the Advanced work to the strongest model, and another 27% gets the step in between, General at high effort.
- **It knows when it isn't sure.** 19% of the messages are close calls; there it is right 54% of the time, on all others 82%.
- **Complaints:** on follow-ups it hears 73% of those that say the last answer didn't do it, and takes 7% of the others for one.

What this does not show:

- **It is agreement with labels, not money saved.** Among 1,625 public benchmark tasks with a known result per model (Claw-Eval, Terminal-Bench, EDIT-Bench, SWE-bench Verified and Multilingual), nothing that reads only the request can tell which ones a light model will fail. Of two tasks of one benchmark, this judgment names the harder one 40–59% of the time, Task Router 41–58%, their length 34–59%; a coin gets 50%. With assumed prices for a try and for a failure that goes up one tier at a time, as it does here, following the judgment was no cheaper than always taking General on any of the five, and up to 36% dearer. It tells kinds of work apart, a question from a project, not a hard bug from an easy one.
- **Labels are opinions.** Two careful annotators differ on about one message in seven, so no judge can be expected to reach 100%.
- **Public messages are not yours.** They are shorter and more often first messages than work in a project. French was labelled but has no benchmark with measured outcomes.
- **Attachments are not read.** A short message with a hard file attached is judged by its words.

## What it learned from

No message sent through PugPort was used. Claude Sonnet 5.6 labelled 7,390 public messages and 1,320 examples that Claude Opus 5.6 wrote in contrasting pairs. [Qwen3-4B-Base](https://huggingface.co/Qwen/Qwen3-4B-Base) (Apache-2.0) was fine-tuned on those labels; it was right on 83.6% of the messages held back from it, but is far too big to ship. So it scored some 275,000 more texts, and the small model learned to give the same scores: 192,512 public messages, 55,142 short pieces cut from public messages, 13,385 English coding requests that a model on our own computer translated into Chinese or French, and 14,167 short requests written by AI. The test messages, and every other message of the same person or conversation, were kept out of all of it. The benchmarks above were only used for that comparison.

| Source | Used for | License |
| --- | --- | --- |
| [agent-arena-10k](https://huggingface.co/datasets/lmarena-ai/agent-arena-10k) (LMArena) | training, test (agent sessions) | CC BY 4.0 |
| [agentlogs](https://huggingface.co/datasets/risenlab/agentlogs) (RISEN Lab, Radboud University) | training, test (coding agents) | CC BY 4.0 |
| [arena-human-preference-140k](https://huggingface.co/datasets/lmarena-ai/arena-human-preference-140k) (LMArena) | training, test (chat) | CC BY 4.0 |
| [WildChat-1M](https://huggingface.co/datasets/allenai/WildChat-1M) and [WildChat-4.8M](https://huggingface.co/datasets/allenai/WildChat-4.8M) (Ai2) | training, test (chat) | ODC-BY 1.0 |
| [compar:IA votes](https://www.data.gouv.fr/datasets/compar-ia) (Ministère de la Culture) | teaching only (French chat) | Licence Ouverte 2.0 |

In the two LMArena sets that license covers what people wrote; the models' answers are under their providers' terms. Answers served only as the context of the next message.

## When Task Router is asked

Only when you choose it. By default nobody is asked: the built-in judgment decides, and no second run sizes up a task either. **For close calls** in **Settings → Advanced → Routing advice engine** lets you pick PugPort Cloud, Local Task Router or Jev. The one you pick is then asked about messages whose chances lie next to the line between two tiers (`close` in `difficulty.ts`), and about nothing else: a settled message is recorded as `skipped` with the reason `rules`, and nothing is sent. The Quality goal never asks, since it always takes the strongest model, and neither does a message that carries on the last task or complains about its answer. Chats that aren't recorded are never sent to PugPort Cloud or Jev. If the classifier is busy, slow or offline, the built-in tier stands: unavailability is not a reason to use the strongest model.

With PugPort Cloud picked, **Help improve routing** (**Settings → Permissions and privacy**) is on by default outside the EU, and then your other questions are sent as well, for training. With the built-in judgment alone it stays off unless you turn it on.

Model output never grants a tool or write permission, and optional v6 heads (`orchestration` and `schedule_intent`) are advisory hints only: they never auto-enable Pug Pack or create background schedules. Conflicting advice is discarded. Compacted input has a separate, bounded parallel assessment path described below; ordinary fallback does not call a second classifier.

## Settings and runtime

Local Task Router (v4 `pugport-laya-v4` or multilingual v6 `pugport-laya-v6`) is set up in **Settings → Advanced → Routing advice engine**. It is off until you supply the absolute Python executable and checkpoint directories. The checkpoint is not distributed with PugPort. The Python worker is local, offline and persistent; it warms the model before declaring itself ready. It verifies the fixed weight digest (`pugport-laya-v4`: `4445f9401b321a94ebc3614d231847dc08beaa0c9ccc3fded8dc39f90e8bb4b9`; `pugport-laya-v6`: `a8d2094d9ea54f1a124c65f741826782d2eb97570a0c69d71c84476e709204d0`) and does not download models or install dependencies.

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

A task that points to a brief PugPort can't read is treated the same way.

If you picked someone for close calls, a separate tool-less, read-only assessment may run after the foreground run starts, while execution capacity remains. It receives the full current question and quotations, bounded recent context, and attachment metadata. It uses normal routing and budgets, has a 30-second deadline, cannot call tools or delegate, and never changes the active answering model. Valid advice applies only to subsequent unstarted steps. Explicitly selected routes, continuations, delegated/coordinator tasks and inputs larger than 128,000 characters skip this assessment; unavailable capacity, cancellation or invalid output leaves the provisional advice intact. With the built-in judgment alone, the default, this run never starts and the provisional advice stands. The auxiliary run can consume ordinary executor/API allowance; it is not a second local Task Router prediction.

`raw.usage` records `input_compacted`, original and packed state token counts, the state budget and changed fields. `source_compacted` records transport-level shortening of the current question/quotations. `outcome.assessment` links the auxiliary run, its status, advice and reason. The record retains the original policy separately from the final routes, so a reviewer can distinguish an initial decision from later advice.

Command prohibition is enforced at the shared bridge and native adapter boundary. It closes opaque external tools as well as command helpers. Cursor uses its native read-only mode for this restriction, which also limits native file editing; Grok closes its MCP tool path. These are explicit restrictions on that turn, not new account defaults. Native CLI implementations are tested with synthetic protocol fixtures; this does not certify third-party CLIs against arbitrary malicious behavior.

## Fixed local record directory

**Save routing records on this computer for later review and model training** is checked by default. It saves data on this computer; it does not export or train a model, and nothing is uploaded unless **Help improve routing** is on. Turning it off stops new records and preserves old ones, and stops sharing too, which sends these records. Incognito chats, delegated worker messages and background-triggered prompts are excluded. Mid-task user supplements are logged as `origin: steering`; their predictions are for review and do not reroute the already-running executor.

The directory is always `<PugPort dataDir>/routing-training/`, independent of the source checkout. The layout is:

```text
<dataDir>\routing-training\
  2026-10-26\
    <message UUID>.json
  2026-10-27\
    <message UUID>.json
```

Dates use local time from the message's saved timestamp. The switch and the folder are in **Settings → Advanced → Routing advice engine**, whoever is asked for close calls. The record ID is `YYYY-MM-DD/UUID`, stable across retries of the same message. New user messages get distinct IDs even if their wording repeats. Do not use the wording alone as an identity.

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
| `PATCH /api/settings` | `{laya: {mode?, shareTraining?, recordTraining?, pythonPath?, checkpointPath?, enabled?}}`; `mode` is `rules` (nobody is asked), `cloud`, `local` or `jev` |

Do not print or embed the session token in reports. Retrieval is limited to 200 records per request; use date filters rather than assuming a truncated response covers every sample. Files remain directly readable by date when a larger offline review is needed.

## Verification boundaries

The default test suite uses synthetic model/CLI responses and temporary data directories. Real local GPU inference is a separate smoke check; it must not start paid executor tasks, train a model or read user secrets. Keep real smoke output and dated acceptance counts outside the tracked source tree. CPU fallback performance and other operating systems are not certified by a Windows/CUDA smoke result.
