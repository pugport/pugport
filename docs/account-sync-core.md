# Account sync core

Account sync copies chats, folders, projects, memories, settings, API cards and paired server nodes between the
your own computers through Supabase. Signing in is enough: there is no recovery code and no key handoff between
devices. Headless and web-only backends do not show a sign-in surface. Constructing `SyncStore` or `SyncEngine`
creates no tables, files, timers, or network traffic. The official defaults in `src/shared/account-sync.ts` point at
the PugPort project; set both variables to override them, or set them to empty strings to turn sync off.

**Sync is not end-to-end encrypted.** Records are plain JSON in `public.sync_records` under row-level security.
Supabase encrypts the disk, but Supabase and anyone holding the project's database-owner role can read synced
content and decrypt the Vault secrets below. See `supabase/README.md` and `supabase/migrations/0008_plain_sync.sql`.

## Desktop integration

`src/electron/account.ts` owns PKCE, the five loopback ports (38917–38921), refresh, and encrypted credential
storage. Only Electron holds the refresh token. On startup it refreshes in the background, so opening chats never
waits for authentication. Without both configured Supabase environment variables the feature stays inert and the UI
is hidden. If all five ports are unavailable, a packaged app registered as the default `pugport` handler can use the
state-checked `pugport://auth/callback` fallback. It enters main directly and never the renderer.

The existing inherited Node parent/child IPC channel carries `AccountMainMessage` and `AccountBackendMessage` from
`src/shared/account-ui.ts`. A session message contains only user ID, email, access token and expiry. There is no
renderer/preload secret API, and `/api/account/internal*` always returns 403, including for authenticated owner
callers. Ordinary local API authentication still guards public account actions.

`GET /api/account` returns an explicitly secret-free view. Public POST actions are sign-in, cancel, sign-out, merge
confirmation and cloud deletion. Merge and deletion must echo the view's nonsecret `sessionId`. A new sign-in replaces
this ID, while token refresh preserves it, so a confirmation left open in another window cannot affect a different
signed-in session.

## Session preparation and generation

`AccountService.prepareSession` calls `remote.account()` (RPC `ensure_sync_account`). It returns the account's
`generation` (a UUID) and whether a legacy encrypted copy still waits for its one-time upgrade.

- Same account as this computer's last sync: resumes automatically, including after its backup expires.
- New computer with nothing to upload: starts the first sync on its own, through the same `enable` path as a
  confirmed merge (the local backup is taken first), whatever the cloud holds. "Nothing to upload" means no eligible
  workspace record (`SyncStore.hasLocalRecords`: chats, messages, folders, projects, memories and server/API mirror
  rows) and no entry in the files the first cycle captures (`AccountSyncFiles.hasLocalEntries`: enrolled server
  nodes, `remote-servers.json` entries and API cards, counted without reading any API key). An unreadable file counts
  as data. Settings are left out: on a first pull without a base, the cloud's settings fields win. While it runs,
  Settings → Account shows the first-sync status; a failure sets `error` to the existing code and retries with
  backoff.
- New computer with local data, another account, or a cloud deletion (a new generation, or this computer just
  deleted the cloud): shows the merge summary (chats, folders, projects and memories on both sides). No union starts
  until explicit confirmation. Account changes additionally require `allowAccountChange: true`. Until it is
  confirmed, the main window shows a notice and a "Merge pending" status in the sidebar, both opening
  the merge section. On an account change the merge section also lists the API cards (with their keys), remote
  servers and server nodes (with their access credentials) that the previous account brought to this computer
  (`merge.leaving`): the merge removes them from this computer rather than carrying them into the next account,
  unless the owner ticks "keep them", which sends `keepAccountItems: true` and uploads them to the new account.
  That choice takes effect only once the new account is active, so a switch that fails to start (for example
  because the backup failed) still recognises them, and a retry without "keep them" still removes them.
- After a successful enable, the workspace record `account-sync-cloud` stores `{ generation }` for this user.

Every push carries the generation, and the server checks it under the same account lock as cloud deletion.
"Delete cloud data" removes the account row, so the next `ensure_sync_account()` starts a new generation. A computer
that had synced sees a different generation, resets its baseline (`local.resetAfterCloudDeletion()`) and stops at the
merge confirmation even when nothing is local, so background computers never silently refill an emptied cloud. A
running engine that pushes with the old generation gets `CLOUD_DATA_RESET`, stops and runs session preparation again.
That is the only reset signal: an empty pull, a push conflict without a cloud row, or a malformed record never resets.
A conflict without a row drops the local base for that record and uploads the queued change as new on the next cycle;
a malformed record fails with `INVALID_RECORD` and retries with backoff.

## Secrets

