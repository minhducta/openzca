# Trial: the sync box, and old messages from the phone

A throwaway harness, not part of openzca. It never goes to `main` and is deleted after the trial. It shows a page with the QR codes of several login kinds, the user scans each one and presses **Từ chối** (decline), and the answers come out as counts and fixed words. That is **part A**. **Part B** (`TRIAL_PART=B`, a session of its own, see below) logs in and fetches the old messages of the last 30 days from the phone, to see whether they are complete and can be matched.

**It contacts Zalo as soon as someone presses "Lấy mã QR" or the check command runs. Do neither without the approval for the trial.** All tests use stubs.

| Kind | What it sends |
|---|---|
| K0 | Nothing: the user opens the real `chat.zalo.me` |
| K1 | What zca-js 2.2.0 (openzca today) sends |
| K2 | K1 with `continue` and `Referer` of `chat.zalo.me` |
| K3 | What zca-js sends at the pin (`scripts/build-zca-js.sh`) |
| K4 | K3 with `cliGenQR=1` and a Chrome User-Agent; offered only if K0 shows the box and K2 and K3 do not |

## Run it

Two containers from one image. **harness** has the page and only an internal network. **gate** forwards the page's port to it and is its only way out: an HTTP `CONNECT` proxy to public addresses on port 443.

```bash
docker build -t trial:<sha> .
docker compose -p <project> --env-file <file> up -d
docker compose -p <project> --env-file <file> down -v
```

| Variable | Needed | Meaning |
|---|---|---|
| `TRIAL_IMAGE` | yes | Image tag, for both containers |
| `TRIAL_LABEL` | yes | Value of the `project` label |
| `TRIAL_PUBLISH` | yes | `address:port` on the host. The page itself listens on 8086 in the containers |
| `PUBLIC_ORIGIN` | yes | Origin of the page, `https://…` without a path. Calls from another origin are refused |
| `HUB_CHANNEL_NAMES` | yes | JSON array with the display names of every personal channel of the hub. `[]` only if there is none. Keep it out of git |
| `CLIENT_IP_HEADER` | no | Header with the visitor's address, for the rate limits. The reverse proxy must **overwrite** it. Without it all visitors share one limit |
| `TRIAL_PART` | no | `A` (default) or `B` |
| `PART_B_LOGIN` | part B | What part A found: the first kind that showed the box (`K1`…`K4`), or `none` when there is no such kind to log in with (none showed it, or those that might could not be tested): part B then logs in with K1 |
| `HUB_UID_HASHES` | part B | Salted hashes of the account ids of every personal channel of the hub, see below |

`HUB_UID_HASHES` is `{"salt":"<at least 32 hex digits>","hashes":["<hex>", …]}` with `hash = sha256(salt + ":" + id)`. This makes it from ids on stdin, one per line, and prints no id:

```bash
<ids> | docker run --rm -i --network none <image> node src/cli/hash-uids.ts
```

The harness does not start part B when a setting is missing or has the wrong form (exit 2, the name of the setting on stderr).

Ports inside: 8086 (page, harness and gate), 3128 (proxy, gate, answers the harness only). The page needs https in front: its cookie is `Secure`.

**Check the host once:** if `docker info` says `No swap limit support`, Docker drops `memswap_limit` and the harness's memory can reach swap when the host runs short.

## Commands

```bash
docker exec <harness> node src/cli/pair.ts approve CODE   # let in the browser that shows this code
docker exec <harness> node src/cli/pair.ts revoke         # let nobody in
docker exec <harness> node src/cli/check.ts               # account-free check. CONTACTS ZALO
docker logs <harness>                                     # the results, one JSON line per step
docker logs <gate>                                        # host names the harness connected to
```

- **approve** exits 0 when a browser was waiting with that code, 1 when none was (wrong, used, older than 60 minutes). The code is not a secret: it only works for the browser that already holds the matching cookie. A newly approved browser replaces the one before.
- **check** exits 0 when the login page answers and the decoder loads; it prints the decoder's SHA-256. Exit **3** means the decoder needs `new Function`: stop and ask, do not remove the Node flag. Exit 1 is any other failure.
- **Restarting the harness** loses the page's state and the approval, not the printed results. The user gets a new code and can jump to the step they were at.
- **Stop with `docker compose stop` or `down`, never `kill`:** on the confirm screen the harness waits up to 25 s for the phone, to log out a session confirmed at the last moment. The gate has to outlive the harness, which logs out through it: Compose takes care of that (`depends_on`). Stopping the containers one by one, stop **the harness first, then the gate**.

