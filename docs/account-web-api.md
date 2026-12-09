# Account console API (account.pugport.com)

What the web account console reads and calls in the PugPort Supabase project. The first release is read-only plus
export, delete cloud data, sign out everywhere and delete account. It needs
`supabase/migrations/0010_account_console.sql` and the `delete-account` Edge Function.

The page uses the project's publishable key (`sb_publishable_...`) and the access token of a Google sign-in through
Supabase Auth, the same as the desktop app. Every table below has row-level security: a signed-in user sees only
their own rows, and `anon` sees nothing.

## Never call these

- `pull_sync_records` returns decrypted Vault secrets: API keys, server pairing tokens and account access keys.
  The console reads `sync_records` directly instead.
- `push_sync_records`, `ensure_sync_account` and `finish_legacy_migration` write sync state and belong to the app.
- The legacy tables `records` and `user_keys` hold end-to-end encrypted rows the web cannot read.
- The `account_private` schema and Vault are not exposed over the API and must stay that way.

## Tables

### `sync_records`: synced data, without secrets

`GET /rest/v1/sync_records?select=kind,id,seq,body,deleted,device_id,size,server_updated_at&deleted=is.false&seq=gt.<last>&order=seq.asc&limit=200`

| Column              | Type        | Meaning                                                             |
| ------------------- | ----------- | ------------------------------------------------------------------- |
| `kind`              | text        | One of the kinds below.                                             |
| `id`                | text        | Record id, unique per user and kind (at most 128 characters).       |
| `seq`               | bigint      | Commit order per account; page with `seq=gt.<last seq>`.            |
| `body`              | jsonb       | `{ owner, value, deleted }`: `owner` is the parent id or `''`.      |
| `deleted`           | boolean     | Tombstone. Skip these rows for display and export.                  |
| `device_id`         | text        | `devices.id` of the computer that last wrote the record.            |
| `size`              | bigint      | Bytes counted toward the 50 MiB quota (tombstones count too).       |
| `server_updated_at` | timestamptz | Time of the last write.                                             |

Count without downloading: `HEAD` with `Prefer: count=exact` and read the total from `Content-Range`.

| `kind`                | `body.value`                                                                         |
| --------------------- | ------------------------------------------------------------------------------------ |
| `conversation`        | A chat. `owner` is its project or `''`.                                              |
| `message`             | A chat message; `owner` is the conversation.                                         |
| `human-message`       | Marks a message written by a person (same `id` as the message).                      |
| `conversation-folder` | A chat folder.                                                                       |
| `project`             | A project, without its local path, MCP servers or approved commands.                 |
| `memory`              | A memory entry.                                                                      |
| `settings`            | Only the allowlisted keys in `syncSettingsKeys` (`src/shared/account-sync.ts`).      |
| `remote-server`       | A rented server: `name`, `provider`, `region`, `spec`, `purpose`, `expiresOn`, `credit` (free text), `note`, `ssh` (an SSH config alias, not an address), `services`, `statusCommand`. The `gcp` block and `statusLines` stay on each computer and are never uploaded; for an entry with `gcp`, neither are `ssh`, `services` and `statusCommand`. |
| `server-node`         | A paired server node: `name`, `address`, `peerId`, `pairedAt`, `tunnel`, `hostname`, `platform`, `folders`. No `token` or `access`. |
| `api-provider`        | An API card: `id`, `card` (provider, base URL, model, budget), `excluded`, `models`. No `key`. |

**No secret value comes back from this table.** The three secret fields, `api-provider.key`, `server-node.token`
and `server-node.access`, are removed by the app before upload and kept in Vault; the write trigger rejects a body
that still has one (`SECRET_IN_BODY`). API base URLs cannot hold a user name, password or query string. Settings and
projects sync only allowlisted fields.

The rest is still private: chats, memories, a server's `statusCommand` and a node's `address`, `hostname` and
folders. Render every field as text, never as HTML.

### `devices`: the user's computers

`GET /rest/v1/devices?select=id,name,platform,last_seen_at,cli_providers,app_version&order=last_seen_at.desc`

| Column          | Type        | Meaning                                                                        |
| --------------- | ----------- | ------------------------------------------------------------------------------ |
| `id`            | text        | The computer's sync device id.                                                 |
| `name`          | text        | Host name (at most 128 characters).                                            |
| `platform`      | text        | `win32`, `darwin` or `linux`.                                                  |
| `last_seen_at`  | timestamptz | Refreshed about every minute while the app runs signed in with sync on.        |
| `cli_providers` | jsonb       | Signed-in coding CLIs on that computer: `codex`, `claude`, `grok`, `cursor`.   |
| `app_version`   | text, null  | PugPort version, such as `0.0.41`. `null` for builds older than this field.    |

