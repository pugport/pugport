# Grok Build 2.x

Grok Build 2.0 merged the Grok CLI and the Cursor CLI into one program (`grok --version` ends in `[unified]`).
PugPort recognises 2.x by its version and handles it apart from 1.x. 1.x keeps the arguments, stream parser,
ACP session and billing read it had before ([issue #136](https://github.com/pugport/pugport/issues/136)).

## What was recorded

Grok Build **2.0.15** on macOS (arm64), 2026-12-09. The account was a Free plan that the CLI reported as
"logged in with cursor.com". The CLI ran in an isolated home folder, and a scratch project held one text file.

- **Prompts:** eight tiny headless prompts, one ACP turn, and four starts that were stopped at the line where the CLI
  lists its tools.
- **No prompt:** `--help`, `models`, `about --json`, `usage --json` (also from a cold start), ACP handshakes and
  PugPort's ACP session setup.
- **Cost:** 14% of the plan's daily limit.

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
| ACP start | `agent --no-leader stdio` and `grok acp` answer `initialize` alike, with `promptCapabilities.image: true`, and keep `_x.ai/interject` (-32602) | See the next section |
| ACP session | `session/new` ignores the session id PugPort sends and returns its own; `_x.ai/session/info` names the agent `grok-build-plan`, not PugPort's `comborunner-grok` profile | 2.x runs headless only, see below |
| `cursor-agent` | The 2.0 installer's `cursor-agent` is the same program: `--version` is the Grok one, `status`/`about --format json` and `models` answer as Grok's | The Cursor card says this CLI is Grok Build and stays out of routing and usage |

## Why 2.x runs headless only

PugPort's ACP client sends its own session id and its tool and permission profile (`agentProfile`). Before any model
request it checks that the session kept both. On 2.0.15, `session/new` returned a different session id. `_x.ai/session/info`
then reported 2.x's own agent instead of PugPort's profile. PugPort cannot confirm a read-only or tool-less limit
there, so its check refuses the session, as it does for a strict harness on 1.x.

Headless runs on 2.x were recorded keeping their tool limits, so every 2.x task runs headless. Until a profile
check that 2.x passes is found, a 2.x card offers:

- no steering while a task runs;
- no image input: a task with pictures goes to another card, or stops when Grok is pinned;
- no PugPort tools;
- no Grok fact checks.

The card's note says so. A candidate to try later is `grok agent --agent-profile <file>`; it was not recorded.

## Not recorded

- **Third-party models:** the Free plan listed only `grok-4.7`. Claude, GPT and Gemini ids from a 2.x listing are
  still pooled as paid by `grokModels`, as before.
- **Write or shell calls under `dontAsk`**, and any call under `auto` that 2.x's classifier would refuse. One write task
  under `auto` was recorded, and it only wrote a new file and ran `echo`.
- **Resuming a headless session** (`--resume`), MCP servers in headless runs (a read-only run with an MCP server
  configured), and Windows.
- **Moving a Cursor CLI** with `cursor-agent update --channel grok`. Only the `cursor-agent` that the 2.0 installer
  created was recorded.
