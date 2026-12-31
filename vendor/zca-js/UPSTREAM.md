# zca-js in openzca

Source of [zca-js](https://github.com/RFS-ADRENO/zca-js) (MIT, see `LICENSE`), bundled into `dist/cli.js` by
`npm run build`. `import … from "zca-js"` resolves here through `paths` in `tsconfig.json`; the npm package is not a
dependency. The packages this source imports are listed in openzca's own `package.json`.

## Where it comes from

| What | Commit |
|---|---|
| Base: tag `v2.4.0` | `602ff32d8b1f352631aa99f53a9fa206d896c3e1` |
| `fix(sync): bind the current libzproto build (e4c599f8) without crashing`, from PR 409 | `25360c2` |
| `feat(sync): opt-in step logging, and one-time key to skip the 2nd prompt`, from PR 409 | `2d46d9e` |

Only `src/` and `LICENSE` are kept. The commit that added this folder holds them unmodified.

**Not taken, on purpose:** `1a718e1` (QR login) and `7d514b9` (session login), which come after `v2.4.0` and are also
in the branch of PR 409. In a trial the new QR login stopped at Zalo's trusted-device step. `src/apis/loginQR.ts` and
`src/apis/login.ts` are byte for byte the files of `v2.2.0`; `tests/zca-js-login.test.ts` compares the requests.

## Our changes

Each is marked `openzca:` in the source, except the type casts.

| File | Change | Why |
|---|---|---|
| `src/apiVersion.ts` | Removed | It loaded `chat.zalo.me` with the session cookie at every login to find the version |
| `src/zalo.ts`, `src/context.ts` | `apiType` and `apiVersion` are required, no defaults | Same; openzca passes both (`src/lib/zalo-api-version.ts`) |
| `src/apis/listen.ts` | Command 551 is not handled, only counted in `ignored551Count` | New in 2.4.0 and unexplained; 2.2.0 ignored it |
| `src/sync/zproto.ts` | `newnoargs` throws; `globalThis`, `global` and `require` give frozen objects with the random functions only; the module's SHA-256 is in `info` and always logged on stderr | Zalo's module is downloaded at run time and runs in the process that holds the session |
| `src/sync/session.ts` | Decrypting and decompressing give the event loop its turn after each chunk; a failed piece that names no conversation is reported with an empty partition | The sync runs in `listen`, next to live messages; a hole must not go unnoticed |
| `src/sync/debug.ts` | Logs go to stderr | The stdout of `listen --raw` is data |
| `src/apis/{changeAccountAvatar,changeGroupAvatar,sendMessage,uploadAttachment,uploadProductPhoto}.ts` | Types only (`BodyInit`) | openzca's newer TypeScript and `@types/node` |
| `ambient.d.ts` | Added, types only | Names upstream takes from `@types/bun` |

## Compare with upstream

```bash
git clone https://github.com/RFS-ADRENO/zca-js /tmp/zca-js && cd /tmp/zca-js
git fetch origin pull/409/head && git checkout v2.4.0 && git cherry-pick 25360c2 2d46d9e
diff -ru src <openzca>/vendor/zca-js/src      # shows exactly the table above
```

Before moving to a newer version, read the changes to `src/apis/loginQR.ts`, `src/apis/login.ts`, `src/zalo.ts` and
`src/apis/listen.ts` first.
