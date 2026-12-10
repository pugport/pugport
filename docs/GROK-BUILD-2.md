# Grok Build 2.x

Grok Build 2.0 merged the Grok CLI and the Cursor CLI into one program (`grok --version` ends in `[unified]`).
PugPort recognises 2.x by its version and handles it apart from 1.x. 1.x keeps the arguments, stream parser,
ACP session and billing read it had before ([issue #136](https://github.com/pugport/pugport/issues/136)).

## What was recorded

Grok Build **2.0.15** on macOS (arm64), 2026-12-09. The account was a Free plan that the CLI reported as
"logged in with cursor.com". The CLI ran in an isolated home folder, and a scratch project held one text file.

- **Prompts:** nine tiny headless prompts (one of them a `--resume`), one hand-driven ACP turn, four ACP turns run by
  PugPort's own client (`executeGrokAcp`) with a local fixture MCP bridge, and ten starts that were stopped at the
  line where the CLI lists its tools. Two of the ACP turns are a session made in Agent mode with a one-word prompt,
  then loaded for a read-only task.
- **No prompt:** `--help`, `models`, `about --json`, `usage --json` (also from a cold start), ACP handshakes, PugPort's
  ACP session setup, and session modes.
- **Cost:** 14% of the plan's daily limit in the first round and 6% in the second. The third round took the plan's
  reading from 21% to 24%. The one-word turn left the reading unchanged; the turn in ask mode took the rest.

The sanitized recordings the tests replay are in `tests/fixtures/grok-build-2/`: no paths, account or host.

| Area | 2.0.15 answer | What PugPort does |
| --- | --- | --- |
| Version | `grok 2.0.15 (…, public 1.0.106) [unified]` | `grokUnified()` (`src/shared/grok-build.ts`): a one- or two-digit major of 2 or more, or a `[unified]` mark (discovery then stores the version with `+unified`). Cursor's date versions (`2026.12.04-…`) never match |
| Headless flags | `--prompt-file`, `--output-format streaming-messages-json`, `--include-partial-messages`, `--permission-mode`, `--no-subagents`, `--session-id`, `--tools`, `--allow`, `--deny`, `--disable-web-search` are accepted | Same arguments as 1.x |
| Headless stream | `streaming-messages-json` still sends the Claude-style packets PugPort reads; tools now have Cursor's names (`read_file`, `run_terminal_command`, `search_replace`, `write`) | Same parser. `run_terminal_command` results count as unconfirmed, like 1.x's `Bash`, since they can leave background work |
| Permission mode | The legacy init line echoed `dontAsk` for `dontAsk` runs but `default` for every `auto` run. A write task under `auto` with PugPort's arguments wrote a new file (`write`) and ran `echo done` (`run_terminal_command`), neither waiting for approval nor refused | Unchanged: `auto` and `dontAsk` as for 1.x |
| `stream-json` | Cursor-style events (`tool_call` with `readToolCall` / `shellToolCall`, camelCase usage); its init line reported permission mode `default` for a `dontAsk` run | Not used: the legacy format carries the same information, and it was the format of every recorded run that checked tool limits |
| Tool denylist | 1.x names in `--disallowed-tools` print "name no tool, so they remove nothing". The tool-less run kept `read_file` and `grep`, and `--deny *` refused the read | 2.x lists use 2.x names. The tool-less list then left no tools; the no-commands list left `read_file`, `search_replace`, `grep`, `write` |
| Read-only | `--tools Read,Grep` still maps, but leaves `read_file`, `grep`, `search_tool` and `use_tool`; the run called `use_tool` while looking for a shell, which failed: "Shell not found". `--deny MCPTool` names no tool there | 2.x adds `--disallowed-tools search_tool,use_tool`, which left `read_file` and `grep` |
| Effort | `--reasoning-effort low` with `grok-4.7`: "Grok 4.7 has no effort levels; ignoring" | A 2.x model listing gets no effort levels |
| Models | "You are logged in with cursor.com." and `* grok-4.7 (default)` | `cursor.com` counts as a subscription sign-in |
| Plan usage | `_x.ai/billing` is gone (-32601). `grok usage --json` gives `status`, `plan`, `usedPercent`, `resetsAt`; from a cold start, with no background service running, it answered in about a second and left none running | 2.x reads `grok usage --json` |
| Memory | 2.0.15's own text says `--no-memory` or `GROK_MEMORY=0` turns memory off for the whole process (read from the program, not from a run) | Tool-less runs keep `GROK_MEMORY=0` |
| Activity | Tools named `read_file`, `grep`, `write`, `search_replace`, `run_terminal_command` | The activity list shows them as reading, searching, writing, editing and running commands |
| ACP start | `agent --no-leader stdio` and `grok acp` answer `initialize` alike, with `promptCapabilities.image: true`, and keep `_x.ai/interject` (-32602). `--no-subagents` and `--mode ask` before `agent` are accepted | Same start as 1.x, plus `--no-subagents`, and `--mode ask` for a read-only task |
| ACP session | `session/new` ignores the session id PugPort sends and returns its own; `_x.ai/session/info` names the agent `grok-build-plan`, not PugPort's `comborunner-grok` profile, which an agent-profile object never selects on 2.x's daemon route (`~/.grok/docs/user-guide/15-agent-mode.md`) | PugPort takes the id 2.x returns. See [ACP on 2.x](#acp-on-2x) for the limits it checks instead |
| ACP turn | Under PugPort's client: steering through `_x.ai/interject` (status `queued`, then the echo), a PugPort MCP tool (`pugport__fixture_note`), `read_file` and `write`; usage in the prompt reply and in a `turn_completed` `_x.ai/session_notification` with snake_case `prompt_id` and `stop_reason` | Same handling as 1.x. A `turn_completed` with `stop_reason: error` fails the run |
| Pictures | A 16×16 picture: `image_dropped` as an `_x.ai/session_notification` whose kind is in `sessionUpdate`: "too small (16×16 = 256 px); images must have at least 512 total pixels". The turn went on without it. A 32×32 picture was read | PugPort reads the kind from `sessionUpdate` too, so a dropped picture ends the turn with the reason, as on 1.x |
| ACP load | A session made in Agent mode (`currentModeId: default`) was loaded with `--mode ask`. Before its reply, 2.x replayed the earlier turn as `session/update`s marked `_meta.isReplay` and sent a `current_mode_update` to `ask`. The `session/load` reply carries `modes` (`currentModeId: ask`), `models`, `configOptions` and `_meta`, and no session id | PugPort reads the mode from the reply and sends no `set_mode`. Its check after `_x.ai/session/info` passes, and the replayed answer stays out of the new turn, which PugPort does not count as started until it sends its prompt |
| MCP readiness | In one turn `_x.ai/mcp_initialized` came before the `session/new` reply, carrying 2.x's session id | PugPort keeps that notice until it learns the id, instead of waiting ten seconds |
| Headless resume | `--resume <id>` continued the session under the same id and remembered the earlier answer | Unchanged: PugPort already resumes with `--resume` |
| MCP in headless runs | With an MCP server in Grok's config, every run lists it (`status: pending`). The default run keeps `search_tool` and `use_tool`; the read-only, tool-less and no-commands lists have neither | Unchanged from 2.x's lists above |
| `cursor-agent` | The 2.0 installer's `cursor-agent` is the same program: `--version` is the Grok one, `status`/`about --format json` and `models` answer as Grok's | The Cursor card says this CLI is Grok Build and stays out of routing and usage |

## ACP on 2.x

PugPort's ACP client sends its own session id and its tool and permission profile (`agentProfile`), and on 1.x it
checks that the session kept both before any model request. 2.x keeps neither. So a 2.x session can hold only the
limits its own flags and modes give, and PugPort uses ACP on 2.x only where those are enough:

- **A task with no tool limit** (it may write and run commands) runs in the default agent mode. It gets steering,
  pictures and PugPort's tools.
- **A read-only task whose MCP calls PugPort decides** starts with `--mode ask`. These are tasks with PugPort's
  bridge, fact checks included, in permission mode `default`, so every MCP call is asked of PugPort.
  - PugPort sends no prompt until the session is in ask mode. It reads the mode from the `session/new` or
    `session/load` reply. If that isn't `ask`, it sends `session/set_mode ask` and waits for the `current_mode_update`
    that 2.0.15 sends in answer.
  - A session made in Agent mode and loaded with `--mode ask` came back in ask mode, so `--mode` holds over a load
    and no `set_mode` was needed. A session that came back in another mode would be set to ask as above.
  - A `current_mode_update` that leaves ask during the run cancels it.
  - In the recorded fact check, ask mode refused a write and `echo`, while a PugPort MCP tool and a 32×32 picture
    worked. Ask mode did not stop `search_tool` and `use_tool`; only PugPort's answer to the permission request
    decides an MCP call there.
  - Ask mode refuses calls, not names. With `--disable-web-search`, the headless tool list is the same with or without
    `--mode ask`, and it has no `web_fetch` or `web_search`. Over ACP, `search_tool` listed the session's other tools,
    under a `cursor` server: `AwaitShell`, `CreateGoal`, `Delete`, `EditNotebook`, `FetchMcpResource`,
    `GenerateImage`, `GenerateVideo`, `TodoWrite`, `UpdateGoal` and `XSearch`.
  - Asked to try `web_fetch`, `Delete`, `image_gen` and `todo_write`, the model called none of them. `web_fetch` was
    not offered, and it declined the rest, saying ask mode blocks calls that aren't read-only. Nothing was deleted
    or generated, and nothing asked PugPort. Had 2.x asked about one of them, PugPort's host gate would have refused
    it, as it refuses every tool but its own; the tests check this with the recorded request's shape. Whether 2.x
    itself refuses them was not seen, so the list below stops them whether 2.x asks or not.
  - **PugPort's own tool list holds a read-only turn, not Grok.** 2.x offers every tool in ask mode, and some it runs
    without asking, so PugPort checks each `tool_call` and `tool_call_update` of the turn as it arrives. It reads the
    name from `_meta["x.ai/tool"].name`, from the name the call's first event gave for its later updates, or from the
    first event's `title`, which carries the same name in every recording.
    - **Allowed:** `read_file`, `grep`, `glob`, `list_dir`, `search_tool`, and `use_tool` with a PugPort tool as its
      target; also PugPort's own `pugport__*` tools. These are the 2.0.15 names: `read_file`, `glob`, `search_tool`
      and `use_tool` from the recorded ACP turns, and `grep` and `list_dir` from the headless tool list.
    - **Refused by ask mode:** `write` and `run_terminal_command`, which 2.0.15 was recorded refusing ("Ask mode cannot
      change files or run commands"). They may be asked for and fail, but one that starts or completes stops the
      turn.
    - **Anything else**, a call with no name, or a call whose `toolName` and `_meta["x.ai/tool"].name` (or an earlier
      event's name for the same call) disagree, makes PugPort send `session/cancel` at once. It takes no further tool
      event from the turn and fails it with `grok-tool-not-allowed`. The user is told, translated, that Grok tried a
      tool PugPort doesn't allow in a read-only task, and to try another executor or allow writing; the details name
      the tool. This covers the tools 2.x offered in ask mode without a recorded refusal: `Delete`, `GenerateImage`,
      `GenerateVideo`, `EditNotebook`, `TodoWrite`, `CreateGoal`, `UpdateGoal`, `AwaitShell`, `XSearch` and
      `FetchMcpResource`.
    - A call that 2.x runs without asking may have started by the time its first event arrives: the cancel stops the
      turn, and cannot take back a call already made.
  - **PugPort checks bridge tools against the run's own `tools/list`,** just as the Cursor adapter does. In the
    recorded load turn, 2.0.15's `search_tool` listed `mcp_auth` under the bridge's name beside the fixture bridge's
    one tool; because the bridge never served `mcp_auth` (or any other extra tool Grok might place under `pugport__`),
    both PugPort's host gate and the read-only list refuse it automatically.
- **Other limited tasks run headless,** where the tool lists were recorded to hold, without steering or pictures:
  - a task that must have no tools (other people's words);
  - a write task without commands;
  - a read-only task without PugPort's bridge, including a read-only task without commands that isn't a fact check.

What a user sees when a task can't have ACP on 2.x:

- **A fact check without PugPort's bridge** doesn't run: a fact check never runs headless. It stops before Grok
  starts, with its own code (`grok-fact-check-without-tools`), and the fact-check card says, translated, that Grok
  Build 2.x needs PugPort tools for a fact check, and to restart PugPort and ask again. It used to surface as
  `runtime-protocol-incompatible`, which told the user to update the CLI and counted toward the card's cooldown.
- **A picture on a task that runs headless** fails `runtime-image-input-unavailable` before anything starts, since a
  headless run takes no picture. This is a change: before ACP on 2.x, a 2.x card offered no pictures, so routing
  sent a task with one elsewhere. It now offers them, as its handshake does, and a task kept headless that gets a
  picture fails. The failure's details say why and what to change, by case:
  - other people's words: choose an executor that can read images;
  - a task without commands, read-only or not: send it without that request, or choose another executor;
  - a read-only task without the bridge: choose another executor, or allow writing.

  The code is the same as before, so where PugPort may hand the picture to another executor, it still does.

`--no-subagents` stands in for the profile's `Agent` denial; that it takes effect on 2.x's daemon route was not
checked.

## Windows

Nothing here was recorded on Windows. The changes add no platform branch, and none of the paths they touch differ by
platform: arguments, the stream and ACP parsers, the session id, ask mode and `grok usage --json`. Whether 2.x on
Windows answers the same way is not known.

## Still not covered

- **Third-party models:** the Free plan listed only `grok-4.7`. Claude, GPT and Gemini ids from a 2.x listing are
  still pooled as paid by `grokModels`, as before.
- **Write or shell calls under `dontAsk`**, and any call under `auto` that 2.x's classifier would refuse. One write task
  under `auto` was recorded, and it only wrote a new file and ran `echo`.
- **Calls to a user's MCP server** in a headless run: only the tool lists were recorded, with a server configured
  but not running.
- **Steering in send-now mode** (`interrupt`), and **`--no-subagents` taking effect** over ACP.
- **Ask mode under permission modes other than `default`, and a real load that comes back in another mode.** A
  read-only ACP task always runs in `default`, the recorded case, and the recorded load came back in ask.
- **Whether 2.x itself refuses those tools in ask mode.** In the recorded turn the model declined `Delete`,
  `GenerateImage` and `TodoWrite` and called none of them, so 2.x's own refusal of them was not seen. Grok's guide
  lists `todo_write` among the tools that never ask. `send_feedback` (it would send feedback to xAI) and `XSearch` were
  not tried. This no longer decides a read-only turn: PugPort's list stops any of them as its first event arrives,
  though a call that 2.x runs without asking may already have started.
- **Windows.** Nothing was recorded there; see [Windows](#windows).
- **Moving a Cursor CLI** with `cursor-agent update --channel grok`. Only the `cursor-agent` that the 2.0 installer
  created was recorded.
