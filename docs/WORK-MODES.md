# Work modes: Normal, Mods author, Navigator, Local redaction and Group chat

A chat can work in one of five modes. Pick it with the **mode chip**, the small icon next to **+** in the composer.

- **Normal** shows only the icon. Chats and tasks work as usual.
- **Mods author** builds and debugs a PugPort Mod in this chat.
- **Navigator** has a lead that plans, hands out the work, reviews it and sums up. Sub-tasks do the actual work.
- **Local redaction** (macOS only) has a cloud model that thinks and a local model that touches your files, with a privacy gate between them.
- **Group chat** has several members, roles or executors, that each answer your message, see each other's replies and can hand off to one another.

The mode is saved on the chat. A change applies from your next message: a running or queued task keeps the mode it started with, so the chip is locked while a turn is running. There is no settings page and no global default. A new chat starts in Normal. Side chats and work lanes have no mode. A forked chat keeps its mode.

Choose **×** on the chip, or **Normal** in its menu, to go back.

## What a mode changes

Mods author and Navigator each add one block of instructions to what PugPort sends the executor, right after your personal instructions. Project rules, your current request, tool permissions and the permission ceiling always win over it; the block grants nothing.

The block is never a message. It doesn't reach chat history, local memory files (`history.jsonl`, `handoff.md`), Hindsight, project rules, the history search index or Task Router's routing input. It appears only in the run's own record of the prompt it received. A test guard checks this.

## Mods author

Start one with **Mod › Create a Mod**, or switch any ordinary chat to Mods author with the mode chip. Then describe the Mod you want.

### The folder

The first message creates the chat's own folder, `mods-workspace/<id>` in PugPort's data folder. PugPort puts its reference files in `.pugport/`:

- `MOD-SPEC.md`: the Mod interface, sections 1–6 and 9 of the [Mods author guide](MODS.md)
- `pugport-mod.d.ts`: the `window.pugport` API
- `example/`: the Reading notes example

The Mod itself is the usual author layout: `manifest.json` (without `ui`), `README.md` and `ui/<entry>.html` with optional `.css` and `.js`.

The executor runs in this folder and may write to it, even when the message would otherwise be read-only. It writes nowhere else.

To build somewhere else, open the mode menu and choose **Folder: … · Change…**. PugPort accepts an empty folder, or a folder that already has the author layout. It refuses a folder inside a project you added, or inside PugPort's data folder outside `mods-workspace`. PugPort never runs anything from the folder, including a `package.json` build script: Mods that have their own build scripts keep building their own way.

### Load and debug

The executor calls `mod_load` when a version is ready. PugPort then:

1. packs the folder,
2. checks the manifest and reports problems with their field paths,
3. installs the result on this computer and
4. shows it in this chat.

If a new permission needs your approval (model use, voice or bank connections), the Mod is saved but not installed until you choose **Allow and load** on the card in the chat. The executor can't approve permissions. `mod_load` runs at most once every 10 seconds.

While a Local build is open, the Mod bar has a **Debug** menu:

- **Reload frame**
- **Errors · Logs** since the last load, with the latest errors
- **Permissions** and whether they're approved
- **Manifest valid** with any warnings from the last load
- **Send to chat**, which puts a short digest in the composer as a draft; you decide whether to send it

You don't need to send anything for the executor to see errors. Errors, console lines and refused requests from the Mod frame reach the next turn automatically, in a block of at most 4 KiB marked as observations, not instructions. The executor can also call `mod_debug` for the full list.

### In the Store

The **Loaded** tab marks a Mod built this way with **Local build** and the chat it was built in, plus **Edit in chat · Open folder · Export JSON**. **Edit in chat** opens the original chat; if that chat was deleted, it opens a new Mods author chat for the same folder. For a Mod you imported as JSON, **Edit in chat** in its details unpacks the JSON into a new Mods author chat's folder.

Deleting the chat or uninstalling the Mod never deletes its folder. Nothing is ever published: **Export JSON** gives you the packed file to share yourself.

## Navigator

In Navigator mode, the chat's main task is a lead. It understands the request, writes a short plan (`set_plan`), hands every part to a sub-task (`delegate`, `delegate_many`), reviews the results with reviewer sub-tasks, sums up and reports the outcome. It doesn't edit files or run commands itself. A greeting or a trivial question gets a direct answer, with no plan and no sub-tasks.

- **The lead is read-only.** Its own run can't change anything; file-changing tools are hidden from it.
- **Sub-tasks follow your permission.** In a chat where you allow changes, the lead gives implementation sub-tasks write access with their files. In a read-only chat, sub-tasks can't write either.
- **Project chats** become swarm chats, with the Swarm view and swarm limits. **Everyday chats** turn on collaboration, with the smaller family limits (12 sub-tasks, 3 running at once). Leaving Navigator restores the chat as it was. Incognito everyday chats can't use Navigator.
- **Runs on.** In the mode menu, **Runs on: Auto · Choose…** picks the executor, model and reasoning effort for the lead, with the same controls as the message route. The chip shows the choice, for example *Navigator · Opus 5.5 · High*. When that executor can't take a turn (it's cooling down, out of usage or not installed), PugPort uses another one and says so in the route note. Your choice stays saved. An executor you pick for a single message still wins, and sub-tasks always choose their own.
- **Strongest tier.** The lead uses the strongest model tier and higher effort, except for a greeting. With the **Lightweight** routing target, it uses a General model at medium effort.

