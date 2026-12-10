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
