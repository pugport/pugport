# Pug Pack (狗群模式) and Bots v0.2 terminology

> The Bots part (item 3) was replaced on 2026-12-22 by [Bots removed](2026-12-22-remove-bots.md). The four tabs in item 2 were replaced on 2026-12-22 by one timeline page, see [the 0.3 interface](2026-12-22-interface-0-3.md). The rest of the Pug Pack part still applies.

Date: 2026-12-09
Issue: none; owner-approved v0.2.x product and UX blueprint
Owner ruling: Owner approved the v0.2.x everyday-agent blueprint and terminology rulings (reviewed with Claude Fable 5.2) on 2026-12-09.
Decision:
1. Name the user-facing multi-agent collaboration experience **狗群模式** (Simplified & Traditional Chinese) / **Pug Pack** (English) in the new Pack dashboard, sidebar live pill, and Pack template pickers.
2. Name the primary dashboard entry button **打开狗群看板** / **Open Pack**, and its four top-level tabs **总览** (`Overview`), **留言板** (`Board`), **成员** (`Members`), and **关系图** (`Graph`).
3. Name the first-class left-sidebar autonomous agents section **Bots** across Chinese and English interfaces, unifying scheduled routines and external agents without duplicating runtime schedulers or permissions.
4. Unlock Pug Pack collaboration in ordinary chats (`project.scope === 'chat'`) once `conversation.collaborationEnabled === true`, preserving the existing `managedAgentLimits` cap (12 members / 3 active) and reserving Git worktrees strictly for Git code projects.
5. Keep internal code identifiers (`swarm`, `/api/conversations/:id/swarm`, `/api/workflows/:id/swarm-message`), existing executor prompt strings, and the brand logo asset (`src/ui/brand/pug-head.png`, `assets/brand/pug-head.png`) untouched.

Reason: PugPort v0.2.x positions the desktop app as a calm, everyday general AI agent rather than a coding-only IDE. "狗群模式 / Pug Pack" aligns multi-agent teamwork with PugPort's pug identity and approachable non-coding templates (Deep Research, Compare Options, Long Doc + Fact-Check, Travel / Event Planner), while "Bots" consolidates recurring and external helpers under one predictable sidebar section.

Scope: User-facing UI copy, glossary entries, and new v0.2.x Pug Pack and Bots surfaces. Existing legacy swarm keys remain intact for backward compatibility until Wave 2B finishes consolidating shared chrome.

Replaces: The earlier KEEP status of "蜂群 / Swarm" as the sole user-facing name for multi-agent collaboration in new v0.2.x Pack surfaces; legacy "蜂群 / Swarm" entries remain documented until retired.