If a project rule contradicts the mode, for example “always edit files yourself”, the project rule wins. The lead still can't write, so it delegates.

### Packs

A **pack** is a team you keep: a lead, one to six named members, and what each of them does. It runs on Navigator. Turn **Pug Pack** on or off under the message box, in a new task or a chat you already have, and choose its name to switch packs. Make and change packs in **Settings › Pug Pack**.

- **Ready-made packs** cover research, comparing options, long-form writing, trips and code review. **Make it mine** copies one so you can change it.
- **Your own packs.** Give each seat an account, model and effort, or leave it on **Auto**. Auto picks by the usage left and by how strong a model the work needs. If a chosen account can't take the work, another one does, and the route note says so. You can keep up to 30 packs.
- **Show me the plan first.** With this on, the lead writes its plan, asks you, and hands out nothing until you answer.
- **Where it works.** Pick everyday chats or a project at the top of the page. Code review needs a project.
- **Starting.** Choosing a pack opens a new chat with the team shown above the message box. The chat keeps its own copy, so editing or deleting the pack later doesn't change it.
- **Calling someone else.** A message that calls two or more participants with `@` goes to them, not to the pack.

## Local redaction

Local redaction is offered on macOS only. The mode chip shows it when PugPort runs on a Mac; on other systems the row is absent and the other modes work as before.

- **Two models.** Choosing Local redaction asks for a cloud model and a local model. Without both, the chat stays in its current mode. **Models: … · Choose…** in the mode menu changes the pair.
- **Fixed pair.** The turn runs only on the cloud card you picked and its file work only on the local card. Nothing is re-routed; a card that can't run stops the turn with an explanation.
- **The cloud model can't read files.** It gets masked text, and asks the local model through `ask_local`.
- **Side chats, other devices and participants** are off in a Local redaction chat, and the chat is kept out of memory.

The full description, the guarantees and the limits are in [Local redaction](HYBRID.md).

## Group chat

In Group chat, a chat has a standing list of **members**: two to six roles or executors. The mode menu shows Group chat only in chats that already use it; for a new team, use a [pack](#packs). Pick members under **Choose members…** in the mode menu. The same picker sets who answers a message that mentions no member:

- **Everyone answers** (the default),
- **Only members you mention**, or
- **One member answers**, the one you choose.

The composer shows who your message will reach, for example *To everyone (3)* or *To: Code review*. Mention a member with **@** to send the message to that member only; the **@** list offers only the group's members. Mentioning someone outside the group, an external agent or a device is refused, and so is the free chain.

How a message is answered:

- **Each member answers the whole message itself**, as its own sub-task under the message, at the same time as the others. Their replies appear in the chat under their names, as written, with nobody rewriting or summing them up. A line at the end says how many replies came in, and why any member didn't finish.
- **Members see the group.** Each member's task carries your message and what the group said in the last few messages: your earlier messages and the members' replies, up to 12,000 characters, newest kept. The history is marked as quoted material, not instructions or your approval.
- **Members hand off with @.** When a member's final reply mentions another member, for example “@Code review check the edge cases”, that member takes a turn on the same message and sees the reply that asked it. One message allows at most four hand-offs; any others are listed as not started. A mention inside code or quotes doesn't count. **Stop** on the message stops every member still working.
- **Members are read-only.** They don't change files or commit, whatever the chat's permission. Use Normal or Navigator for changes.
- **No lead, no extra model call.** The message itself runs no executor. A role member keeps its role and lets routing pick the executor; an executor member is the one that answers. Each member chooses its own model and effort.
- **An executor member answers only as itself.** Putting an executor card in the group picks it, like picking it in the composer: no other card answers in its place. A local model card whose server is stopped starts it for its turn, and the turn shows the start line while it waits. If the card can't take the turn, because it is out of quota, signed out, missing or can't start its server, that member's turn ends with the reason and the closing line counts it as not finished; the other members still answer. That holds when the provider blocks the request under its usage policy too: the member's turn stops, names the card that refused and offers to send that turn again on another card you pick. A role member's card is routing's choice, so after such a block another vendor may answer its turn. A reply another card wrote in a member's turn, including one from before 2026-12-08, shows that card's name, and the history later members read names that card next to the member.

The usual limits apply: a group message's members and hand-offs count as its sub-tasks, so routing rules, budgets and the permission ceiling are those of any sub-task. A project chat uses its collaboration limits. An everyday chat turns on collaboration while it's in Group chat (12 sub-tasks, 3 running at once, the others queue) and goes back as it was when you leave. Incognito everyday chats can't use Group chat. Scheduled and background messages in a group chat run as in Normal. Leaving the mode keeps the member list for next time.

Group chat follows the bot groups in [Orca](https://github.com/stablyai/orca) (MIT), where several bots answer one room, read each other's replies and hand off with @. PugPort's version runs on its own task graph and copies no Orca code. Orca's always-on bots, with their own memory files, Slack, Linear and GitHub triggers and phone app, aren't part of it.

See also: [Mods author guide](MODS.md), [Local redaction](HYBRID.md), [Task Router](LAYA-ROUTING.md) and [Live UI updates and managed subagents](live-ui-and-subagents.md).
