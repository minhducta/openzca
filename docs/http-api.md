# openzca HTTP API (`zca serve`)

`zca serve` runs a long-lived HTTP server that does what the `zca` CLI does, for one or more profiles, without
starting a process and logging in to Zalo for every command. Every endpoint calls the same code as the CLI
command it mirrors, so the response body is the JSON the command prints with `-j` (or the value it prints
without `-j` when it has no `-j`).

Contents:

1. [Run the server](#1-run-the-server)
2. [Security](#2-security)
3. [Conventions](#3-conventions)
4. [Errors](#4-errors)
5. [Sessions, queues and limits](#5-sessions-queues-and-limits)
6. [Jobs: `db sync`, QR login and history preview](#6-jobs-db-sync-qr-login-and-history-preview)
7. [Media](#7-media)
8. [Working next to `zca listen`](#8-working-next-to-zca-listen)
9. [Endpoint reference](#9-endpoint-reference)
10. [Every CLI command and its endpoint](#10-every-cli-command-and-its-endpoint)
11. [Integration guide](#11-integration-guide)
12. [Event stream (phase 3, design only)](#12-event-stream-phase-3-design-only)
13. [Reading the SQLite DB from another machine (direction only)](#13-reading-the-sqlite-db-from-another-machine-direction-only)
14. [Not verified against real Zalo](#14-not-verified-against-real-zalo)

## 1. Run the server

```bash
# TCP on 127.0.0.1:8787, one token for every profile
export OPENZCA_SERVE_TOKEN="$(openssl rand -hex 32)"
zca serve

# Only two profiles, a token file, server-side media under /srv/zalo-media
zca serve --profiles shop1,shop2 --token-file /etc/openzca/tokens --media-root /srv/zalo-media

# Unix socket (mode 0600, no token needed: only the same OS user can connect)
zca serve --socket /run/openzca/api.sock
```

| Flag | Variable | Default | Meaning |
|---|---|---|---|
| `--host <host>` | `OPENZCA_SERVE_HOST` | `127.0.0.1` | TCP address |
| `--port <port>` | `OPENZCA_SERVE_PORT` | `8787` | TCP port (`0` = random, printed at startup) |
| `--socket <path>` | `OPENZCA_SERVE_SOCKET` | – | Listen on a Unix socket instead of TCP; created `0600`, removed on exit |
| `--profiles <a,b>` | `OPENZCA_SERVE_PROFILES` | all | Profiles the server may use; others answer `403` and are hidden from `GET /v1/profiles` |
| `--token-file <path>` | `OPENZCA_SERVE_TOKEN_FILE` | – | Token file (section 2.1) |
| – | `OPENZCA_SERVE_TOKEN` | – | One token valid for every served profile |
| `--media-root <dir>` | `OPENZCA_SERVE_MEDIA_ROOT` | – | Server-side files accepted as media must be under this directory. Unset: no server paths |
| `--no-auth` | – | off | Development only: no token on a loopback host |
| – | `OPENZCA_SERVE_BODY_LIMIT` | `1048576` | Max JSON body, bytes (`413` above) |
| – | `OPENZCA_SERVE_UPLOAD_LIMIT` | `52428800` | Max uploaded file bytes per request (`413` above) |
| – | `OPENZCA_SERVE_REQUEST_TIMEOUT_MS` | `130000` | Time after which a request answers `504` (the operation may still complete) |
| – | `OPENZCA_SERVE_WRITE_INTERVAL_MS` | `300` | Minimum gap between the starts of two writes of one profile |
| – | `OPENZCA_SERVE_QUEUE_MAX` | `100` | Queued writes per profile before `429` |
| – | `OPENZCA_SERVE_READ_CONCURRENCY` | `4` | Reads of one profile running at once |
| – | `OPENZCA_SERVE_JOB_TTL_MS` | `3600000` | How long finished jobs stay readable |
| – | `OPENZCA_SERVE_LOGIN_TIMEOUT_MS` | `180000` | QR login job timeout |
| – | `OPENZCA_SERVE_SHUTDOWN_TIMEOUT_MS` | `30000` | How long shutdown waits for in-flight work |
| – | `OPENZCA_SERVE_ALLOW_PRIVATE_URLS` | `0` | `1` lets media URLs point at private/loopback addresses |
| – | `OPENZCA_SERVE_SESSION_ERROR_CODES` | – | Extra Zalo error codes that mean "session expired" (comma list) |

The server prints one line to stderr when it is ready, for example
`serve: openzca 0.1.60 listening on 127.0.0.1:8787 (1 token(s), profiles shop1,shop2)`, then one access-log line
per request (time, method, path, status, duration, token name). It never logs the token, request bodies or query
values.

**Stopping.** `SIGTERM` or `SIGINT`: the server stops accepting connections, answers new requests on open
connections with `503 unavailable`, waits up to `OPENZCA_SERVE_SHUTDOWN_TIMEOUT_MS` for in-flight requests,
fails running jobs (`unavailable`), releases WebSocket leases, flushes and closes the SQLite workers, removes its
socket and exits `0`. A second signal exits at once with `1`.

**TLS** is not built in. Keep the server on loopback or a Unix socket and reach it through SSH
(`ssh -L 8787:127.0.0.1:8787 data-server`), a VPN, or a reverse proxy that terminates TLS. Do not expose the
port to the internet directly.

## 2. Security

### 2.1. Tokens

Requests send `Authorization: Bearer <token>`. Rules:

- Over TCP a token is required; the server refuses to start without one. The only exception is `--no-auth`,
  accepted only on a loopback host (development).
- On a Unix socket the token is optional: without one, access is controlled by the socket file (`0600`). With a
  token configured, the socket requires it too.
- Tokens are at least 16 characters. They are kept as SHA-256 hashes and compared in constant time.
- The token file must not be readable by group or others (`chmod 600`), or the server refuses to start.

Token file formats:

```text
# one token per line; each is valid for every served profile
2f1c0c3e9a7b4d5e8f60718293a4b5c6
```

```json
{
  "tokens": [
    { "name": "agent-hub", "sha256": "<hex sha256 of the token>", "profiles": ["shop1", "shop2"] },
    { "name": "ops", "token": "<plain token>" }
  ]
}
```

`profiles` limits a token to those profiles (`403` for others). `name` appears in the access log. Make a hash
with `printf %s "$TOKEN" | sha256sum`.

### 2.2. What the server never does

- It never returns or logs cookies, `imei` or credentials. Responses pass through a filter that replaces values
  under keys such as `cookie`, `imei`, `secretKey`, `zpw_enk`, `zpw_sek` and any value of the stored credentials
  with `"[redacted]"`.
- There is no endpoint that takes credentials (`auth login-cred` is not exposed).
- It runs no shell. Message text only travels in request bodies and in zca-js calls.
- Error messages do not contain paths under `OPENZCA_HOME` (they read `$OPENZCA_HOME/…`).

`GET …/auth/status` returns `credentialsPath`, the path of the credentials file on the server (not its content),
like `zca auth status`.

### 2.3. Server paths and URLs

- A media path given as a string (`file`, `thumbnail`, entries of `url` that are not URLs) is accepted only when it
  resolves, symlinks included, to a file under `--media-root`. Relative paths are relative to the media root.
  `..` is refused. Without `--media-root`, string paths are refused: upload the file instead (section 7).
- Media URLs must be `http`/`https` and must not resolve to private, loopback or link-local addresses (unless
  `OPENZCA_SERVE_ALLOW_PRIVATE_URLS=1`). Redirects are followed by the download and are not re-checked.

## 3. Conventions

- Base path `/v1`. Profile endpoints: `/v1/profiles/{profile}/{group}/{command}`, with nested CLI groups kept
  (`db chat messages` → `/db/chat/messages`, `group poll create` → `/group/poll/create`).
- Read-only commands use `GET` with query parameters. Commands with an effect use `POST` with a JSON body
  (`Content-Type: application/json`); media endpoints also take multipart or a raw file body (section 7). A body of
  another type answers `415`. `POST` endpoints do not read the query string (except raw uploads).
- Parameter names are the CLI's arguments and flags in camelCase: `threadId`, `message`, `group`, `replyMessage`,
  `oldestFirst`, `expireMs`. Required fields are marked `*` in section 9.
- Field types:
  - ids (`threadId`, `groupId`, `userId`, `msgId`, …): `[A-Za-z0-9_-]`, at most 128 characters. JSON numbers
    are accepted and turned into strings.
  - booleans: JSON `true`/`false`; in a query `true|false|1|0` (an empty value means `true`).
  - lists (`url`, `targets`, `userIds`, `stickerIds`, `option`): JSON array; in a query a repeated key or a
    comma list.
  - integers (`count`, `limit`, `expireMs`): JSON number or numeric string.
  - `replyMessage`: a JSON object, or the same JSON string the CLI takes.
- Unknown fields answer `400` (this catches typos such as `group_id`).
- Success is `200` with the command's JSON value, `201` for a created profile, `202` for a job.
- Warnings the CLI prints to stderr (for example from `friend online`) come back in the
  `X-Openzca-Warnings` header: a URI-encoded JSON array of strings.

## 4. Errors

Errors always have this body:

```json
{ "error": { "code": "not_logged_in", "message": "Profile \"shop1\" has no credentials. Run: auth login" } }
```

| `code` | HTTP | When | Suggested exit code for a CLI-style wrapper |
|---|---|---|---|
| `bad_request` | 400, 405, 413, 415 | Validation error, unknown field, wrong method, body too large, wrong content type | 2 |
| `unauthorized` | 401 | Missing or wrong token (`WWW-Authenticate: Bearer`) | 2 |
| `forbidden` | 403 | Profile not served (`--profiles`) or not allowed for this token | 2 |
| `not_found` | 404 | Unknown endpoint, profile, job, DB row, media file | 4 |
| `not_logged_in` | 409 | No credentials, login failed, or Zalo rejected the session again after one re-login | 3 |
| `conflict` | 409 | A `db sync` job already runs; a resource already exists; a running `listen` cannot serve a WebSocket request; `replyId` without the DB | 1 |
| `rate_limited` | 429 | The profile's write queue is full (`Retry-After` header) | 1 (retry later) |
| `internal` | 500 | Anything else; the message is generic and the detail goes to the server log | 1 |
| `zalo_error` | 502, 504 | Zalo or the network failed (`502`); the request took longer than `OPENZCA_SERVE_REQUEST_TIMEOUT_MS` (`504`, the operation may still complete) | 1 |
| `unavailable` | 503 | The server is shutting down | 1 (retry later) |

Messages are the text the CLI prints after `Error:`.

## 5. Sessions, queues and limits

- **One Zalo session per profile.** The first request that needs Zalo logs the profile in from its stored
  credentials; later requests reuse that session. `db …` reads and other local endpoints never log in.
- **Credentials changed elsewhere.** If `credentials.json` changes (a CLI `auth login` or `auth logout`), the
  server drops its session and logs in again on the next request.
- **Session rejected by Zalo.** When a request fails with an error that means "session expired" (HTTP 401/403
  from Zalo, a response that cannot be decrypted, or a code listed in `OPENZCA_SERVE_SESSION_ERROR_CODES`), the
  server logs in again and runs the request once more. A second rejection answers `not_logged_in`. Other errors
  are never retried, so a send is not duplicated.
- **Writes** (`POST` with an effect on Zalo) of one profile run one at a time, in arrival order, with at least
  `OPENZCA_SERVE_WRITE_INTERVAL_MS` between their starts. More than `OPENZCA_SERVE_QUEUE_MAX` queued writes answer
  `429` with `Retry-After`.
- **Reads** (`GET` that calls Zalo) of one profile run up to `OPENZCA_SERVE_READ_CONCURRENCY` at once and do not
  wait for writes. Local endpoints (DB, cache, profile admin) skip both lanes.
- Profiles never wait for each other.
- Zalo's own rate limits are not known; keep the write interval conservative.

## 6. Jobs: `db sync`, QR login and history preview

Long operations run as jobs. Starting one answers `202` with the job; poll it with
`GET /v1/profiles/{profile}/jobs/{jobId}`. Jobs live in memory: they do not survive a restart, and finished jobs
are forgotten after `OPENZCA_SERVE_JOB_TTL_MS`.

```json
{
  "jobId": "4b0c…",
  "kind": "db-sync",
  "profile": "shop1",
  "status": "running",
  "createdAt": "2026-12-10T10:00:00.000Z",
  "updatedAt": "2026-12-10T10:00:04.000Z",
  "progress": ["groups: 3/12", "…"]
}
```

| `status` | Meaning | Extra fields |
|---|---|---|
| `pending`, `running` | Working | `progress` (last 200 lines); `cancelRequested: true` after a `DELETE` |
| `qr` | QR login: scan the QR | `qr` (`data:image/png;base64,…`), `qrUpdatedAt` (changes when Zalo renews an expired QR) |
| `scanned` | QR login: the phone scanned it, waiting for confirmation | `scannedBy` (display name) |
| `done` | Finished | `result` |
| `failed` | Failed | `error: {code, message}` |
| `cancelled` | Stopped by `DELETE` | `error: {code: "cancelled"}` |

**`db sync`.** `POST …/db/sync` (same as `db sync`, mode `all`) or `POST …/db/sync/{all|groups|friends|chats|group|chat}`.
`result` is the summary `db sync … --json` prints. One sync per profile at a time: a second one answers
`409 conflict` with the running job id in `X-Openzca-Job`. A sync cannot be cancelled (`DELETE` answers `409`).
Syncs run outside the write/read lanes, so sends keep flowing. The DB must be enabled (`POST …/db/enable`).

**QR login.** `POST …/auth/login` starts `zca auth login` in the server process. The response waits up to 20 s
for the first QR, so it usually already carries `status: "qr"` and `qr`. Show the image to the user, then poll
until `done` (`result: {profile, loggedIn, userId, displayName, cache}`) or `failed`. Credentials are saved on
the server and never returned. A second `POST` while a login runs returns the same job (with the current QR).
`DELETE …/jobs/{jobId}` cancels a login. The login fails after `OPENZCA_SERVE_LOGIN_TIMEOUT_MS`.

**History preview.** `POST …/history/preview` collects references to old messages from the phone, see
[section 9](#post-historypreview). It is the only kind besides the QR login that `DELETE` stops.

`GET …/jobs` lists the profile's jobs.

## 7. Media

`msg image`, `msg video`, `msg voice`, `msg upload`, `group avatar` and `me avatar` take media in three ways:

1. **URL**: `"url": ["https://…"]` (downloaded by the server, checked as in 2.3; `msg voice` passes URLs on).
2. **Server path** under `--media-root`: `"file": "shop1/photo.jpg"`.
3. **Upload**:
   - `multipart/form-data`: the file part is named `file` (several `file` parts for `msg image`, `msg voice` and
     `msg upload` send several files), `thumbnail` for `msg video`; other fields are form fields
     (booleans as `true`/`false`).
   - raw body: the request body is one file, `Content-Type` is its type, the other fields are in the query
     string, and `X-Openzca-Filename` optionally names the file (Zalo shows the name for `msg upload`).

Uploaded files go to a private temporary directory and are deleted when the request ends.
Limits: `OPENZCA_SERVE_UPLOAD_LIMIT` per request, 10 files.

## 8. Working next to `zca listen`

Zalo allows one WebSocket per account session. Uploads of files other than images (`msg upload`, `msg voice`,
`msg video`) and history reads (`msg recent` for DMs, `msg since`, `db sync`) need that WebSocket. The server never opens a
second one:

- **`zca listen` runs for the profile** (this openzca version): the server sends that work through the listener's
  `listen.sock` (protocol 2: `hello`, `upload`, `upload_attachment`, `old_messages`, `history_sync`).
- **No listener runs:** the server opens the WebSocket of its own session only for the duration of the request
  and writes a transient owner record to `listener-owner.json`. A `zca listen` started meanwhile waits up to
  `OPENZCA_LISTEN_OWNER_WAIT_MS` (default 60 s) instead of failing. Requests of one profile that need the
  WebSocket run one after the other.
- **An older `zca listen`** (protocol 1, openzca ≤ 0.1.60) cannot serve these requests: they answer
  `409 conflict` until the listener is restarted with this version. Plain sends, images and reads work.

A history preview (`history_sync`) only runs inside a running `listen`; without one it answers `503`. The planned recycle
of `listen` waits for it, at most `OPENZCA_LISTEN_RECYCLE_SYNC_WAIT_MS` (default 20 minutes), then stops it.

If `listen` recycles or crashes in the middle of a request, that request fails; uploads are not retried because
the file may already be sent.

## 9. Endpoint reference

Server endpoints:

| Method | Path | Auth | Body / query | Response |
|---|---|---|---|---|
| GET | `/v1/health` | none | – | `{"ok":true}` (`503 {"ok":false}` while stopping); nothing else |
| GET | `/v1/version` | token | – | `{"openzca":"0.1.60","api":1}` |
| GET | `/v1/profiles` | token | – | `account list` rows (`name`, `label`, `default`, `active`, `loggedIn`, `createdAt`, `updatedAt`) plus `session` (`none\|logging_in\|ready\|error`) and `listener` (`running\|none`), filtered by `--profiles` and the token |
| POST | `/v1/profiles` | token | `name`*, `label` | `201 {name, label}` (`account add`); `409` if it exists, `403` outside `--profiles` / token scope |
| POST | `/v1/profiles/{p}/account/label` | token | `label`* | `{name, label}` (`account label`) |
| POST | `/v1/profiles/{p}/auth/login` | token | – | `202` job (section 6) |
| POST | `/v1/profiles/{p}/auth/logout` | token | – | `{profile, loggedOut: true}`; also drops the server's session |
| GET | `/v1/profiles/{p}/jobs` | token | – | `{jobs: [...]}` |
| GET | `/v1/profiles/{p}/jobs/{jobId}` | token | – | job |
| DELETE | `/v1/profiles/{p}/jobs/{jobId}` | token | – | `202` job (QR login and history preview only) |
| POST | `/v1/profiles/{p}/history/preview` | token | `fromMs`*, `hashKey`*, `threadIds`* | `202` job ([below](#post-historypreview)) |
| GET | `/v1/profiles/{p}/jobs/{jobId}/items` | token | `after` | references of a history preview |

Profile endpoints (paths after `/v1/profiles/{p}`; `*` = required). Lane: **R** read, **W** write, **L** local
(no Zalo call or no queue), **J** job. **U** accepts uploads (section 7).

| Method | Path | Fields | Lane | CLI command |
|---|---|---|---|---|
| GET | `/auth/status` | – | R | `auth status` |
| POST | `/auth/cache-refresh` | – | W | `auth cache-refresh` |
| GET | `/auth/cache-info` | – | L | `auth cache-info` |
| POST | `/auth/cache-clear` | – | L | `auth cache-clear` |
| POST | `/db/enable` | – | L | `db enable` (no `--path`) |
| GET | `/db/status` | – | L | `db status -j` |
| GET | `/db/me/info` | – | L | `db me info -j` |
| GET | `/db/me/id` | – | L | `db me id` |
| GET | `/db/group/list` | – | L | `db group list -j` |
| GET | `/db/group/info` | `groupId`* | L | `db group info -j` |
| GET | `/db/group/members` | `groupId`* | L | `db group members -j` |
| GET | `/db/group/messages` | `groupId`*, `since`, `from`, `until`, `to`, `limit`, `all`, `oldestFirst` | L | `db group messages -j` |
| GET | `/db/contact/list` | – | L | `db contact list -j` |
| GET | `/db/contact/find` | `query`* | L | `db contact find -j` |
| GET | `/db/contact/info` | `userId`* | L | `db contact info -j` |
| GET | `/db/contact/messages` | `userId`*, `since`, `from`, `until`, `to`, `limit`, `all`, `oldestFirst` | L | `db contact messages -j` |
| GET | `/db/friend/list` | – | L | `db friend list -j` |
| GET | `/db/friend/find` | `query`* | L | `db friend find -j` |
| GET | `/db/friend/info` | `userId`* | L | `db friend info -j` |
| GET | `/db/friend/messages` | `userId`*, `since`, `from`, `until`, `to`, `limit`, `all`, `oldestFirst` | L | `db friend messages -j` |
| GET | `/db/chat/list` | – | L | `db chat list -j` |
| GET | `/db/chat/info` | `chatId`*, `group` | L | `db chat info -j` |
| GET | `/db/chat/messages` | `chatId`*, `group`, `since`, `from`, `until`, `to`, `limit`, `all`, `oldestFirst` | L | `db chat messages -j` |
| GET | `/db/message/get` | `id`* | L | `db message get -j` |
| POST | `/db/sync` | `count` | J | `db sync` |
| POST | `/db/sync/all` | `count` | J | `db sync all` |
| POST | `/db/sync/groups` | – | J | `db sync groups` |
| POST | `/db/sync/friends` | – | J | `db sync friends` |
| POST | `/db/sync/chats` | `count` | J | `db sync chats` |
| POST | `/db/sync/group` | `groupId`* | J | `db sync group <groupId>` |
| POST | `/db/sync/chat` | `chatId`*, `count` | J | `db sync chat <chatId>` |
| POST | `/msg/send` | `threadId`*, `message`*, `group`, `raw`, `replyId`, `replyMessage` | W | `msg send` |
| POST | `/msg/image` | `threadId`*, `file`, `url`, `message`, `group` | W, U | `msg image` |
| POST | `/msg/video` | `threadId`*, `file`, `url`, `message`, `thumbnail`, `group` | W, U | `msg video` |
| POST | `/msg/voice` | `threadId`*, `file`, `url`, `group` | W, U | `msg voice` |
| POST | `/msg/upload` | `threadId`*, `file`, `url`, `message`, `group` | W, U | `msg upload` (`message` is a caption; HTTP only) |
| POST | `/msg/sticker` | `threadId`*, `stickerId`*, `group` | W | `msg sticker` |
| POST | `/msg/link` | `threadId`*, `url`*, `group` | W | `msg link` |
| POST | `/msg/card` | `threadId`*, `contactId`*, `group` | W | `msg card` |
| POST | `/msg/react` | `msgId`*, `cliMsgId`*, `threadId`*, `reaction`*, `group` | W | `msg react` (`NONE` removes) |
| POST | `/msg/typing` | `threadId`*, `group` | W | `msg typing` |
| POST | `/msg/forward` | `message`*, `targets`*, `group` | W | `msg forward` |
| POST | `/msg/delete` | `msgId`*, `cliMsgId`*, `uidFrom`*, `threadId`*, `group`, `onlyMe` | W | `msg delete` |
| POST | `/msg/undo` | `msgId`*, `cliMsgId`*, `threadId`*, `group` | W | `msg undo` |
| POST | `/msg/edit` | `msgId`*, `cliMsgId`*, `threadId`*, `message`*, `group` | W | `msg edit` |
| GET | `/msg/recent` | `threadId`*, `group`, `count`, `source` | R | `msg recent -j` |
| GET | `/msg/since` | `ts`* (Unix ms), `maxPages` (1–200, default 200) | R | `msg since -j` (see below) |
| POST | `/msg/pin` | `threadId`*, `group` | W | `msg pin` |
| POST | `/msg/unpin` | `threadId`*, `group` | W | `msg unpin` |
| GET | `/msg/list-pins` | – | R | `msg list-pins -j` |
| GET | `/msg/member-info` | `userId`* | R | `msg member-info -j` |
| GET | `/group/list` | – | R | `group list -j` |
| GET | `/group/info` | `groupId`* | R | `group info` |
| GET | `/group/members` | `groupId`* | R | `group members -j` |
| POST | `/group/create` | `name`*, `members`* | W | `group create` |
| POST | `/group/poll/create` | `groupId`*, `question`*, `option`*, `multi`, `allowAddOption`, `hideVotePreview`, `anonymous`, `expireMs` | W | `group poll create` |
| GET | `/group/poll/detail` | `pollId`* | R | `group poll detail` |
| POST | `/group/poll/vote` | `pollId`*, `option`* | W | `group poll vote` |
| POST | `/group/poll/lock` | `pollId`* | W | `group poll lock` |
| POST | `/group/poll/share` | `pollId`* | W | `group poll share` |
| POST | `/group/rename` | `groupId`*, `name`* | W | `group rename` |
| POST | `/group/avatar` | `groupId`*, `file`* | W, U | `group avatar` |
| POST | `/group/settings` | `groupId`*, `lockName`, `unlockName`, `signAdmin`, `noSignAdmin` | W | `group settings` |
| POST | `/group/add` | `groupId`*, `userIds`* | W | `group add` |
| POST | `/group/remove` | `groupId`*, `userIds`* | W | `group remove` |
| POST | `/group/add-deputy` | `groupId`*, `userId`* | W | `group add-deputy` |
| POST | `/group/remove-deputy` | `groupId`*, `userId`* | W | `group remove-deputy` |
| POST | `/group/transfer` | `groupId`*, `newOwnerId`* | W | `group transfer` |
| POST | `/group/block` | `groupId`*, `userId`* | W | `group block` |
| POST | `/group/unblock` | `groupId`*, `userId`* | W | `group unblock` |
| GET | `/group/blocked` | `groupId`* | R | `group blocked` |
| POST | `/group/enable-link` | `groupId`* | W | `group enable-link` |
| POST | `/group/disable-link` | `groupId`* | W | `group disable-link` |
| GET | `/group/link-detail` | `groupId`* | R | `group link-detail` |
| POST | `/group/join-link` | `linkId`* | W | `group join-link` |
| GET | `/group/pending` | `groupId`* | R | `group pending` |
| POST | `/group/review` | `groupId`*, `userId`*, `action`* (`approve`\|`deny`) | W | `group review` (response: `{action, userId, success, result}`) |
| POST | `/group/leave` | `groupId`* | W | `group leave` |
| POST | `/group/disperse` | `groupId`* | W | `group disperse` |
| GET | `/friend/list` | – | R | `friend list -j` |
| GET | `/friend/find` | `query`* | R | `friend find -j` |
| GET | `/friend/online` | – | R | `friend online -j` |
| GET | `/friend/recommendations` | – | R | `friend recommendations -j` |
| POST | `/friend/add` | `userId`*, `message` (default `Hello!`) | W | `friend add` |
| POST | `/friend/accept` | `userId`* | W | `friend accept` |
| POST | `/friend/reject` | `userId`* | W | `friend reject` |
| POST | `/friend/cancel` | `userId`* | W | `friend cancel` |
| GET | `/friend/sent` | – | R | `friend sent -j` |
| GET | `/friend/request-status` | `userId`* | R | `friend request-status` |
| POST | `/friend/remove` | `userId`* | W | `friend remove` |
| POST | `/friend/alias` | `userId`*, `alias`* | W | `friend alias` |
| POST | `/friend/remove-alias` | `userId`* | W | `friend remove-alias` |
| GET | `/friend/aliases` | – | R | `friend aliases -j` |
| POST | `/friend/block` | `userId`* | W | `friend block` |
| POST | `/friend/unblock` | `userId`* | W | `friend unblock` |
| POST | `/friend/block-feed` | `userId`* | W | `friend block-feed` |
| POST | `/friend/unblock-feed` | `userId`* | W | `friend unblock-feed` |
| GET | `/friend/boards` | `conversationId`* | R | `friend boards -j` |
| GET | `/sticker/search` | `keyword`*, `limit` | R | `sticker search -j` |
| GET | `/sticker/detail` | `stickerIds`* | R | `sticker detail -j` |
| GET | `/me/info` | – | R | `me info -j` |
| GET | `/me/id` | – | R | `me id` (response `{userId}`) |
| POST | `/me/update` | `name`, `gender`, `birthday` | W | `me update` |
| POST | `/me/avatar` | `file`* | W, U | `me avatar` |
| GET | `/me/avatars` | – | R | `me avatars -j` |
| POST | `/me/delete-avatar` | `id`* | W | `me delete-avatar` |
| POST | `/me/reuse-avatar` | `id`* | W | `me reuse-avatar` |
| POST | `/me/status` | `status`* | W | `me status` |
| GET | `/me/last-online` | `userId`* | R | `me last-online` |

### `GET …/msg/since`

Every message of the account (DMs and groups, its own included) with a time `>= ts`, oldest first, each in the
shape `zca listen --raw --self` prints and POSTs to `--webhook` (built by the same code). Use it to fill the gaps of
a webhook consumer that was down: `listen` does not retry webhook posts. Media is not downloaded: `mediaPath(s)` and
`quoteMediaPath(s)` are absent, URLs are kept, and a `[media attached: …]` line in `content` shows the URL. Dedupe
on `msgId` on the consumer side.

```json
{
  "messages": [ { "threadId": "…", "msgId": "…", "cliMsgId": "…", "content": "…", "chatType": "group", "senderId": "…", "ts": "1765500000123", "metadata": { "isGroup": true } } ],
  "complete": true,
  "oldestTs": 1765500000000,
  "pages": { "user": 4, "group": 4 },
  "stopReason": { "user": "empty", "group": "empty" }
}
```

- The server reads the DM stream, then the group stream, of `old_messages`. Zalo serves each from the **oldest** message
  it still holds (about two weeks back) to the newest, so the server reads forward and drops what is older than `ts`.
  A stream stops with `stopReason`: `empty` (an empty page: the end of the stream), `no_progress` (a page repeated, or
  had no `msgId` to go on from), `max_pages` (`maxPages` pages read), `timeout` (12 s without a page) or `closed` (the
  WebSocket closed).
- `complete: true` only when both streams stopped with `empty`: every message from `ts` until the request that Zalo
  still holds is in `messages`. `complete: false` means messages may be missing, the newest ones first; `messages` has
  what was read until then. Ask again later, or with a higher `maxPages` after `max_pages`. A later `ts` does not help:
  the read starts at the same place.
- **Cost:** every read goes through all the messages Zalo holds, whatever `ts` is: one request to Zalo per page (at
  most 50 messages seen per page) and one more for the empty page, per stream.
- `oldestTs`: the oldest message time seen, including messages older than `ts` (`null` when no page had a message). In
  practice how far back Zalo still goes; it says nothing about whether the read is complete.
- `ts` is required and must be an integer; more than `OPENZCA_SINCE_MAX_LOOKBACK_MS` (default 72 h) in the past
  answers `400`.
- WebSocket rules of section 8 apply (through `listen.sock` when `listen` runs, otherwise a short lease). One
  `msg/since` per profile runs at a time: a second one answers `409 conflict`. It runs in the read lane and does not
  hold up sends. A long crawl can hit `OPENZCA_SERVE_REQUEST_TIMEOUT_MS` (`504`).

**Known limitation of `msg/recent` and `db/sync`.** Their reads of `old_messages` (DMs; groups when the group history
endpoint fails) still assume that the first page is the newest and go the other way. They can return old messages
instead of the latest ones, or stop before the latest. Use `msg/since` when no message may be missing.

### `POST …/history/preview`

Asks the phone for old messages, over the WebSocket of the running `zca listen`, and keeps **references** to them: ids,
time, kind and a keyed hash. No text and no names. It serves to compare what the phone has with what the caller stored.
**The holder of the phone may have to confirm** in the Zalo app, within 120 s. Live messages, sends and uploads go on.

Body (JSON):

| Field | Meaning |
|---|---|
| `fromMs`* | Messages from this Unix time in ms (a number), at most 90 days ago |
| `hashKey`* | 32 random bytes in hex, new for every job; never returned or logged |
| `threadIds`* | 1 to 2,000 conversation ids (strings). The phone lists its conversations; only these are then asked for, the rest of the list is dropped at once |

`202` with the job (`kind: "history-preview"`). `409` when one already runs for the profile (`X-Openzca-Job` names it),
`503` when no `listen` runs or it is too old, `400` for bad fields.

`GET …/jobs/{jobId}` adds `history`:

```json
{
  "phase": "fetching",
  "device": "active",
  "decoderSha256": "…",
  "listedAt": 1767150000000,
  "listed": 118, "unresolved": 0,
  "messages": 1200, "unknownSenders": 0, "items": 1150,
  "conversations": [ { "threadId": "…", "chat": "group", "messages": 1150, "errors": [] } ]
}
```

- `phase`: `starting`, `listing`, `fetching`. `device`, the phone's last word: `active`, `asleep`, `waiting_confirm`,
  `confirmed`, `rejected`, `cancelled`, `busy`, `low_storage`, `logged_out`, or `null`.
- `listedAt`: when the phone announced its list, so newer messages may be missing; `listed`: conversations in it; `unresolved`: how many of them Zalo gave
  no id for (a wanted one may be among them).
- `conversations`: the wanted ones that are in the list. `messages` is `null` until the conversation is read. `errors`
  has one entry per piece that is missing: the phone's code, or `-1` when the request failed twice. A conversation
  with `errors` is incomplete.
- `messages`: read so far, repeated ones included; `items`: references kept.
- The fields from `phase` to `unknownSenders` are absent until the listener's first report.

`GET …/jobs/{jobId}/items?after=N` returns up to 1,000 references from position `N` (default 0):
`{items, next, done}`. Pass `next` as the next `after`. `done: true` means the job is complete and this is the last page.
References can be read while the job runs.

```json
{ "threadId": "…", "chat": "direct", "msgId": "…", "cliMsgId": "…", "ts": 1767100000000, "type": "text",
  "recalled": false, "textHash": "…", "photoUrl": null, "direction": "in" }
```

- `msgId` or `cliMsgId` is `null` when the phone has none (often `msgId`, for messages the account sent).
- `direction`: `in`, `out`, or `unknown` when Zalo did not name the sender (`unknownSenders` counts them).
- `type`: `text`, `photo`, `sticker`, `file`, `voice`, `video`, `gif`, `link`, `location`, `deleted` (recalled), `other`.
- `textHash`, only for `text`: hex HMAC-SHA256 with `hashKey` over the UTF-8 bytes of the normalised text; `null` when it is
  empty. **Normalised**: `\r\n` and `\r` become `\n`; Unicode white space is trimmed at both ends; when the last line is
  the `[reply context: …]` line `listen` appends, it is removed and the rest trimmed again; NFC. Test vectors for other
  implementations: `tests/fixtures/history-text-vectors.json`.
- `photoUrl`: only for photos, only `https`.

A job ends `done` only when every wanted conversation was read, save for the pieces in `errors`. Otherwise it is
`failed` and its references are dropped (`items` answers `409`). `error.code`:

| Code | Meaning |
|---|---|
| `refused` | Zalo refused the sync request. |
| `no_answer` | The phone did not answer. It may be offline. |
| `phone_asleep` | Zalo is in the background on the phone and did not wake up. |
| `not_confirmed` | The request was not confirmed on the phone in time. |
| `rejected` | The request was refused on the phone. |
| `phone_cancelled` | The sync was cancelled on the phone. |
| `phone_busy` | The phone is syncing with another device. |
| `low_storage` | The phone does not have enough free storage. |
| `phone_logged_out` | The phone is logged out. |
| `stalled` | The phone stopped sending data. |
| `incomplete_list` | The phone could not send its whole list of conversations. |
| `download` | The data from the phone could not be downloaded. |
| `decoder` | Zalo's decoder could not be loaded. |
| `decode` | The data from the phone could not be read. |
| `id_lookup` | Zalo did not answer which conversations the phone listed. |
| `too_many_messages` | The conversations hold more than 200,000 messages in this period. |
| `connection` | The listener lost its connection to Zalo. |
| `listener_restart` | The listener had to restart. |
| `listener_gone` | The listener ended. |
| `abandoned` | Nobody asked about the job for too long. |

- At most 200,000 messages; over that the job fails, it never returns a part.
- `DELETE …/jobs/{jobId}` stops the job, tells the phone and drops the references. On a finished job it forgets the job.
- A running job that nobody asks about (`GET` of the job or its items) for 60 s stops by itself (`abandoned`).
- References live in the server's memory only and are forgotten 10 minutes after the job ended.

### Examples

```bash
API=http://127.0.0.1:8787/v1
AUTH="Authorization: Bearer $OPENZCA_SERVE_TOKEN"

curl -s -H "$AUTH" "$API/profiles"
curl -s -H "$AUTH" "$API/profiles/shop1/me/info"

# send a formatted message to a group, mentioning a member by name
curl -s -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"threadId":"1234567890","message":"**Hi** @Lan, order #42 is ready","group":true}' \
  "$API/profiles/shop1/msg/send"

# reply to a stored message
curl -s -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"threadId":"200","message":"Done","replyId":"7001"}' "$API/profiles/shop1/msg/send"

# react, then remove the reaction
curl -s -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"msgId":"7001","cliMsgId":"7101","threadId":"200","reaction":"HEART"}' "$API/profiles/shop1/msg/react"
curl -s -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"msgId":"7001","cliMsgId":"7101","threadId":"200","reaction":"NONE"}' "$API/profiles/shop1/msg/react"

# the last 50 messages of a group from the local DB
curl -s -H "$AUTH" "$API/profiles/shop1/db/group/messages?groupId=1234567890&limit=50"

# image from a URL, with a caption
curl -s -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"threadId":"200","url":["https://example.com/p.jpg"],"message":"New stock"}' "$API/profiles/shop1/msg/image"

# upload a local file (multipart)
curl -s -H "$AUTH" -F threadId=200 -F message="Invoice" -F file=@invoice.pdf "$API/profiles/shop1/msg/upload"

# upload a local file (raw body)
curl -s -H "$AUTH" -H 'Content-Type: application/pdf' -H 'X-Openzca-Filename: invoice.pdf' \
  --data-binary @invoice.pdf "$API/profiles/shop1/msg/upload?threadId=200"

# history sync as a job
JOB=$(curl -s -H "$AUTH" -X POST "$API/profiles/shop1/db/sync/groups" | jq -r .jobId)
curl -s -H "$AUTH" "$API/profiles/shop1/jobs/$JOB"

# QR login: create the profile, start the login, show .qr, poll until done
curl -s -H "$AUTH" -H 'Content-Type: application/json' -d '{"name":"shop3"}' "$API/profiles"
curl -s -H "$AUTH" -X POST "$API/profiles/shop3/auth/login" | jq -r .qr
```

## 10. Every CLI command and its endpoint

| CLI command | Endpoint | Note |
|---|---|---|
| `account list` | `GET /v1/profiles` | plus `session`, `listener` |
| `account current` / `whoami` | not exposed | Requests always name their profile; the CLI default profile does not apply |
| `account switch <name>` | not exposed | Changes the CLI default profile of the server user; no meaning over HTTP |
| `account add [name]` | `POST /v1/profiles` | `name` required over HTTP |
| `account label <name> <label>` | `POST …/account/label` | |
| `account remove <name>` | not exposed | Destructive local admin (deletes credentials and data) |
| `auth login` | `POST …/auth/login` (job) | QR as data URL in the job |
| `auth login --qr-base64` | `POST …/auth/login` (job) | Same flow, in-process |
| `auth login-cred [file]` | not exposed | Takes cookies and `imei`; credentials never travel over the API |
| `auth logout` | `POST …/auth/logout` | |
| `auth status` | `GET …/auth/status` | |
| `auth cache-refresh` / `cache-info` / `cache-clear` | `POST …/auth/cache-refresh`, `GET …/auth/cache-info`, `POST …/auth/cache-clear` | |
| `db enable` | `POST …/db/enable` | `--path` not accepted (it picks a server path) |
| `db disable` | not exposed | Local admin: turns off history recording for every consumer |
| `db reset` | not exposed | Destructive: deletes the SQLite file |
| `db status` | `GET …/db/status` | |
| `db me info` / `id` | `GET …/db/me/info`, `…/db/me/id` | |
| `db group list` / `info` / `members` / `messages` | `GET …/db/group/…` | |
| `db contact …`, `db friend …` | `GET …/db/contact/…`, `…/db/friend/…` | |
| `db chat list` / `info` / `messages` | `GET …/db/chat/…` | |
| `db message get` | `GET …/db/message/get` | |
| `db sync [all\|groups\|friends\|chats\|group\|chat]` | `POST …/db/sync[/mode]` (job) | |
| `msg send` | `POST …/msg/send` | |
| `msg analyze-text` | not exposed | Debugging aid for the CLI; `msg send` does the same expansion |
| `msg image` / `video` / `voice` / `upload` | `POST …/msg/image` … | URL, media-root path or upload |
| `msg sticker` / `link` / `card` / `react` / `typing` / `forward` / `delete` / `undo` / `edit` | `POST …/msg/…` | |
| `msg recent` | `GET …/msg/recent` | |
| `msg since` | `GET …/msg/since` | |
| `msg pin` / `unpin` | `POST …/msg/pin`, `…/msg/unpin` | |
| `msg list-pins` / `member-info` | `GET …/msg/list-pins`, `…/msg/member-info` | |
| `group …` (every command, incl. `group poll …`) | `…/group/…` | see section 9 |
| `friend …` (every command) | `…/friend/…` | `block`/`unblock` and `block-feed`/`unblock-feed` are separate endpoints |
| `sticker search` / `detail` | `GET …/sticker/…` | |
| `me …` (every command) | `…/me/…` | |
| `listen` | not exposed | Event stream is phase 3 (section 12) |
| `serve` | – | This server |

## 11. Integration guide

For a client that today runs `zca --profile <p> <command>` (agent-hub's dispatcher, the OpenClaw plugin):

1. **Run one server per OS user that owns the profiles** (on the data-server: the `agenthub-zalo` user), as a
   service. Prefer a Unix socket (`--socket`), or loopback TCP with a token from a `0600` token file, and
   `--profiles` with the profiles this server is for. Example systemd unit:

   ```ini
   [Service]
   User=agenthub-zalo
   Environment=OPENZCA_SERVE_TOKEN_FILE=/home/agenthub-zalo/.openzca/serve-tokens
   ExecStart=/usr/bin/zca serve --host 127.0.0.1 --port 8787 --profiles shop1,shop2
   KillSignal=SIGTERM
   TimeoutStopSec=40
   Restart=on-failure
   ```

2. **Map commands one by one.** Positional arguments and flags become fields with the camelCase names in
   section 9. The response body is what the command printed with `-j`, so existing parsers keep working. If the
   caller needs exit codes, use the table in section 4.
3. **Handle `429` and `503`** by retrying after `Retry-After` (or a short back-off). Do not retry a write after a
   timeout or a `502` without checking: the message may have been sent.
4. **Long operations:** start `db sync` and `auth login` as jobs, then poll `GET …/jobs/{jobId}` every 1–2 s.
   For QR login, render `qr` as an image and keep polling: `qr` changes when Zalo renews it.
5. **`zca listen`** keeps running as today for incoming messages. With this version on both sides, `db sync` no
   longer needs the listener to be stopped first: the server reads history through `listen.sock`.
6. **Health checks** use `GET /v1/health` (no token, reveals nothing). `GET /v1/profiles` shows each profile's
   `session` and `listener` state.
7. **Multi-tenant callers** use one token per tenant in the JSON token file with `profiles` set, so a tenant
   cannot reach another tenant's profiles.

## 12. Event stream (phase 3, design only)

Not implemented. Proposed design for incoming events (`listen --raw` over HTTP):

- `zca serve --listen shop1,shop2` makes the server the permanent WebSocket owner of those profiles: it takes the
  owner lock, serves `listen.sock` for CLI commands, and runs the same inbound pipeline as `listen` (media cache,
  DB writes, webhook).
- `GET /v1/profiles/{p}/events` (Server-Sent Events). Each event is one `listen --raw` JSON object:
  `event: message|reaction|lifecycle`, `id: <monotonic sequence>`, `data: <json>`. A heartbeat comment every 15 s.
- Resume with `Last-Event-ID`: the server keeps a ring buffer per profile (for example the last 1 000 events or
  10 minutes); an id older than the buffer answers with an `event: gap` first. For lossless delivery use the DB
  (`db chat messages` since a timestamp) after a gap.
- Filters as query parameters: `kinds=message,reaction`, `threadId=…`, `self=true`.
- Token scopes apply; one stream per profile and token is enough, several are allowed.
- Prerequisite: move the ~800-line `listen` action out of `cli.ts` into `src/lib/listen/` so the CLI and the
  server share it, with lock tests like the other commands. WebSocket alternatives were considered; SSE is enough
  for one-way events, passes proxies and reconnects natively.

## 13. Reading the SQLite DB from another machine (direction only)

Not implemented. Options, none blocked by this API:

- a read-only SQL endpoint: open the file with `node:sqlite` in read-only mode in a separate worker, accept one
  `SELECT`, cap rows and time, and filter by the token's profiles (every table has a `profile` column);
- Datasette on the same machine, behind the same VPN or proxy;
- Litestream replication of the SQLite file to object storage, read on the other machine.

## 14. Not verified against real Zalo

Everything above is tested with a scripted fake of zca-js. Still to check with a test profile:

- which errors mean "session expired" after a pooled session sits idle for hours (the classifier in
  `src/lib/serve/errors.ts`; extend it with `OPENZCA_SERVE_SESSION_ERROR_CODES`);
- whether a pooled session stays valid while `zca listen` recycles and logs in again with the same cookie;
- history reads (`old_messages`) and uploads proxied through a running `listen`, including `msg/since` (speed;
  the order of the pages was measured on a real account on 2027-01-02);
- the history preview: Zalo's real decoder with its restrictions, and what an Android phone answers;
- QR login in the server process, including QR expiry and renewal;
- Zalo's tolerance of the default write interval (300 ms) and of parallel reads.
