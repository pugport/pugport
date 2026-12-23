# Local redaction (work mode `hybrid`)

Local redaction splits one chat between two models. A **cloud model** reasons, plans, searches the web and writes the answer. A **local model** on your Mac reads and changes your files. A **privacy gate** on the Mac decides what the cloud model may see.

Local redaction is available on **macOS only**. On Windows and Linux the mode isn't offered, the settings section isn't shown, and nothing else changes.

## Turn it on

Choose **Local redaction** under the message box, in a new task or a chat you already have. PugPort finds a local model on this Mac (oMLX, Ollama, LM Studio, or a custom address on `127.0.0.1` or `localhost`), turns its card on and pairs it with Claude or a paid API. Choosing it again turns it off.

**Nothing is loaded when you turn it on.** PugPort reads which models are on the Mac from their folders and picks one that fits its memory. The model opens when you send a message. PugPort closes it again after two minutes without use (Settings › Models and quota changes this), as soon as you turn Local redaction off, and when you quit, even while it is still loading. A server you started yourself is never stopped. LM Studio lists its models only while it runs, so PugPort may start it to look; Ollama.app and LM Studio.app have no stop command PugPort can use, and unload models by their own settings.

If no local model fits, the button is grey. Click it to see which sizes suit this Mac's memory, and choose **Find one with AI** to have a connected AI search for a model and set it up. The request is written in the message box first; you read it and send it.

To choose the two models yourself, open the mode menu, choose **Models: … · Choose…**, pick them and choose **Use these two**.

The chip then shows the pair, for example _Local redaction · Claude · Local + oMLX_. The pair is saved on the chat and stays on this Mac. To change it, open the mode menu and choose **Models: … · Choose…**.

### Which cards can take a side

- **Cloud model:** a Claude Code card, or a paid or non-logging API card. These are the executors PugPort can start with no access to your files.
- **Not offered as the cloud model:** Codex, Cursor, Grok, Antigravity and other CLIs, because they read local files themselves; free sources that may log what they receive; local models. The picker lists each with the reason.
- **Local model:** a card for a model server on this Mac that is turned on.

PugPort picks the pair once, when you turn Local redaction on, and never replaces a card after that. If the cloud card can't take a turn, the turn stops and says so. The local model checks what goes to the cloud, so if its server can't be started, the turn stops before anything is sent. If the local card stops answering during a turn, the cloud model is told the local model is unavailable and reports that; the work isn't sent anywhere else.

## What happens in a turn

1. **Your message is checked on the Mac.** The local model reads what you wrote and marks names, addresses and similar details. Rules mark card numbers, ID numbers, keys, email addresses, phone numbers, bank account numbers and paths that contain your user name.
2. **The cloud model gets masked text.** Everything PugPort sends it (your message, the earlier turns, project notes, tool results) passes the gate first. A masked value becomes a token such as `[[PERSON_1]]` or `[[CARD_1]]`. The same value gets the same token for the whole chat.
3. **The cloud model asks the local model for file work.** It has one tool for that, `ask_local`. PugPort puts the real values back into the task, and the local model does it in your project folder. It's read-only unless you allowed changes in this chat and the cloud model asked for a change.
4. **The local answer is checked before it goes back.** The full answer stays on the Mac, in the chat's sub-task. The cloud model gets the masked version.
5. **You read real values.** PugPort puts the values back into the cloud model's answer as it streams.

Under the answer, one line shows which card ran where and what the gate did, with counts only: _Local redaction · Cloud Claude · Local · Local oMLX · Privacy gate: Mask Names ×2 · Card numbers ×1_.

### When the local model can't check in time

Text the local model hasn't read isn't sent with rule-based masking alone. It isn't sent at all:

- **Your message and the chat's recent text.** The turn stops with a notice. Send the message again once the local model is running. Text it already checked isn't read again, so the next try continues where this one stopped.
- **A message you type while the cloud model works.** It isn't added to the running turn. It's sent as the next turn, which checks it first.
- **The local model's answer to `ask_local`.** The cloud model is told the answer was held back and asks again with the task's id. The local model doesn't redo the work; only the check runs again.
- **A notice for the cloud model**, such as a sub-task report. It waits for a later tool result. The cloud model is told once per turn that a message is waiting, however many tool results go by.

The local model gets more time for longer text, about 10 seconds for every 4,000 characters, and up to three minutes for one turn. A turn starts only once an oMLX server has loaded its model, whoever started the server. The first request after the local model sat idle for five minutes gets two extra minutes, because Ollama and LM Studio load a model on its first request and any of them may unload an idle one.

## What the cloud model can and can't do

The host enforces this, not the prompt.

