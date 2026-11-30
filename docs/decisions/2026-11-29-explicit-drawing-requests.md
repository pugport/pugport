# Explicit drawing requests draw when Laya calls them a media task

Date: 2026-11-29
Issue: none; the owner asked in the maintainer's working session
Owner ruling: The owner replied to the proposal below with 「我要能处理api，可以/去选固定的，或者全自动模式！」, which asks that automatic mode also produce the picture.
Decision: When Laya judges a request a media task (`task_type: media`) but no image output (`media_output: none`), the
narrow drawing grammar in `src/server/image-intent.ts` still decides. An explicit request such as 「画一只戴墨镜的柯基」 or
"Draw a fox" draws a new picture. Laya's `image_create` and `image_edit` judgments, its judgments for every other task
type, vision questions, how-to questions and code artifacts are unchanged. Short follow-up edits such as 「亮一点」 still
need Laya's judgment or no judgment at all.

Reason: on 2026-11-29 Laya v4 classified 「画一只戴墨镜的柯基，简单卡通风格」 as `task_type: media` (0.93) and
`media_output: none` (0.89). Because Laya's media output alone decided, the request went to a text model and came back
as ASCII art, in the desktop app and in the terminal alike. Requiring both signals keeps the grammar's known loose
matches (for example 「帮我做一下海报的配色建议」) out unless Laya also sees a media task.

Scope: automatic image intent only. Pinned image models and executors are unchanged.

Replaces: the earlier rule that Laya's `media_output` alone decided whenever Laya returned a judgment. That rule was not
recorded as a decision; it was asserted in `tests/image-generation.test.ts`.