Three fields are secrets: `api-provider` → `key` (the API key file), and `server-node` → `token` (the pairing bearer
token) and `access` (the account's tunnel-only SSH key for an enrolled server, with its host, port, user and pinned
host keys, as one JSON text; see `src/server/devices/managed-access.ts` and
[the ruling](decisions/2026-11-16-account-bound-server-access.md)). `secretFields`, `splitSecrets` and `joinSecrets`
in `src/server/account-sync-remote.ts` move them out of the body before upload and back in after accept, conflict and
pull, so `SyncEngine` always compares full payloads. The push RPC stores a record's present secret fields together in
one Supabase Vault secret; the pull RPC returns it only to the owner. The server rejects a body that still contains
one of the fields (`SECRET_IN_BODY`). `access` needs migration `0009`; older clients ignore it and never see it in a
body, so their sync keeps working. A push from an older client carries only `token` and so drops `access` from the
Vault secret; the next computer with its own SSH alias sets the key up again.

On each computer, API keys stay in the secrets folder files. Pairing tokens and access keys stay in `devices.json` in
the secrets folder; a tunnel writes the access key and its `known_hosts` to `server-access/<device id>/` there
(owner-only, Windows ACL as for other secrets) and removes them with the device. The SQLite mirror rows of `server-node` and
`api-provider` are sealed with a random per-computer key, `account-sync-seal.key` in the secrets folder
(`readLocalSealKey`), passed to the engine as `sealKey`. It never leaves the computer. Remote-server record IDs are
`HMAC(accountId, kind + name)`: the same on every computer of one account. A one-time local purge (marker
`account-sync-local`/`format` = `{ v: 2 }`) drops mirror rows written by the end-to-end encrypted build; the files
stay the source of truth and are captured again on the next cycle.

## One-time legacy upgrade

Accounts that synced before plain sync still have encrypted `records` and a `user_keys` row. Until the upgrade is
done, `ensure_sync_account()` reports `legacy_pending` with the old key's ID.

- A computer whose Electron vault still holds that key (handed over with `account-key`) shows `upgrading` and runs
  `migrateLegacyCloud` (`src/server/account-sync-legacy.ts`): it reads every legacy row, decrypts and validates it,
  and imports the seven core kinds into `sync_records` with their original owner, tombstone flag and device ID,
  without `observedSeq`. Conflicts with an equal body count as imported, so reruns are idempotent. The three
  extension kinds are recaptured from local files instead. It then calls `finish_legacy_migration`, imports any
  legacy write that raced the mark, and asks Electron to forget the old key (`account-persist-key` without `key`).
  A decrypt or validation failure shows `UPGRADE_FAILED` and retries with backoff; plain rows stay untouched.
- A computer without the key shows `waiting-upgrade` and checks again every 60 seconds; it starts syncing as soon as
  the other computer finished. If that computer is gone, "Delete cloud data" removes old and new cloud copies and
  starts over from this computer.
- After the mark, writes from old builds fail with `CLIENT_UPGRADE_REQUIRED` and their queues stay local. Old builds
  can no longer create a recovery key once the account has a `sync_accounts` row.

Plain sequence numbers share `account_sync_seq` with legacy rows, so a computer that synced in the legacy era keeps
its local baseline and cursor; its first plain pull downloads the whole plain table once and merges each record
against the old base.

## Devices, sign-out and deletion

Device metadata contains only Codex, Claude, Grok and Cursor provider names. It is refreshed every minute to update
the other-device list and missing-login checklist. No CLI credentials enter sync. Sign-out stops scheduling and clears
in-memory secrets; Electron removes the stored refresh token and uses local-scope logout.

**Also clear this account's data on this computer** is a privacy option on sign-out, off by default: an explicit tick
in Settings → Account, then a confirmation that lists what goes. It needs the current sign-in's id and
`confirmed: true`, and is refused while a task runs or when this computer never synced the account. Only the check
below goes online; the clearing itself needs no network.

Before the confirmation, `clear-preview` counts what would be lost for good: changes to chats, API cards or server
nodes still in the outbox (made offline, refused as too large, waiting while the cloud is full), attachment and
generated image files (bytes never sync) and imported history (never syncs). The dialog names the last two; any
unuploaded change needs a second confirmation ("clear anyway, N not uploaded will be lost"), and the server refuses
(`UNUPLOADED_CHANGES`) unless `acceptUnuploaded` covers the current count. While sync is paused here the outbox does
not record chats and messages, so if any changed since it stopped, the server refuses (`SYNC_PAUSED_CHANGES`) before
signing out: nothing is changed, and clearing can go ahead once sync is back and they are uploaded.