- **No files.** The cloud run starts in an empty folder that belongs to the chat, not in your project, so no `CLAUDE.md`, `AGENTS.md` or Git repository is there to load.
- **Claude Code** starts with no built-in tools (`--tools ""`), only PugPort's own MCP server (`--strict-mcp-config`), no user, project or local settings files (`--setting-sources ""`, so no hooks or extra MCP servers from them), and no skills or slash commands. PugPort reads the tool list Claude reports at startup and stops the run if it contains anything else.
- **API cards** start with no file, command or code tools and no context files.
- **PugPort tools come from a fixed list:** `ask_local`, `web_search`, `web_fetch`, `ask_user`, `set_plan` and `report_outcome`. Every other PugPort tool is refused for the cloud side, even when called by name: file finders, document readers, Git, organizing and recycling, GitHub and connectors, delegation and external MCP servers. A tool added to PugPort later stays hidden until it's put on the list.
- **No attachments.** Files and pictures you attach aren't sent. The cloud model gets their names and paths (masked like everything else) and asks the local model to read them. A local model whose server says it reads pictures (for example an oMLX model listed as `vlm`) opens a picture itself; a text-only one can't, and no other model describes it. The local model reads PDF, Word, Excel, PowerPoint, RTF and text files on the Mac with macOS's own readers and PugPort's, with nothing to install.
- **No other route.** The turn runs only on the cloud card you picked. Account relays, fallbacks, reviewers, image generation, other devices and `@@` participants are off in a Local redaction chat. Sub-tasks run only on the local card.

The local model gets the project folder, PugPort's file readers and nothing that reaches the network through PugPort: no web search, no delegation, no connectors. It reads with Pi's file tools and, when the chat is writable and the cloud model asks for `write`, edits with them. It never gets commands (no shell, even in a trusted project), because a command could send the real values off the computer.

## Privacy gate settings

**Settings › Privacy gate** (macOS only) sets what happens to each kind of detail:

| Detail | Choices |
| --- | --- |
| Keys and credentials, ID numbers, Card numbers | Always masked |
| Bank account numbers, Email addresses, Phone numbers, Local paths with user names, Postal addresses, Names | **Mask** (default), **Ask each time**, **Allow** |

- **Ask each time** applies to the local model's answers. A card in the chat lists the details, shortened, and waits one minute. No answer means they're masked. A detail of that kind in a message you type is masked without asking.
- A value you allowed stays allowed for that chat. A value that was masked once stays masked for that chat.
- After you make a setting stricter, the local model reads the chat's recent text again, so details it let through before are masked from the next turn on.
- Loosening a setting needs your confirmation in the desktop window, like other safety settings. The settings stay on this Mac.

## What never leaves the Mac

- The contents of your files, unless the local model put them in its answer, and then only after masking.
- Attachments and pictures.
- Values the gate masked: the cloud model sees the token, never the value.
- The table that maps tokens to values. It's a separate file per chat in PugPort's data folder (`hybrid-vaults`), readable only by your account, and isn't part of account sync. An incognito chat keeps it in memory only. It's removed when the chat is permanently deleted.
- The chat's words don't go to Task Router or router training, and the chat is kept out of memory. Memory stays off for the chat until you turn it on again in Normal mode.

## What does leave, and the limits

- **The cloud model sees masked text and the local model's masked answers.** Budgets, dates, job descriptions and anything else that isn't a listed kind of detail go through as written.
- **Detection is heuristic.** Rules catch well-formed numbers and addresses. Names and postal addresses depend on the local model, which can miss some. A name it marks is masked wherever it appears as a whole word, short ones such as _Amy_ or _Li_ included. A name of five letters or more, or of several words, is also masked in lowercase and in capitals (_margaret_, _AMY CHEN_), unless it is an everyday word such as _white_ or _price_. A shorter name is masked as written and in Title-case only, since _min_, _song_ or _MAX_ are more often words or code; a two-letter name only as written. Once a full name is masked, each part of it of four letters or more is masked too, but a short part on its own (_Li_ from _Li Wei_) and a name nobody marked pass. Check anything important yourself, and prefer asking for facts over asking for whole documents.
- **What the local model reads.** Before each turn it reads the recent turns of the chat (your messages and the answers, including turns from before Local redaction was on, however long), its own earlier answers, the reports of its sub-tasks and the names of attached files, once each. A very long text is read in parts, and a part it has read isn't read again, so text too long for one turn's time limit takes another try or two. Project notes, web pages and other tool results get rule-based masking plus everything the chat has already learned.
- **Switching to Local redaction mid-task.** A task that started in another mode keeps running as it started, but a message you type after the switch isn't added to it; it runs as a new Local redaction task. A task from another mode, Normal included, can't be continued in a Local redaction chat: **Continue** on it says so, and typing _continue_ starts a new Local redaction task instead.
- **The local model's answer is trusted to be about your files.** The gate masks details in it; it doesn't judge whether the rest should be shared.
- **Web search.** Queries the cloud model writes go to the search provider. Tokens in a query stay tokens. A search you start yourself with `/search` sends your words as typed.
- **Claude Code's own account-level behavior** is outside PugPort: its sign-in, its telemetry, and the user-level instructions and managed policies the CLI loads by itself.
- **Leaving Local redaction.** Switching the chat back to Normal sends later turns, with the chat's history, to whichever executor answers, unmasked.
- **Account sync.** If you turned on account sync, the chat's messages sync like any other chat's. The pair, the privacy settings and the token table don't.
- **Side chats** can't be opened from a Local redaction chat, because a side chat has no mode and would read the main chat unmasked.

See also: [Work modes](WORK-MODES.md) and the [Mac desktop notes](MAC-PORT.md).
