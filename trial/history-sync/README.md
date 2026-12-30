# Trial: which QR login makes the phone offer message sync

A throwaway harness, not part of openzca. It never goes to `main` and is deleted after the trial. It shows a page with the QR codes of several login kinds, the user scans each one and presses **Từ chối** (decline), and the answers come out as counts and fixed words. This is part A; part B (fetching old messages) is not here yet.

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
- **Stop with `docker compose stop` or `down`, never `kill`:** on the confirm screen the harness waits up to 25 s for the phone, to log out a session confirmed at the last moment.

## Results

| Event | Fields worth reading |
|---|---|
| `scan` | `kind`, `attempt`, `outcome`, `statuses`, `new_qr_supported`, `second_image_present`, `extra_scans`, `logout` |
| `answers` | `kind`, `box`, `app`, `device`, `warning`, `second_scan` (each can be `unsure`) |
| `stopped` | `reason`; `account_restricted`, `account_verify` and `phone_logged_out` end the trial |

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