An empty outbox does not show that the cloud has a copy, so the preview (and the sign-out again) also checks online:
the cloud must answer, its sync generation must be the one this computer synced with (`account-sync-cloud`), and it
must hold at least as many chats, messages, folders, projects, memories, API cards and server nodes as this computer.
API cards are counted with keyless ones, as the cloud counts them; cards or nodes that cannot be read here are not
confirmed. If that cannot be confirmed (offline, an unusable answer, a cloud deleted or started over elsewhere, or a
cloud that holds fewer), the owner is told why and what would be lost, and chooses to clear anyway or cancel; the server refuses
(`CLOUD_NOT_CONFIRMED`) unless `acceptUnconfirmed` is set.

The order is what keeps the cloud safe:

1. In one transaction, the computer forgets the account (`sync_state`, base, outbox, aliases, retained rows, mirrors,
   the files manifest and the cloud generation record) and writes an `account-clear` marker listing the pre-sync
   backups and exactly what goes: the chat ids, the API cards that carry a key and the enrolled nodes as they are now.
   Right before, it checks once more for changes the owner has not accepted, including chats and messages changed
   since the sign-out stopped the outbox; if there are any, or this fails, nothing is deleted and the next sign-in
   simply resumes.
2. Then: API cards that carry a key, with the key (keyless cards such as local model servers stay); enrolled server
   nodes from `devices.json` with their tokens and access keys, their `server-access/` key folders, and Slack or GitHub
   hosting that pointed at them (personal pairs and `remote-servers.json` stay); the backups; the account's chats and
   their copies through the recycle-bin purge (incognito chats never sync and stay; chats in a removed project, with
   their own worktree, or busy stay and are counted).
3. The marker goes once every step has succeeded. A quit, or a step that failed, is tried again at each launch, up
   to five attempts, and only on what the marker still lists: a chat started or a key added here since stays. Each
   attempt is counted before it deletes anything, so one that ends the app counts too. A marker written by 0.1.6
   lists no items: the first attempt lists them before deleting, and deletes nothing if it cannot read them. It lists
   only what was there when the account was forgotten (`startedAt`): chats by creation time, nodes by pairing time.
   API cards record no such time, so every card that carries a key is listed, as 0.1.6 would have done; so is an
   item whose time cannot be read. A retry waits for the API card and device files to be set up at launch, so it never runs without them. Settings →
   Account shows a notice until it finishes, with "try again" and "keep what is left" (refused while an attempt is
   deleting). While a clearing is pending, a sign-in does not start sync (`setup: 'clearing'`): it neither deletes
   the new account's data nor uploads the old one's. If an account synced here before it finished, nothing more is
   deleted and its sync is not held.

So a later sign-in starts as on a new computer and cannot upload these deletions; the cloud copies are untouched.
Projects, folders, project memory, personal instructions and remote server names stay. Steps of 2 that fail are
named on the signed-out page and in the notice. Signing out does not revoke tunnel keys
on a server: remove the key there to stop this computer reaching it. A sign-in that expired
(`SESSION_EXPIRED`, also after a restart) shows "Sync stopped: sign in again" in the main window.

After UI confirmation, cloud deletion drains active sync writes, calls `delete_my_cloud_data()` (plain records, their
Vault secrets, legacy records, devices, the legacy key and the account row) and keeps local chats. An interrupted
confirmed deletion keeps a per-user local intent and retries the idempotent RPC with backoff, including after that user
signs in again. Until success, uploads stay stopped and the baseline stays intact; an empty cloud response never
substitutes for deletion acknowledgement.

Pulled pages and push-conflict merges call `onApplied` after commit. The desktop adapter advances
`workspace_revision`, so the existing workspace revision cache rebuilds, then reloads the synced settings into the
controller and broadcasts state. The shared allowlist includes `appearanceTheme`, `appearanceAccent` and `locale`;
the renderer applies these preferences live through the existing theme and locale APIs.

## Library use

```ts
const config = readSyncConfig();
const remote = new PostgrestSyncRemote(config, user.id, () => currentAccessToken);
const local = new SyncStore(workspace.store, dataDirectory);
const engine = new SyncEngine({
  local,
  remote,
  deviceId: persistentDeviceId,
  config,
  sealKey: await readLocalSealKey(secretsDirectory()),
  onStatus: (status) => publishStatus(status),
});
const { generation } = await remote.account();
await engine.enable({ userId: user.id, generation });
await engine.upsertDevice({ name: deviceName, platform: process.platform, cli_providers: ['codex', 'claude'] });
```