## Part B

| Step | What happens |
|---|---|
| B1 | Log in **with** the box ticked, wait up to 30 s for the phone's one-time key, list the conversations with it, wait 3 minutes, fetch the messages |
| B2 | The user replies from the phone; a second, short sync; live messages against synced ones |
| B3 | `old_messages` of Zalo's servers against the history; old photo links (status only); the user compares three conversations with the phone |
| B4 | Log out, log in **without** the box, sync without the key |
| B5 | Log out; is the session gone from the phone's list? |

The order is B4, B2, B3, B5 in three cases:

- `PART_B_LOGIN=none`: no box to tick. K1 from the first scan; no other kind is tried.
- The kind cannot log in: it stopped at the trusted-device flow, or failed twice. K1 is used from then on.
- B1 fetched nothing.

When K1 cannot log in either, the page says that no other kind is left. The user can try again, up to 6 scans per step, or go on; from B4 without a history that leads to B5.

Messages, names, ids and the session are in memory only: a message is reduced to ids, time, type and a keyed hash as soon as it is decoded. "Dừng", 30 idle minutes and `docker compose stop` log out and drop all of it; the step and the counts stay, except after a restart. **A killed container cannot log out:** remove the session on the phone then.

50 000 messages need about 215 MiB in a container with 2 GiB and one CPU, the fake phone included (`tests/load/memory.ts`; without Zalo's real decoder, which cannot be tested here).

## Results

Part A:

| Event | Fields worth reading |
|---|---|
| `scan` | `kind`, `attempt`, `outcome`, `statuses`, `new_qr_supported`, `second_image_present`, `extra_scans`, `logout` |
| `answers` | `kind`, `box`, `app`, `device`, `warning`, `second_scan` (each can be `unsure`) |
| `stopped` | `reason`; `account_restricted`, `account_verify` and `phone_logged_out` end the trial |

Part B, every line with the `step` it belongs to where that matters:

| Event | Fields worth reading |
|---|---|
| `verdict` | The four criteria and the whole: `history`, `ids`, `threads`, `listener`, `overall`, each `pass`, `fail` or `inconclusive`; `comparable` and `matched`; `v2_no_answer`; `device_gone` |
| `key` | `source` (`601`, `603_1`, `603_0`, `none`), `pc`, `age_ms`, `waited_ms`, `unusable_offers` (too old, or for the desktop app) |
| `sync` | one line for the `list`, one for the `messages`: `with_key`, `error`, device `statuses` (1 active, 2 in background, 3 asks its user, 4 agreed, 5 agreed by key, 6 refused, 7 cancelled, 8 busy, 9 low storage, 10 logged out), `prompts`, `requests`, `retried`, `ms` |
| `sync_load` | `longest_stall_ms` of the event loop, `drops` of the listener, `rss_mib` |
| `history`, `history_cell`, `history_error` | Totals; by `direction`, `chat` and `type`: `msg_id_zero`, `cli_msg_id_missing`, `cli_msg_id_repeated`, `sender_null`; errors of the phone by `code` (`-1`: a request failed twice). `id_requests_failed` above 0 means that unresolved ids say nothing about Zalo |
| `match`, `match_cell` | `source` `live` (B2) or `all` (B3, live and `old_messages`, each message once): `by_msg_id`, `by_cli_msg_id`, `by_time_and_hash`, `content_differs`, `not_found`; left out of `comparable`: `out_of_range`, `recalled`, `failed_piece` |
| `old_messages`, `live`, `photos` | What the servers still gave; live messages `missed`; photo links by age |
| `session`, `listener`, `logout`, `fallback`, `checks` | How the login went, close `codes`, logout `result`, why the order changed, what the user pressed |

**Pass** (fixed before the trial): the user finds three conversations matching; at least 99% of at least 100 comparable messages are matched by `msgId` or by a `cliMsgId` that is unique in its conversation; every conversation has its `threadId`; the listener stays up, or comes back without a loss. "V2 does not answer" needs two attempts without an answer and no history at all.

`outcome: "not_testable"` means Zalo asked for the trusted-device flow, which this harness does not have. It never means "no box". `refused_fields` in a line means a value did not fit its field and was left out.

## Develop

Needs Node 22.18 or later, git, openssl; Docker for the container test.

```bash
npm run setup           # dependencies and the pinned zca-js, no install scripts
npm run typecheck
npm test                # stubs only
npm run test:pin        # zca-js's own unit tests at the pin
npm run test:container  # both containers on internal networks; settings in scripts/container-test.sh
```
