# Messages are judged on the user's computer

Date: 2026-12-25
Issue: none; owner instruction in a working session
Owner ruling: The owner asked that routing stop calling a cloud model about every message and first wanted hard and soft
rules, with a model only as a fallback. After seeing how those rules did, the owner asked for something clearly smarter,
tested on real public messages instead of a few hundred made-up ones, that works right after installing with nothing to
set up. The owner said that any existing routing rule may be overturned.
Decision:

1. A small language model that ships with the app judges how hard each message is. Nothing is sent for it, and it is the
   default for everyone. A stored "cloud" setting moves to it once.
2. Task Router (PugPort Cloud or local) and Jev stay, for users who pick one, and are asked only about close calls.
3. No message is shared for training unless the user turns that on or picks PugPort Cloud, where the earlier rules for
   sharing still apply.
4. Fixed rules decide only where they are nearly always right: a greeting, a thank-you, a sentence to repeat, a plain
   look at one file. "Five or more files is hard work" and "web research with analysis takes the strongest model" are gone; the first
   was right for 29% of the public messages it applied to.
5. A user's own choice, an enforced rule and the account limits still come before the judgment. Automatic routing still
   never starts to pay per use by itself.

Reason: On 1,965 public messages labelled by two AI annotators, the cloud model agreed with the labels 54.0% of the
time, the hand-written rules 54.5%, counting characters 54.7% and the small model 77.1%.
[How it was measured, and what that does not show](../LAYA-ROUTING.md#how-often-it-is-right).

Scope: automatic routing on Windows and macOS. Local redaction, Pug Pack leads and chats pinned to a model keep their own
rules.

Replaces: asking PugPort Cloud before every message, the default since Task Router was added, which was not recorded as
a decision.