Imports are from `src/server/account-sync.ts`, `account-sync-store.ts`, `account-sync-remote.ts`,
`account-sync-crypto.ts`, and `src/shared/account-sync.ts`. Use one engine and one initialized `WorkspaceStore` per
database. Stop and drain the engine before closing the database; draining also waits for an in-flight activation.
The access-token callback runs for every request. The transport checks its JWT subject against the bound user ID;
Supabase verifies the signature. It never refreshes tokens. On `AUTH_REQUIRED`, Electron supplies a fresh token.
Create a new transport/engine for another user. An account change returns `error: ACCOUNT_CHANGE_REQUIRES_CONSENT`
until the UI obtains explicit merge consent and passes `allowAccountChange: true`.

Human markers bind to author content and provenance, excluding mutable execution metadata; a marker arriving before
its message waits locally. Every pull page is validated before any part of it commits.

## Lifecycle and local data

`status` and `onStatus` expose `off`, `syncing`, `idle`, `offline`, or `error: <CODE>`. `enable()` contains failures.
It takes an asynchronous SQLite backup before the first account snapshot; `local.backupPath` exposes the retained
backup. Incognito conversations and their messages are removed from each backup. Backups expire 14 days after the
first successful sync following their creation. It then installs the lazy outbox migration and starts polling.
Database writes remain local. Triggers only queue eligible records while the account is enabled. On desktop backend
startup AccountService disables old sync triggers until a fresh session enables them. Opening another WorkspaceStore
does not change sync state. Reactivation compares only rows changed since the disabled mark and detects deleted rows
with a SQL anti-join.

The scheduler waits about three seconds after writes stop, holds active assistant replies, and polls every 60
seconds (five minutes when inactive). `setActive(true)` requests a foreground pull. `syncNow()` serializes a manual
flush and contains errors. Retry delays double from one second to five minutes. Deletions upload before other
changes. A push carries at most 100 records and about 1 MiB; a pull page at most 200 records and about 2 MiB, sized
from the records it just received. A request that runs out of time (`TIMEOUT`, reported apart from `OFFLINE`) halves
the next push or page, down to one record. A dead VPN, a captive portal or a sleeping computer also times out, so after
four requests in a row go through, the limit doubles again, up to the default.

A record the server refuses for good (`RECORD_TOO_LARGE`, `SECRET_IN_BODY`, `INVALID_SECRET`, `SECRET_LIMIT`) stays
queued but waits until it changes on this computer (`SECRET_LIMIT` also after a deletion reaches the cloud); it does not fail the cycle or slow the next pulls. While the
cloud answers `QUOTA_EXCEEDED`, only deletions go up, until one is accepted or pulled, or 30 minutes pass.
`problems()` reports both, and Settings → Account names the chat each held record belongs to and the reason. A
cloud version written by this computer whose answer was lost becomes the base of the newer queued change instead of
being merged against it. Only a body this computer sent in this session counts: a computer set up from a copy of
another's data folder has the same device id, and its changes are still merged. `stop()` cancels scheduling and
clears the engine's in-memory seal key; it keeps local data and the queue.

Only the shared settings allowlist syncs. Without a common base (a first sync, or after the cloud was reset) the
cloud's value wins for every field both sides have, and fields only this computer has are kept. Projects preserve
local paths/trust/MCP choices on download. Git matching reads the literal origin URL from local Git config, without
executing Git, includes or helpers; missing origins keep projects separate. A repository is its host and path in
lower case, without protocol, port, user or `.git`, and project names are not compared. Duplicates that older
versions created fold into the lowest id once per session, before the first pull; two projects that both have a
folder on this computer stay apart. A removed project takes no part, so it can neither remove the live one nor come
back with it. Once folded, an update to the folded id from a computer that still has it as its own project (two clones,
or an older version) never changes whether the kept project is removed. Chat-scope projects and normalized folder
names merge automatically. Purged conversations enter the receiving device's recycle bin. A recycled conversation
comes back only for a message dated after the deletion that also reached the cloud after the conversation's current
version, so a computer with a fast clock cannot undo a deletion. Messages and provenance remain recoverable;
re-enabling sync does not upload retained purge data again. Local title history is stored as `sync-title-history`.
Conflict notices use the existing `systemNotice` message structure and remain local.

## Verification boundary

Tests use synthetic SQLite databases, an in-memory remote (`MemorySyncRemote`, with a Vault stand-in, generations and
a simulated legacy copy) and injected fetch responses. No real accounts or network are required. SQL gets static
RLS/grant checks; actual PostgreSQL migration, RLS, Vault and concurrency behavior still needs a disposable Supabase
branch before `0008` is applied. Records above the 512 KiB limit stay queued and held with `RECORD_TOO_LARGE`. Attachment bytes
and Storage remain deferred. Actual Google/Supabase login, OS keyrings, multi-device deployment and light/dark desktop
appearance still require acceptance on the intended systems.
