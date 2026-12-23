# Muse and Grok Bot removed

Date: 2026-12-22
Issue: none; owner instruction in a working session
Owner ruling: The owner asked on 2026-12-22 to keep Grok Bot and Muse only if they still work well, and to delete them if using them is poor. They were judged poor.
Decision:

1. Remove the two external agents called with `@@`: Grok Bot (the message was copied by hand and its answer did not come back) and Muse (the app typed into a web page). This covers their catalog, service, routes, windows, Grok routine, usage reading, settings, menu items and mentions.
2. Keep `@@` for paired devices, `@@@` for remote servers, Grok Build as an ordinary executor, Cursor accounts and usage, the Meta Model API, and the API balance sync, which has its own window.
3. Delete no stored data.

What happens to things they left behind:

- A saved reply shows the agent's name and text, read-only and with no buttons. One that was still waiting says it will not be answered.
- A chat that was bound to one of them opens normally, and the next message goes to an ordinary executor.
- Their words stay third-party text. Quoting, merging or handing them to a task still runs without tools.
- A queued part of an older task that was meant for one of them is blocked with a reason. It never runs on an executor instead.
- `external-agents.json`, `web-agent-selectors.json`, the saved Grok routine key and the two sign-in partitions (`persist:pugport-web-muse`, `persist:pugport-grokbot-usage`) are ignored. They stay on disk.
- Records and devices from an older version may still send these fields. They are accepted.

Reason: Both were poor to use. Grok Bot needed copying and pasting by hand, and Muse depended on typing into a web page.

Scope: The desktop app, its local server and the terminal chat.

Replaces: The part of item 2 in [2026-12-22 Bots removed](2026-12-22-remove-bots.md) that keeps Muse and Grok Bot.