### `server_status`: live state of remote servers

`GET /rest/v1/server_status?select=server_id,state,detail,checked_at,device_id`

| Column       | Type        | Meaning                                                                         |
| ------------ | ----------- | ------------------------------------------------------------------------------- |
| `server_id`  | text        | `id` of the `remote-server` record in `sync_records`; join on it.               |
| `state`      | text        | `online`, `offline`, `unreachable` or `unknown`.                                |
| `detail`     | text, null  | Why a check failed, as a fixed code (below). `null` when online.                |
| `checked_at` | timestamptz | When that computer's check ran.                                                 |
| `device_id`  | text, null  | `devices.id` of the computer that checked.                                      |

The app writes one row per server, only while signed in with sync on, and only from checks it already runs: while a
computer has the Servers page open, each server with an SSH alias or account access is checked at most every three
minutes. A row changes when the state or detail changes, at most once a minute per server; an unchanged state
refreshes `checked_at` every ten minutes. Several computers share the row, and the last change wins. A server no
computer has checked for a while has an old `checked_at`, or no row at all. Show that age rather than trusting
`state` alone.

The app writes only `online` and `unreachable`; `offline` and `unknown` are reserved. `detail` is one of
`timeout`, `ssh-missing`, `ssh-failed`, `tunnel-failed`, `node-unreachable`, `node-refused` and `check-failed`. It
never holds SSH output, addresses or tokens.

### `sync_accounts`

`GET /rest/v1/sync_accounts?select=generation,created_at`. A row means the account has cloud sync data. Cloud
deletion removes it; the next computer to sign in creates a new one.

## Actions

### Export

Page through `sync_records` (non-deleted), plus `devices` and `server_status`, in the browser. The export never
contains API keys, pairing tokens or access keys, because those are not readable from the web. Say so on the page.

### Delete cloud data: `delete_my_cloud_data()`

`POST /rest/v1/rpc/delete_my_cloud_data` with body `{}` returns 204 (or 200 with `null`). It deletes the caller's
`sync_records` and their Vault secrets, legacy records, `devices`, `server_status` and the `sync_accounts` row. The
Google account stays signed in, and local data on each computer stays. Running computers get `CLOUD_DATA_RESET` on
their next sync and stop at the merge confirmation before uploading again. Confirm before calling.

### Sign out everywhere

`supabase.auth.signOut({ scope: 'global' })` (`POST /auth/v1/logout?scope=global`). It ends every session of the
user, including the desktop apps; they show the session as expired on their next token refresh. Access tokens that
were already issued keep working until they expire (about an hour).

### Delete account: `delete-account` Edge Function

`POST /functions/v1/delete-account` with `Authorization: Bearer <access token>` and `apikey: <publishable key>`;
no body. There is no grace period: the data and the user are gone when it returns 200.

The session must come from a Google sign-in in the last 300 seconds: the function reads the newest `oauth` entry of
the token's `amr` claim, which stays the same when the session is refreshed. To re-authenticate, sign in with Google
again (a new session), then call the function within five minutes.

| Status | Body                              | When                                                                        |
| ------ | --------------------------------- | --------------------------------------------------------------------------- |
| 200    | `{"deleted":true}`                | All data and the Auth user were deleted.                                    |
| 401    | `{"error":"auth_required"}`       | No token, or Auth rejects it (expired, signed out, wrong project).          |
| 401    | `{"error":"reauth_required"}`     | The session's Google sign-in is older than 300 seconds.                     |
| 403    | `{"error":"origin_not_allowed"}`  | The request came from a page on another origin.                             |
| 405    | `{"error":"method_not_allowed"}`  | Any method but `POST` (and `OPTIONS` for the CORS preflight).               |
| 500    | `{"error":"cleanup_failed"}`      | Vault refused to delete a secret. Nothing was deleted; the owner must look. |
| 502    | `{"error":"service_unavailable"}` | Auth or the database failed. Calling again is safe.                   |
| 502    | `{"error":"delete_failed"}`       | Data was deleted but the Auth user was not. Call again (re-auth if needed). |

CORS allows `https://account.pugport.com`, plus `http://127.0.0.1:<port>` and `http://localhost:<port>` for local
development. Requests without an `Origin` header (not from a browser page) still need the token.

What it deletes: everything `delete_my_cloud_data()` deletes, every Vault secret of the user including ones parked in
`account_private.orphan_secrets`, a `problem_report_admins` row if there is one, and then the Auth user
(`auth.admin.deleteUser`, not a soft delete), which ends all sessions. Problem reports are not tied to an account and
stay.
