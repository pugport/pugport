# Backend performance

`scripts/bench-backend.mts` measures how busy the backend's event loop is and how fast it answers under a fixed,
desktop-like load. It starts the real backend (`src/server/main.ts`, every route and background service) on synthetic
data in a temporary folder. It sends no model requests, uses no accounts and needs no network: the backend runs with
`PUGPORT_UNDER_TEST=1`, which blocks outside requests and external programs, and its only enabled executor is a mocked
Codex CLI written into the temporary folder.

## Run it

```sh
node --import tsx scripts/bench-backend.mts
```

A run takes about three minutes: seeding and startup (20–30 s), 30 s of warm-up under load, 120 s measured, and
shutdown. It prints a summary and writes the full result as JSON to `reports/` (ignored by Git). Compare several runs
with `--aggregate`, which prints the median and range of the main figures:

```sh
node --import tsx scripts/bench-backend.mts --aggregate reports/bench-backend-*.json
```

| Option           | Default         | Meaning                                                                                       |
| ---------------- | --------------- | --------------------------------------------------------------------------------------------- |
| `--duration <s>` | 120             | Measured window.                                                                              |
| `--warmup <s>`   | 30              | Load runs, but nothing is recorded. Covers startup maintenance and JIT warm-up.               |
| `--rate <x>`     | 1               | Multiplies every polling frequency (2 = twice as often).                                      |
| `--scale <x>`    | 1               | Multiplies the synthetic data size.                                                           |
| `--tasks <n>`    | 3               | Concurrent mocked tasks, each in its own conversation. 0 measures polling alone.             |
| `--sse <n>`      | 2               | Open `/api/events` streams.                                                                   |
| `--root <dir>`   | this checkout   | Run another checkout's backend with the same load (it needs its own `node_modules`).          |
| `--out <file>`   | `reports/…json` | Where to write the JSON result.                                                               |
| `--cpu-profile`  | off             | Also record a CDP CPU profile of the measured window (`.cpuprofile`, opens in Chrome DevTools). |
| `--no-cdp`       | off             | Start the backend without the inspector; only client-side response times are reported.       |
| `--keep`         | off             | Keep the temporary data folder for inspection.                                                |

## What is measured

**Event-loop utilization (ELU)** of the backend's main thread: the share of wall time the loop spent running
callbacks rather than waiting for I/O. 100% means the loop never idled, so every request queued behind other work. The
benchmark starts the backend with `--inspect=127.0.0.1:0` and reads Node's `performance.eventLoopUtilization()` inside
the backend through a Chrome DevTools Protocol session (`Runtime.evaluate`): once when the measured window starts,
every 5 s, and when it ends. The headline ELU covers the whole window; the 5 s readings show how steady it was.

This needs no measurement code in the backend, so the same benchmark runs unchanged against older builds. The
session only evaluates these short expressions and never enables the debugger. A `--no-cdp` run reports only the
client-side response times and can be used to check that the session adds no visible cost; that check has not been
run for the results below.

**Event-loop delay**: `perf_hooks.monitorEventLoopDelay` with a 10 ms timer, enabled for the window, reported as the
delay beyond the timer period (p50, p90, p99, max). **Process CPU**: `process.cpuUsage()` over the window divided by
wall time, all threads included.

**HTTP response time**, measured by the client from sending a request until the last byte of the body arrived, per
endpoint group and for all requests together. Only requests that start inside the measured window count.
Percentiles use the nearest rank (p99 of 1000 samples is the 990th smallest). A poller that is still waiting for its
previous answer skips its tick, like the UI does; skipped ticks are reported.

**Also reported:** SSE bytes and events received, the mocked tasks' outcomes, backend memory, the client's own ELU (a
busy client would inflate the response times) and the 1-minute load average before and after the run.

## Data

The owner-scale dataset from [tests/helpers/owner-scale-data.ts](../tests/helpers/owner-scale-data.ts), the same
data the startup test uses: 180 projects and 180 conversations (one deleted), 800 tasks with one user message each
(619 of them settled delegated subtasks) and 3,000 completed runs with 800 characters of output each. The benchmark
creates a folder for each project and, through HTTP like the UI, three more projects and conversations for the
mocked tasks. `--scale` multiplies the counts.

## Load

At `--rate 1` the client sends about 8 requests per second and keeps two SSE streams open. Polling intervals are the
clients' own:

