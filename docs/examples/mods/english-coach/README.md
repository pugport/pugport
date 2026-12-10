# English Coach

A calm, five-minute English routine that lives next to your chat. Licensed under Apache-2.0.

## Today

Today builds a short plan:

1. **Review** the expressions that are due, up to 20 cards. Each card shows the meaning and a gapped sentence. Type the answer, then press **Check**. The back of the card shows the example, collocations, IPA, syllable stress (for example `com·FORT·a·ble`) and a note. Rate it **Forgot**, **Fuzzy** or **Remembered**. A forgotten card comes back later in the same session and again tomorrow.
2. **One small task**: a 3-minute speaking roleplay or one writing polish.
3. **Save 1–3 new expressions** to your Notebook.

When all three are done, Today says **Done for today**. Missing a day costs nothing. There are no streaks.

Scheduling is a simplified SM-2 with three ratings. Every card starts with ease 2.5. Ease never drops below 1.3, and the longest interval is 180 days.

## Practice

**Speak** offers six everyday scenarios plus your own: a standup update, polite deadline pushback, clarifying vague requirements, explaining a delay, small talk and sharing a short story. Pick 3, 5 or 10 minutes and one of three modes:

- **Text roleplay** is always available and is the default.
- **Local voice** uses your microphone with the on-device voice.
- **GPT Live** shows its cost ($0.05 per minute) before it starts. Every session is capped with `maxMinutes` and `maxCostUsd`. The Mod never switches to GPT Live on its own.

Each turn is saved to this chat. When you leave the Mod, the host stops the microphone. When you come back, you can **Resume last session**. Resuming GPT Live never renews the cap: the button shows what is left of the original length and cost (for example **Resume GPT Live (up to 2m / $0.10)**) and needs a second click to confirm. A GPT Live session that used its whole cap continues as text roleplay. When you end a session, the Mod suggests up to three corrections, and you can save any of them to your Notebook.

**Write** polishes a draft of up to 2,000 characters in a Casual, Polite or Neutral tone. You get a natural rewrite and up to five `from → to` changes with reasons. You can save, play or **Insert into Chat** each change. Inserting only fills the message box. You still send it yourself.

## Notebook

Search, filter by kind or due date, and add, edit or delete cards inline. **AI Fill** drafts the meaning, example, IPA and stress. **Pull from Chat** suggests up to five expressions from the current conversation. **Ask in Chat** drafts a question about a card and opens the chat. Every detail is shown on the card itself.

Each card is stored under its own key (`card:<id>`, about 1 KiB). The Notebook loads page by page, so a thousand cards or more load completely.

## Permissions

| Permission | Used for |
| --- | --- |
| `data:store` | Cards and daily progress, kept on this device |
| `model:run` | Roleplay replies, corrections, rewrites, AI Fill and Pull |
| `voice:session` | Local voice and GPT Live speaking practice |
| `chat:read` | Pull from Chat |
| `composer:draft` | Insert into Chat and Ask in Chat (only when you click) |

## Without GPT Live or `model:run`

Installing the Mod approves every permission in its manifest. To decline `model:run` or `voice:session` afterwards, turn that permission off in the Mod's permission toggles; the Mod keeps working without it as described below.

- If GPT Live is unavailable, its option is disabled and shows why. Text roleplay and local voice still work.
- If `model:run` is turned off, review, the Notebook and manual card editing all keep working, and AI actions say that AI is off for this Mod. If AI Fill is not allowed, your card is saved as you typed it. A run that fails for another reason offers **Try again**.
- Local voice needs the voice-input component (Extensions › Components); without it, its option is disabled.
- Pronunciation uses `ui.speak`. When playback is unavailable, the 🔊 buttons are hidden.

## Pack and validate

```sh
npm run mods:pack -- docs/examples/mods/english-coach --out /tmp/english-coach.json
npm run mods:validate -- /tmp/english-coach.json
```

`mods:pack` inlines `ui/main.html`, `ui/main.css`, `ui/main.js` and this README into one manifest.

## Testing

The first half of `ui/main.js` is a DOM-free core, `globalThis.EnglishCoachCore`: scheduling, queues, answer checks and tolerant JSON parsing, with an injectable clock. `globalThis.mountEnglishCoach(document, api)` mounts the view on a test document with a stub API.
