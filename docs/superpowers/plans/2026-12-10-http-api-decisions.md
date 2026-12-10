# HTTP API: decisions log

Decisions taken while implementing `docs/superpowers/plans/2026-12-10-http-api.md`, for the owner to review.
The owner approved D1–D5 of the plan on 2026-12-10 and asked the implementer to decide everything else.

| # | Decision | Why |
|---|---|---|
| D1 | TCP always needs a token; a Unix socket (0600) or `--no-auth` (loopback only) can run without | Approved |
| D2 | Uploads: raw body (one file) and multipart via `busboy` | Approved |
| D3 | `listen` waits up to `OPENZCA_LISTEN_OWNER_WAIT_MS` (default 60 s) when the owner lock is a transient lease of `serve` | Approved |
| D4 | `POST /v1/profiles` and `POST …/db/enable` in phase 1, no `--path` over HTTP | Approved |
| D5 | Read as "keep parity": `auth/status` returns `credentialsPath` like the CLI | Approved |

## Decisions taken during implementation (not reviewed yet)

### Refactor (`src/lib/ops`)

| # | Decision | Why |
|---|---|---|
| I1 | Ops return the command's `--json` value; the CLI keeps all text rendering (tables, `util.inspect`, one-line messages) | One value per command for both CLI and HTTP; CLI output stays byte-identical (lock test) |
| I2 | `cliContext()` resolves the profile before the op runs | Same as every command before except a rare ordering difference: when the profile is missing *and* the input is invalid, the profile error now wins. Lock test unchanged |
| I3 | Typed `OpError` codes (`bad_request`, `not_found`, `not_logged_in`, `conflict`, …) thrown by helpers, same messages | HTTP status mapping without parsing messages |
| I4 | `msg upload` gets an HTTP-only `message` (caption) field; the CLI has no flag for it | Agent integrations want a caption; `listen.sock` protocol 2 carries it |
| I5 | `msg analyze-text` and its CLI code are left as they were | Plan: CLI-only unless asked |
| I6 | Signal handlers of `runtime.ts` are installed explicitly by `cli.ts` (no side effect at import) | `serve` installs its own graceful handlers |

### `listen.sock`

| # | Decision | Why |
|---|---|---|
| L1 | Protocol 2: `hello`, `upload` (+caption), `upload_attachment` (runs `api.uploadAttachment` in the listener), `old_messages` (a session on one connection) | `upload_attachment` lets native video, voice and multi-file sends go through the listener unchanged |
| L2 | `listen.sock` is created with mode 0600 | Only the owning user may drive the WebSocket |
| L3 | Protocol 1 is detected by its "Unsupported IPC request kind" answer to `hello`; requests that need the WebSocket then answer `409 conflict` | Never open a second WebSocket next to a running listener |
| L4 | Mid-request listener recycle: the request fails; old_messages pages are **not** retried through a lease (the plan said "retried once") | Simpler and avoids racing the restarting listener; the client retries |

### Server

| # | Decision | Why |
|---|---|---|
| S1 | WebSocket lease is a per-profile mutex (one WebSocket user at a time) instead of a ref-counted shared lease | zca-js consumers each call `start()`/`stop()`; serialising them is safe and simple. Cost: two uploads of one profile without a running `listen` wait for each other |
| S2 | Ids are validated with `^[A-Za-z0-9_-]{1,128}$`, not digits only | Matches the task spec; message ids and link ids are not always digits |
| S3 | Responses are redacted (`"[redacted]"` for secret keys and for any value of the stored credentials) instead of failing with `internal` | A stray field in a Zalo response must not break a send that already happened |
| S4 | Media URL guard: http/https only, no credentials in URL, host must not resolve to private/loopback/link-local (opt-out `OPENZCA_SERVE_ALLOW_PRIVATE_URLS=1`); redirects are not re-checked | SSRF protection without changing the shared download code used by the CLI |
| S5 | Media field is `file` (the CLI argument name), not `path` as the plan wrote; extra uploaded files are appended to `url` | Same names as the CLI; the ops already treat non-URL `url` entries as local files |
| S6 | Raw body upload: fields in the query string, file name in `X-Openzca-Filename` | D2 asked for raw uploads; a raw body has no room for fields |
| S7 | `db sync` paths follow the plan (`/db/sync`, `/db/sync/{mode}`); jobs run outside the read/write lanes; a sync cannot be cancelled (`DELETE` → 409) | The sync code has no cancellation points; marking it cancelled while it runs would allow two syncs at once |
| S8 | A second `POST …/auth/login` while a login runs returns that job (202), as in the plan | The caller gets the current QR |
| S9 | `GET /v1/profiles` returns the `account list` fields (`default`, `loggedIn`, …) plus `session` and `listener`, not the plan's `isDefault`/`hasCredentials` names | Same names as the CLI JSON |
| S10 | `/v1/version` needs a token; `/v1/health` does not and returns only `{ok}` | Version is information about the host |
| S11 | Timeout: after `OPENZCA_SERVE_REQUEST_TIMEOUT_MS` the request answers `504` with code `zalo_error`; the op keeps running | Cancelling a half-sent message is not possible |
| S12 | Session-expiry classifier: ZaloApiError with HTTP 401/403, "Failed to parse response data", or a code in `OPENZCA_SERVE_SESSION_ERROR_CODES` | Unverified against Zalo; one place to extend |
| S13 | Token minimum length 16; token file refused when group/other can read it; JSON token entries may hold `sha256` or `token` | Avoid weak or leaked tokens |
| S14 | Errors replace `OPENZCA_HOME` in messages with `$OPENZCA_HOME`; access log has method, path, status, ms, token name only | Plan 2.2 / 3.4 |
| S15 | Warnings the CLI prints to stderr go to the `X-Openzca-Warnings` header | The body must stay equal to the CLI JSON |
| S16 | `serve` exits 0 after a graceful shutdown, 1 on a second signal | Plan 3.4 |
| S17 | Exposed beyond the phase-1 table: every command except `account current/switch/remove`, `auth login-cred`, `db disable`, `db reset`, `db enable --path`, `msg analyze-text`, `listen` | Phase 2 scope; exclusions as in plan section 5 |
| S18 | Phases 1 and 2 landed in one `feat(serve)` commit | They share the route table, the server and the tests; splitting them would only produce an artificial intermediate state |
| S19 | New dependency `busboy` (+ `@types/busboy` dev) | D2 |
| S20 | `CLAUDE.md` is **not** changed on this branch; the architecture update is proposed below | The owner's working copy on `main` has an uncommitted rewrite of `CLAUDE.md` (+217/−85 lines). Any edit here would conflict with it. Paste the text below into section 4 after committing the rewrite |

