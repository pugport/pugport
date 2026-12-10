# No-permission local pronunciation playback for Mods (`ui.speak`)

Date: 2026-12-09
Issue: none (v0.2.x English Learning Plugin & Mod Harness track)
Owner ruling: Autonomous v0.2.x council ruling (Coordinator + Claude Fable 5.2, 2026-12-09)
Decision: Add `ui.speak({ text, language?, rate? })` to the Mod host bridge with no approval permission, alongside `ui.notify`, `ui.chat`, and `ui.setDirty`.
Reason: Learning Mods (vocabulary, idioms, writing feedback) need one-click pronunciation playback for learners who decline `voice:session` (microphone and paid GPT Live access). Keeping `voice.*` strictly tied to `voice:session` preserves the clean approval boundary ("microphone and live voice provider"). One-shot local TTS opens no microphone, makes no network call, spends no API credit, and stays on the device.
Scope: Visible Mod frames in the host window (`src/ui/mods/mod-host-bridge.ts`, `src/ui/mods/use-mod-host.ts`, `src/shared/mod-client-shim.ts`, `docs/examples/mods/pugport-mod.d.ts`, `docs/MODS.md`). Enforced limits:
- Visible surface only (`E_UNAVAILABLE` when hidden, detached, or without host speech synthesis).
- Unavailable (`E_UNAVAILABLE`) while a `voice:session` is active in the frame.
- `text` trimmed, 1–300 characters; `rate` 0.5–1.2; BCP-47 `language` tag (default `en-US`).
- Rate-limited to 10 calls per Mod ID per 10 seconds (`E_LIMIT`).
- Each call cancels any prior utterance (no queuing); hiding the Mod, detaching the frame, or starting a voice session cancels playback.
Replaces: none.
