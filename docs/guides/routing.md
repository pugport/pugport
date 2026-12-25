# Routing

When you leave the executor picker on **Auto**, PugPort judges how hard each message is, then chooses the account card, model and reasoning effort from live usage readings. You don't have to set anything up first: with one subscription connected it is used; with two or more, PugPort picks.

## How hard is this task?

A small language model that ships with PugPort reads each message on this computer, together with the request before it and the end of the last answer. It sends nothing anywhere and gives the message a tier, usually in a few hundredths of a second. It learned from English, Chinese and French messages; other languages work, less surely.

| Tier | Meant for | Codex | Claude Code |
| --- | --- | --- | --- |
| **Lightweight** | Greetings, lookups, translations, short questions | Luna, low effort | Haiku, low effort |
| **General** | Most work: a small feature, a page, a bug you can point at, a report from your files | The newest Sol, medium effort | Sonnet, medium effort |
| **Advanced** | Work that goes wrong without care: an architecture change, a bug nobody can explain, a data migration | Astra, high effort | Opus, high effort |

It goes by meaning, not length: a one-line request can be Advanced, and a page of small edits can be General. [How often it is right](../LAYA-ROUTING.md#how-often-it-is-right) was measured on public messages it had never seen.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../images/route-tier-dark.webp">
    <img src="../images/route-tier-light.webp" width="720" alt="A chat: the line under the answer says Lightweight tier and offers to redo it with a stronger model, and the button beside the next message already says General while it is typed">
  </picture>
</p>

- **A wrong guess costs different amounts.** A model that is too weak costs you a second round; one that is too strong costs some usage. So a message that a light model can probably handle, but not surely, already goes to General. **Routing target** in **Settings** → **Models and usage limits** moves that line: **Lightweight** saves usage, **Quality** always takes the strongest model and lets the difficulty decide how long it thinks.
- **There are steps in between.** Light work that was nearly General, or that looks like a change to the files of a project, goes to Terra or Sonnet at low effort, because the smallest models often don't finish it. General work that was nearly Advanced gets high effort. The **Lightweight** target skips both.
- **What came before counts.** "Go on", "continue", "finish it" and the like keep at least the tier of the message before them, also in a branch of the chat; thanks and a bare "ok" that started nothing are passed over. When you say that it still doesn't work, the next try moves up a tier if the last model was probably too weak. It always does when you type the same request again (more than a few words), complain twice in a row, or go on with a task the last run could not finish. On the strongest tier it thinks longer instead. A run that ended because of the account or the network says nothing about the model.
- **You can step in.** Move the next message up or down with `Alt+↑` and `Alt+↓` (`⌥⌘↑` and `⌥⌘↓` on macOS), have an answer redone by a stronger model, or say it: "use a stronger model", "use a cheaper model" and "use Opus to review this" count for that message. See [Choosing how strong a model answers](chat-and-mentions.md#choosing-how-strong-a-model-answers).

Some messages fall between two tiers. By default, the built-in judgment decides those too, and nobody is asked, not even one of your own accounts. To have a model asked, pick one under **For close calls** in **Settings** → **Advanced** → **Routing advice engine**: [Task Router](../LAYA-ROUTING.md) in the cloud or on this computer, or Jev. It is asked about close calls only, and if it doesn't answer in time, the built-in judgment stands. With PugPort Cloud, **Help improve routing** is on by default outside the EU: while it's on, your other questions are sent too, for training. You can turn it off in **Settings** → **Permissions and privacy**. The run's route reasons say which one decided and why.

## Who takes a new chat

With several accounts, **Settings** → **Models and usage limits** offers three ways to share out *new* chats:

| Choice | What it does |
| --- | --- |
| **Auto** (default) | Uses limits that reset or expire soonest first, by the pacing described below. |
| **Take turns** | Gives the chat to the account that has been unused longest. |
| **One at a time** | Follows your account order and moves on at the reserve line. |

All three keep a chat in progress on the account of its last turn, because its prompt cache lives there. It moves when that account runs out, can't do the job or keeps failing at this kind of work and, once the cache is cold, when another account has a model that fits the message better. **Auto** also moves it when its account is used too fast while another one is on pace. A small request stays with the account whose turn it is, on the smallest model that account has. All three work across CLIs and API cards that automatic routing may use, and never past a pin, a rule, a budget or a tier the task needs.

## How PugPort paces subscription windows

Many subscriptions enforce one or more rolling usage windows (for example, a 5-hour window plus a 7-day window, or model-specific windows). PugPort compares accounts using two signals:

### Straight-line pacing

For each non-short usage window (longer than 6 hours) with a known reset time, PugPort draws a straight line from 100% at the start of the window to 0% at the reset time:

- **Ideal remaining usage (`ideal`)** is the percentage that would be left right now if you spent usage at a steady rate until reset.
- **Usable remaining usage (`left`)** is `100% - usedPercent - max(5, reserve) * running tasks`; with reset cards, it is `100 * (1 + cards) - used - max(5, reserve) * running tasks`.
- **Pace ratio (`pace.value`)** is `left / max(ideal, 1)`.
  - A ratio **above `1.0`** means the account is **behind its straight-line spend** — it has more usage left than steady spending requires, so routing prefers to use it.
  - A ratio **below `1.0`** means the account is **ahead of pace** — it has been used faster than the straight line, so routing lets it rest when another account is on pace.
  - Accounts within 20% of the highest pace value are treated as roughly tied on pace, but an account that is ahead of pace never ties with one that isn't.

### Predicted waste before reset

Using local usage history, PugPort also estimates whether an account will still have unused capacity left when one of its windows, short or long, resets. If one account is projected to waste usage at reset (10% or more) while another won't, routing prioritizes the account whose usage would otherwise expire unused. An account that failed at least half of its recent tasks of this kind isn't put first for that.

### Reserve percentage and 5-hour windows

In **Settings** → **Advanced** → **Routing and usage policy**, **Usage reserve** (`reservePercent`) keeps a safety buffer on each non-short window:

- Normally, automatic routing stops assigning work to an account once its remaining usage hits your reserve percentage.
- Within **24 hours** of a window's reset, the reserve relaxes to at most **2%**.
- Within the final **6 hours** before reset, the reserve drops to **0%** so you can finish the remaining usage before it resets.
- Short windows (6 hours or shorter, such as 5-hour windows) don't hold back a blanket reserve percentage. But if any window, short or long, has **5% or less** left, PugPort redirects long tasks (or high-effort tasks) to another account so the window doesn't run out mid-run.

## Reset cards

For Codex accounts that report live reset credits (`codexRateLimits`):

- **How reset cards affect pacing** — each available, non-expired reset card adds 100% capacity (`1 + cards`) to the straight-line calculation, and if the earliest card expires before the window resets, PugPort uses the card's expiry time as the pacing deadline so the current window plus the card are spent before the card expires.
- **Automatic redemption** — if you turn on **Auto-use a reset card at the usage limit** in **Settings** → **Advanced** → **Routing and usage policy**, PugPort automatically redeems the earliest-expiring card on a native ChatGPT-authenticated Codex account in two cases:
  1. A task is waiting and the account has reached its reserve line.
  2. A reset card will expire within **10 minutes** and the account has used some of its limit.

## Expiring API credit and its window

Pay-as-you-go API cards are skipped during automatic routing, even when your subscriptions have run out, so PugPort doesn't spend money you didn't ask it to. To use one, pick it in the executor picker, or choose **Use API accounts only** there under **More options** → **Account**. The exception is **expiring API credit**:

- When you configure a local budget on an API card with a dollar limit (`limitUsd`), an expiry time (`expiresAt`), and **Prefer it and speed up near expiry** (`preferExpiring`), PugPort paces that credit over a **14-day window** before expiry (starting at `max(startedAt, expiresAt - 14 days)`). A **Monthly recurring credit** is paced over its whole period instead.
- At any point in that window, `plannedUsd` is the straight-line amount that should have been spent by now.
- Whenever `spentUsd < plannedUsd`, the API card gets positive catch-up priority (`(plannedUsd - spentUsd) / limitUsd`), enters automatic selection alongside subscriptions, and scales up its allowed catch-up concurrency (up to your configured burst limit) as expiry approaches (`normal` > 7 days left, `priority` ≤ 7 days, `accelerated` ≤ 3 days, `sprint` < 1 day).

## Keeping the prompt cache warm and yielding when ahead of pace

### Staying on the same account for prompt cache warmth

Provider prompt caches stay warm for a limited time after the last request: **1 hour** for Claude Code on a subscription, **30 minutes** for Codex on a ChatGPT subscription, and at least **5 minutes** elsewhere, which is what PugPort assumes (`cacheTtlMs()`). When you send a follow-up in an existing conversation:

- PugPort prefers to stay on the account card that ran the conversation's last turn so the provider can reuse its warm prompt cache instead of re-reading the whole conversation on a different account. Cards with an older native session of the conversation come next, before cards it never used. A turn you stop before any reply and a picture drawn along the way don't count as the last turn.
- While the cache is warm, the account counts more than an exact tier match: a light message doesn't move the chat to a cheaper model on another account. An account without a strong enough model for the message still loses the chat.
- Caches belong to one model, so a warm chat with at least **50,000 tokens** also keeps its model and reasoning effort for a lighter message, except on a Cursor card, where PugPort picks the pool and model for each message. It moves up as usual when a message needs more, and it moves down when you ask for a lighter model yourself, or when that model's own limit is below the reserve line or far ahead of pace. What automatic routing leaves to you isn't kept either: an effort above its own highest, such as `max`, and Fable unless the routing target is **Quality**.
- A message that can't go on in the native session, for example because you changed the permission mode or the chat runs on an API card, starts a new one. Nothing is cached for it, so PugPort routes it as if the cache were cold.
- If that account just finished a run within the last **5 seconds** and its post-run usage reading is still settling, PugPort waits briefly (~5 seconds) for that card rather than jumping to another account.

### When a continued chat moves to another account

A continued conversation moves off its current account when:

1. **The current account hits its usage limit, reserve line or technical cooldown**, keeps failing at this kind of work, or can't satisfy a new requirement (such as image input, a stronger model than it has or a newly pinned model). Once the cache is cold, it also moves when another account has a model that fits the message better.
2. **With Auto, the current account yields because it is ahead of pace** (`pace.value < yieldBelow`) while another account with a model of the same tier, or for a warm chat one closer to the tier the message needs, is on pace (`pace.value >= 1.0`). The threshold `yieldBelow` depends on cache warmth and context size:
   - **Cold cache (past that time since the last run) or a new task under 50,000 tokens:** `yieldBelow = 1.0` (yields as soon as it falls ahead of the straight line).
   - **Warm cache on the same task, or with ≥ 50,000 tokens:** `yieldBelow = 0.7` (stays on the warm account until its pace ratio drops below `0.7`).
   - **Warm cache with a large context (≥ 200,000 tokens):** `yieldBelow = 0.5` (stays on the warm account even longer to avoid re-sending 200k+ tokens).
3. **With Auto, expiring API credit needs catch-up on a new task:** if your follow-up starts a new task in the chat, the warm session is under 200,000 tokens, and an expiring API credit is at least **`$50`** behind its straight-line schedule (`newTaskSwitchUsd = 50`), routing switches to that API card.

When PugPort moves a continued conversation to another account, it carries over a verified handoff summary and recent conversation context.

### Reading the cache hit rate

**Usage & connections** → **Spend** shows two figures, both `read from cache ÷ all input sent`. "All input" counts tokens written to the cache too; leaving those out makes a rate look close to 100% however often the cache was rebuilt.

- **Follow-up cache hit rate** leaves out the first request of each session, which has little or nothing to read from a cache. A change of account counts on a line of its own, below.
- **With first requests** counts everything.

Both cover CLIs and API cards together; the chart below them draws each on its own line. A CLI is counted from the usage it reports itself; a run that reports no cache figures is left out rather than counted as zero. When a chat changes account, the next account starts with an empty cache: **Spend** lists how many times that happened and how many tokens were read again.

## Cooldown after repeated technical failures

When an executor fails with a technical error (`runtime-network-error`, `runtime-timeout`, `runtime-process-closed` or `runtime-protocol-incompatible`):

- PugPort increments that card's consecutive technical failure streak and places the card in a **technical cooldown** for **1 minute**, **5 minutes**, **15 minutes**, then **60 minutes** (`[1, 5, 15, 60]` minutes for streaks 1, 2, 3 and 4+).
- While a card is in cooldown, **automatic routing skips it** and routes work to your other available accounts (recording the streak count and the `HH:MM` cooldown expiry time in the route reasons).
- If you **explicitly pin** that card yourself, PugPort still runs your task on it so you can test or force a retry.
- When the cooldown ends, automatic routing tries **one task** on that card and holds the others back until it gets its first reply, so waiting tasks don't all go to a card that may still be broken. Runs that were already going when the card failed don't count as that task. Another failure starts the next, longer cooldown.
- As soon as a run completes on that card, its failure streak and cooldown clear immediately. A streak is also forgotten **6 hours** after its last failure.

Free preset cards do not enter technical cooldown.

## Cursor as a multi-model card

Cursor subscriptions work differently from single-vendor CLIs because one Cursor account can run models from several families across two separate usage pools:

- **Cursor Models pool (`cursor`)** — Cursor's own models (`Composer`) and hosted `Grok` models (`Grok 4.5 / 4.6 / 4.7`).
- **Other Models pool (`other`)** — frontier models from OpenAI (`GPT`), Anthropic (`Claude`), Google (`Gemini`), DeepSeek, Kimi and GLM.
- **`Auto` (`dynamic`)** — Cursor's dynamic router, which checks both pools. Models marked `NO ZDR` or newly discovered unverified models are never picked automatically.

How PugPort routes with Cursor:

1. **Choosing between Cursor pools** — when Cursor is selected without a pinned model, **light** tasks prefer the **Cursor Models** pool (`Composer`) to save your frontier pool for harder work; **strong** tasks prefer **Other Models**; **standard** tasks compare the two pools' straight-line pace and headroom. If the preferred pool is within **10%** of its reserve line and the other isn't, PugPort switches to the other pool.
2. **Same-model fallback through Cursor (`cursorFallback`)** — if a task is aimed at Claude, Codex or Grok, and all of your native accounts for that service are below their reserve line, in technical cooldown or still trying their first task after one, PugPort can run the **same model family through your Cursor card** (provided the task has no image attachments and isn't classified as adult content). You can turn this fallback off on the Cursor card.

**Accounts moved to The X Subscription** — Cursor is now Grok Build, and an account can move from a legacy plan (two monthly pools, as above) to The X Subscription. A moved account has one weekly included pool shared with Grok (`Composer` and `Grok` models; shown as **Grok Build included**). Third-party models (`Claude`, `GPT`, `Gemini` and others) are outside the plan: on Premium and above they are billed at API list price from prepaid credit, so PugPort never picks them itself or uses them for the same-model fallback, and runs them only when you name both the Cursor card and the model, like a pay-per-use API card. On Free and Plus they are not offered at all. PugPort treats an account as moved when cursor.com usage reports a tier only the new naming uses (Plus, Premium, Super) or a weekly cycle without the two pool shares, or when the CLI reports one of those tier names.

A task that may change files and points to a brief PugPort can't read, such as one outside the project, has an unknown size, so it starts on the Advanced tier. Only if you picked a model to ask for close calls may one of your accounts also size it up in a separate read-only run. Routing also counts a stated number of files when estimating task size.

## Routing profiles and rules

Open **Settings** → **Advanced** → **Routing and usage policy** to configure **Custom routing profiles**:

- **Up to 30 named profiles** — create profiles for different kinds of work (for example, daily coding, fiction writing, or budget saving) and pick one in the chat composer footer or set it as a project's default under **Project routing default** in its **Project memory** window. Choosing **Automatic (global and chat rules)** uses your global and per-chat rules.
- **Natural-language rule parser** — type or dictate your preferences in plain language under **Or describe it in a sentence (optional)**. When you stop typing, one of your connected accounts turns them into rules; **Parse again** runs that once more. If none answers, PugPort parses them on this computer.
- **Task categories** — built-in categories are **Code** (`code`), **Writing** (`writing`), **Translation** (`translation`), **Images** (`vision`), **Research** (`research`), **Adult content** (`adult`) and **Everything else** (`other`), plus up to 30 custom keyword categories and fiction-writing roles (`chapterAgents`, `mask`, `coordinator`, `merger`). Keywords sort a message first; what they leave open is sorted by the model that judges difficulty, as a low-confidence match.
- **Ordered candidates & Enforce (`strict`)** — each rule holds up to 8 candidates (a provider or a specific account card, plus an optional model and effort).
  - Under **Rule candidate selection**, choose whether available candidates are picked **Use candidate order** (`ordered`) or **Compare usage left across available candidates** (`quota`).
  - Turn on **Enforce** (`strict`) when a category must never fall back outside its candidate list. Only if none of the services the rule names is installed does PugPort still choose automatically. (Low-confidence category matches skip strict rules, except for `adult` content rules which always hold.)
- **Tiers and rules** — a rule that names a model decides the model itself, so the composer shows no tier for that work. A tier you pick for a message, or one raised because the last answer didn't do it (a redo with a stronger model, for example), counts before a preferred rule's model, on the account the rule names. An enforced rule keeps its model: you can't pick a tier there, and pointing at the button under the message box says that the rule decides.

## Pinning an executor or model, and excluding models

- **Pinning** — picking an executor card, model or reasoning effort in the composer footer pins that choice for the whole task, including a continuation you start on a card you pick. A pin overrides routing rules, enforced ones too, and technical cooldowns. PugPort never puts another executor, model or effort in its place:
  - If the pinned card is out of quota, the task waits for it and says why, even when the same model could run through Cursor. Pick another executor in the composer to go on now.
  - If the card can't do what the task needs, such as reading attached images, running a model this account may not use, or running without tools to combine replies, the task stops before anything else runs, and the chat says why. No other executor reads your images for it.
  - If the pinned card fails for a technical reason, PugPort retries on the same card where that is safe; otherwise the task stops with the reason, instead of relaying to another executor.
  - A reviewer asking for a stronger attempt only raises an effort you left open; the retry stays on your card and model.
  - If the provider blocks the request under its usage policy, the task stops there. The chat names the card that refused and asks whether to switch executor; pick another card under that notice and choose **Resend on another executor** to send the task again on it, as your new pick. Nothing is sent again on its own (owner decision, 2026-12-08; before then a refused pin moved to another vendor). A routine's executor and a chat's saved Navigator route are preferences, so after such a block they still move to another vendor and say so.

  Calling a card with `@` from the executor list pins it the same way, with that card's own model and effort, and so do putting a card in a group chat (see [Group chat](../WORK-MODES.md#group-chat)) and picking a card while a task runs, from that point on. Continuing an automatic task reuses the card it ran on where it can, without pinning it. A card that is only named in the text of your message, which the router recognizes, and a chat's saved Navigator route are preferences instead: when that card can't take the task, PugPort picks another and says so. A card that the text rules out ("don't use Claude") stays out as long as another one could ever take the task. Parts that the lead hands out choose their own executor unless you called that executor yourself. With nothing pinned, automatic routing may relay to another executor after a technical failure, with a notice explaining the change.
- **Excluding executors** — in **Settings** → **Advanced** → **Routing and usage policy** → **Executors allowed for automatic routing**, uncheck any account card you want automatic routing to leave alone. You can still call unchecked cards manually with `@` or the executor picker.
- **Excluding models** — in a routing profile's **Exclude these models from automatic selection** field, enter comma-separated model IDs or `*` wildcards (for example `claude-opus-*, gpt-5-pro`). Excluded models are skipped during automatic selection and automatic handoff, while a model you explicitly pin in the composer still runs.

## A turn on a local model

Picking a local model card in the message box keeps the turn's models on this computer. A card counts as local when it
is oMLX on macOS, Ollama or LM Studio, or on macOS a custom address, and its address is `127.0.0.1`, `::1` or
`localhost`. A card synced from another computer that points elsewhere is an online card. Ollama's cloud models
(`gemma4:cloud`, older `…-cloud` tags) run on ollama.com, so they are no local model either. The executor list shows local
models in their own group, apart from the online CLI and API groups, with the models turned on in Settings › Local
models listed one by one.

What the turn would otherwise send elsewhere either runs on the picked local card or is skipped:

- The run and its retries stay on the card. A failure, a quota or a provider refusal ends the turn with the reason;
  nothing relays it to another card.
- Review runs on the same local model instead of a reviewer from another provider. Parts the model hands out with
  `delegate` run on it too; naming another card is refused with the reason.
- No cloud web search: PugPort's DeepSeek search (`web_search`, `web_fetch`) is never offered. With Settings › Local
  models › Local web search off (the default), `/搜索` and asking to search are refused too. With it on (macOS only), they
  go to the local model, which can use [local web search](../LOCAL-WEB-SEARCH.md): only a short query it writes leaves
  this computer. Tools
  that start other models (`run_judge`, lanes, messages to other chats, schedules, pull request watches) are not offered.
- Calling a device (picked, `@@name`, or in plain words), an online card or the free relay in the
  same message is refused before anything is handed over.
- Task Router in the cloud, the router training upload, Hindsight, memory tidying, pin summaries, folder sorting and
  executor diagnosis leave the turn out. The turn is marked when it is sent, so this holds for a turn that is queued,
  cancelled or never starts. A side chat opened from it runs on the same card; one put on an online card gets the main chat without
  the local turns.
- Tools that reach other machines (external MCP servers, connectors, GitHub, remote servers, installed extensions) stay
  available unless Settings › Local models › Turn off online tools in local turns too is on; that switch turns local
  web search off for these turns as well. The message box and the run record say which.

Later turns of the same chat that go to an online model are not given the local turns: the conversation context, the
history copy executors read (`history.jsonl`, `handoff.md`), the project work log, history search results and search
queries all leave them out, and that run's record says how many turns were left out.

A resend or an edit-and-resend follows the executor, model and effort the composer holds at that moment, so picking a
local model and resending keeps the resent turn local; a device, members or the free relay the earlier attempt used are
then left behind.

Every run of such a turn is marked, and PugPort refuses to start one on a card that is not local. Hybrid and group
chats choose their models themselves and are unchanged.

## Reading the route reasons shown for a run

Open any run in **Run history** (or click the run badge on a reply) to see why PugPort picked that account and model:

- **Account and model summary** — shows the account card used, its identity, the model and effort, and whether the run executed in tool-less mode or was handed off from another card (`From <card> → <card>`).
- **Route reasons (`reasons`)** — lists each step of the decision in order:
  - **Task classification & tier** — the detected category (`code`, `writing`, `research`, etc.), and the tier with what spoke for it, whether you asked for it, whether it moved up after a failed try, or a note that Task Router or Jev was asked.
  - **Rule or pin match** — whether the choice came from a manual pin, a routing profile rule, or automatic selection.
  - **Cache & pacing** — whether PugPort stayed on the current account, or kept the chat's model, to keep the prompt cache warm, yielded to another account that was on pace, prioritized predicted waste before reset, used a reset-card pace calculation, or prioritized expiring API credit.
  - **Skipped candidates & warnings** — why other cards were passed over (for example, below the reserve percentage, a window with 5% or less left, in technical cooldown until `HH:MM`, still trying its first task after one, or skipped because it's a pay-as-you-go API card).
