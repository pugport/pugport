# Bots removed

Date: 2026-12-22
Issue: none; owner instruction in a working session
Owner ruling: The owner decided on 2026-12-22 that Bots are unnecessary and asked for them to be deleted, while keeping Pug Pack (狗群模式).
Decision:

1. Remove the Bots product feature: the sidebar section, the Bot page, the create dialog and its templates, the home starter that creates a Bot, the `/api/bots` routes and the Bot service.
2. Keep Pug Pack with its pixel pug avatars, scheduled routines (定时任务), the external agents called with `@@` (Muse, Grok Bot, paired devices; Muse and Grok Bot were [removed later the same day](2026-12-22-remove-external-agents.md)), the Slack gateway and the GitHub maintainer bot.
3. Leave stored records alone. `bot`, `bot-tombstone`, `bot-run` and `slack-event-bot` records are neither read as Bots nor deleted.

What happens to things Bots had set up:

- A routine that a Bot created is an ordinary routine. It keeps its schedule, role, permission and confirmation setting, and is listed under 定时任务, where it can be run, stopped, edited, paused and deleted. If its custom role no longer exists, it runs without a role and read-only.
- Slack Bots no longer apply. Every channel follows the Slack gateway's own admission rules, including a channel whose Slack Bot was paused. A request admitted under a Slack Bot before the update still runs read-only and without tools.
- A device node still accepts the `bots` field an older desktop sends when it hands Slack over, and ignores it.

Reason: Bots repeated what scheduled routines, external agents and the Slack gateway already do, and made the app more crowded.

Scope: The desktop app and its local server.

Replaces: Item 3 of [2026-12-09 Pug Pack and Bots](2026-12-09-v02-pug-pack-and-bots.md), and the Bots parts of its reason and scope. Its Pug Pack items (1, 2, 4 and 5) still apply.
