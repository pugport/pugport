# Grok image input

PugPort sends managed image attachments to the selected Grok ACP session as image
content blocks (`type`, `mimeType`, base64 `data`). Base64 belongs in the image
block, not in the text prompt. A pinned Grok account, model and effort stay pinned;
adding an image does not redirect the task to Claude or another executor.

## Verified compatibility

On 2026-10-05, the installed Grok CLI **1.0.46** returned
`promptCapabilities.image=false`, but accepted a standard ACP image block and
correctly identified four differently coloured shapes and their relative positions.
The test used a synthetic image, an empty temporary working directory, no MCP
servers, no tools and `dontAsk`. It made one model request to `grok-4.7`, with zero
tool calls. No user image was used.

The handshake identifies this version through
`_meta.grokShell=true` and `_meta.agentVersion=1.0.46`, not `agentInfo`.
The compatibility exception is exact-version only.

On 2026-12-08, the installed Grok CLI **1.0.106** returned
`promptCapabilities.image=true` and named the four colours of a synthetic
four-quadrant image correctly, with the same setup and one model request to
`grok-4.7`.

Grok Build **2.0.15** also answers the handshake with `promptCapabilities.image=true`, and a 32×32 synthetic
picture sent by PugPort's own client was read. It drops a picture under 512 pixels with an `image_dropped`
`_x.ai/session_notification` whose kind is in `sessionUpdate`; PugPort reads that kind too, so the turn ends with the
reason, as on 1.x. A 2.x task that must have no tools, that writes without commands, or that is read-only without
PugPort's bridge runs headless and takes no pictures; see [Grok Build 2.x](GROK-BUILD-2.md).

Discovery uses what the CLI itself reports. The ACP handshake that discovery
already runs once per new version (`initialize`, then `_x.ai/interject`) also
records `promptCapabilities.image`. The answer is saved for that version and
connection, so it survives a restart, until the version changes; then the new
version is probed again. 1.0.46 keeps its exception. If the handshake did not
finish, for example on a timeout, discovery keeps the card's last answered
handshake, and falls back to the exact-version check only when there is none.
Execution still checks the handshake of its own session before it sends an
image.

Before this, discovery only advertised image input for 1.0.46. Later CLIs that
report `image=true` were treated as unable to read images. With Grok pinned, a
task with pictures then had another executor describe them first.

Upstream reference:
[Grok prompt parser at 2bdd1d6](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/session/prompt_parser.rs#L135)
and
[native image insertion](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/session/acp_session_impl/turn.rs#L1230).

## Failure and continuation behavior

- Unsupported image input fails before a model turn. It never falls back to the
  legacy text-only command with images silently omitted.
- Native `image_dropped` closes tool access, cancels the turn and fails with a
  readable explanation. `image_compressed` produces a size-adjustment notice.
- Selected visual executors retain bounded, validated image history, including
  explicitly quoted older images. Conversation ownership checks remain in force.
- Text steering continues within the native session. A new message containing
  attachments is queued; the text-only steering protocol must not swallow images.
- OCR or another vision model is not required for this version. This change does
  not automatically forward images to a different model after a content refusal.

Regression coverage is in `grok-images.test.ts`, `attachments-workflow.test.ts`,
`attachment-policy.test.ts`, `attachments.test.ts` and `routing.test.ts`.