### Proposed text for CLAUDE.md, section 4 "Kiến trúc"

Replace the `src/cli.ts` line and add the new modules to the tree:

```
src/
  cli.ts              (~2 900 dòng) Định nghĩa CLI bằng Commander.js. Handler chỉ đọc cờ, gọi op trong
                      src/lib/ops/ và in kết quả (bảng, text, -j). Riêng `listen`, `auth login`,
                      `auth login-cred`, `msg analyze-text` vẫn nằm trọn trong cli.ts
  lib/ops/*.ts        Logic từng lệnh: (ctx: OpContext, input) => Promise<giá trị -j>. Dùng chung cho CLI và
                      `serve`. Lỗi là OpError có code (bad_request, not_found, not_logged_in, conflict…)
  lib/ops/context.ts  OpContext: profile, getApi() lazy, warn, ws (WebSocket: lease hoặc listen.sock),
                      checkLocalPath (CLI nhận mọi path, server chỉ nhận path trong --media-root)
  lib/serve/          `zca serve`: server.ts (node:http, auth, định tuyến, job, tắt êm), routes.ts (bảng
                      endpoint ↔ op), session-pool.ts, profile-queue.ts, jobs.ts, ws.ts (lease/listen.sock),
                      body.ts (JSON, multipart, raw), media-guard.ts, tokens.ts, config.ts, errors.ts
  lib/listener-ipc.ts, listener-ipc-client.ts   listen.sock protocol 2 và khoá owner (transient cho serve)
  lib/debug-log.ts, runtime.ts, zalo-directory.ts, db-helpers.ts, db-sync.ts, history.ts, listen-inbound.ts
                      Helper tách ra từ cli.ts
tests/cli-lock.test.ts  Khoá output của mọi lệnh CLI (snapshot) với fake zca-js
                      (tests/fixtures/fake-zca, nạp bằng `node --import`); UPDATE_CLI_SNAPSHOTS=1 để ghi lại
tests/serve-*.test.ts   Test HTTP API (in-process và tiến trình thật)
```

Add to "Cơ chế chính":

- **`serve`:** một API zca-js cho mỗi profile, đăng nhập lazy, tự đăng nhập lại một lần khi Zalo từ chối phiên.
  Ghi theo hàng đợi tuần tự từng profile, đọc song song có giới hạn. Việc cần WebSocket đi qua `listen.sock`
  nếu `listen` đang chạy, không thì mượn WebSocket ngắn hạn (khoá owner `transient`). Tài liệu:
  `docs/http-api.md`.
- **Thêm/sửa lệnh:** viết logic trong `src/lib/ops/`, handler CLI chỉ in kết quả, rồi thêm dòng vào
  `src/lib/serve/routes.ts` và bảng ở `docs/http-api.md`. Đổi output CLI có chủ ý thì ghi lại snapshot.

Add to section 6 (environment): `OPENZCA_SERVE_*` (xem README mục serve), `OPENZCA_LISTEN_OWNER_WAIT_MS`.