| Group          | Requests                                                           | Every   | Client that does this                               |
| -------------- | ------------------------------------------------------------------ | ------- | --------------------------------------------------- |
| `state`        | `GET /api/state`                                                   | 2 s     | UI reload after actions and reconnects; desktop app |
| `tray`         | `GET /api/tray`                                                    | 4 s     | Tray (`src/electron/tray.ts`)                       |
| `health`       | `GET /api/health`                                                  | 15 s    | Backend watchdog (`src/electron/backend.ts`)        |
| `ui-release`   | `GET /api/ui-release`                                              | 10 s    | UI update check (`src/ui/ui-update.ts`)             |
| `extensions`   | `GET /api/extensions?language=en`                                  | 5 s     | Skill list in the conversation panel                |
| `work`         | `GET /api/conversations/:id/work` and `…/work/peers`               | 5 s     | Conversation work panel                             |
| `conversation` | `GET /api/conversations/:id`, then its `…/presentations?workflows=` | 3 s     | Opening conversations in the sidebar                |
| `send`         | `POST /api/conversations/:id/messages`                             | per task | Sending a message (queued, chat mode, mocked Codex) |
| `presentation` | `GET /api/workflows/:id/presentation`                              | 0.5 s   | A running task's live steps (`ConversationTurn`)    |
| SSE            | `GET /api/events`, two streams                                     | open    | Main window and one more window                     |

The desktop UI receives state over SSE and fetches `GET /api/state` only on connecting and after actions; the
fixed 2 s rate stands for those reloads across windows and is the heaviest polled request.

Three task loops run side by side, each in its own conversation. A loop sends a message routed to the mocked Codex
executor, polls that task's presentation every 0.5 s while it runs, reads the conversation once when it has finished,
pauses 1 s and sends the next. The mocked executor streams 80 text deltas 50 ms apart (4 s), then completes, so
about three tasks are always running and the backend handles about 60 run events per second: it saves the runs,
pushes `run` events to both streams and rebuilds the state it broadcasts.

## Reading the numbers

- ELU is the share of time the backend could not answer at once. At 50%, a request arriving at a random moment finds
  the loop busy half the time; the queueing delay that adds grows quickly as ELU approaches 100%.
- Response-time p99 at this rate rests on roughly 1,000 requests per run, so a handful of slow requests decide it.
  Compare medians across several runs, not single runs.
- `state` and `conversation` requests serialize large JSON; their times track ELU most closely.
- Event-loop delay p99 and max show the longest single blocks; ELU shows the total.

## Noise sources

- **Other work on the machine.** For the results below, a run started only when the 1-minute load average was at
  most 12 (first round) or 16 (later rounds) on a 30-core machine, and a run that ended above 16 would have been
  discarded and repeated (none was). The JSON records the load before and after.
- **The client runs on the same machine**, together with the mocked executor processes. Its own ELU stays at a few
  percent; check it in the JSON.
- **Apple silicon scheduling and thermals**: performance and efficiency cores, frequency changes.
- **Disk**: the data folder is in the OS temporary folder; SQLite commits go to that disk.
- **Startup work** (TypeScript loading, background maintenance) happens before or during warm-up; the 5 s ELU
  readings show whether any of it reached the measured window.
- **Dependencies**: a checkout runs with whatever `node_modules` it has. Note which install was used.

## Results

Measured 2026-12-03 on an Apple M5 Ultra (30 cores, 96 GiB), macOS (Darwin 27.2.0), Node v24.22.2, with the
default options (scale 1, rate 1, 3 mocked tasks, 2 SSE streams, 30 s warm-up, 120 s measured). Builds were run
interleaved so that slow drift in the machine affects them alike. 1-minute load average at the start of the runs:
2.6–11.9.

| Build | Runs | ELU, median (range) | Loop delay p99, median | HTTP p50 | HTTP p95 | HTTP p99, median (range) | `GET /api/state` p99, median |
| --- | ---: | --- | ---: | ---: | ---: | --- | ---: |
| `main` at `ec6ec29` | 5 | 13.1% (12.3–16.3%) | 34 ms | 5.8 ms | 28 ms | 46 ms (45–55) | 56 ms |
| Oldest public commit `ce1b940` | 3 | 12.5% (12.4–15.4%) | 34 ms | 5.7 ms | 32 ms | 53 ms (47–67) | 58 ms |
| Earlier internal build, before a set of event-loop fixes (November 2026) | 3 | 13.1% (12.9–16.6%) | 36 ms | 5.7 ms | 32 ms | 48 ms (47–73) | 52 ms |
| The same build after those fixes | 3 | 12.9% (12.2–17.0%) | 33 ms | 5.8 ms | 28 ms | 47 ms (45–145) | 55 ms |

HTTP percentiles are over all requests of a run (about 960 per run); the table gives the median across runs. The
widest single-run maximum (145 ms p99 in one "after" run) came with a 40% five-second ELU spike that the other runs
of the same build did not show.

What this shows, and what it does not:

- On this Mac, under this load, the backend's event loop is busy about 13% of the time and 99% of requests finish
  within about 46–55 ms.
- The builds before and after the November event-loop fixes measure the same here. An earlier figure of 39% busy
  time came from the owner's Windows PC with real data and is not recorded in this repository. The fixes made then
  removed Windows process-creation stalls under real-time virus scanning, and whole-table scans whose cost grows with
  data size and machine speed. Neither shows up on this Mac with this synthetic data, so this benchmark does not
  reproduce that figure. A Windows run has not been made.
- Startup-only runs (`--warmup 0 --duration 60`) gave the same picture: ELU 12.8–13.8% and HTTP p99 41–45 ms for
  the before, after and `main` builds, one run each.
