# Explicit drawing requests draw even when Laya judges no image output

Date: 2026-11-29
Issue: none; the owner asked in the maintainer's working session
Owner ruling: 「我要能处理api，可以/去选固定的，或者全自动模式！」 then, about a version that also required Laya to call it a media
task, 「生图肯定是让能生图啊」.
Decision: When Laya's `media_output` is neither `image_create` nor `image_edit`, the narrow drawing grammar in
`src/server/image-intent.ts` still decides. An explicit request such as 「画一只戴墨镜的柯基」, 「生成一张赛博朋克海报」 or
"Draw a fox" draws a new picture with an executor that can make images.

These stay as before:
- Laya's `image_create` and `image_edit` judgments;
- vision questions, how-to questions and code artifacts, which never draw;
- short follow-up edits such as 「亮一点」, which still need Laya's `image_edit` or no Laya judgment at all.

New: words about a picture rather than a request for one also never draw, for example 「帮我做一下海报的配色建议」,
「写一段生成猫咪图片的提示词」 and "Write a prompt…".

Reason: on 2026-11-29 Laya v4 classified 「画一只戴墨镜的柯基，简单卡通风格」 as `task_type: media` (0.93) and
`media_output: none` (0.89). Because Laya's media output alone decided, the request went to a text model and came back as
ASCII art, in the desktop app and in the terminal alike. The owner expects a clear request for a picture to produce one.

Scope: automatic image intent only. Pinned image models and executors are unchanged.

Replaces: the earlier rule that Laya's `media_output` alone decided whenever Laya returned a judgment. That rule was not
recorded as a decision; it was asserted in `tests/image-generation.test.ts`.
