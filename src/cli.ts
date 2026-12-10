#!/usr/bin/env node
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";

const require = createRequire(import.meta.url);
const { version: PKG_VERSION } = require("../package.json");
import util from "node:util";
import { Command } from "commander";
import { Reactions, ThreadType, type API, type Credentials, type GroupEvent } from "zca-js";
import { ensureProfile, listProfiles, loadCredentials, resolveProfileName } from "./lib/store.js";
import { normalizeInboundListenRecord, persistMessage, type DbMedia, type DbMention } from "./lib/db.js";
import {
  loginWithCredentialPayload,
  loginWithQrAndPersist,
  loginWithStoredCredentials,
  toCredentials,
} from "./lib/client.js";
import { collectValues, normalizeMediaInput } from "./lib/media.js";
import { extractInboundPollInfo } from "./lib/listen-poll.js";
import { hasPotentialOutboundGroupMention, type GroupMentionMember } from "./lib/group-mentions.js";
import { analyzeTextSendPayload } from "./lib/text-send.js";
import { parseTextStyles } from "./lib/text-styles.js";
import {
  createStickerUrlResolver,
  isStickerMessageType,
  parseStickerContent,
  stickerMediaUrl,
} from "./lib/sticker.js";
import { reactionIconNames, reactionLine } from "./lib/reaction.js";
import {
  listGroupMentionMembers,
  normalizeAccountInfo,
  refreshCacheForProfile,
} from "./lib/zalo-directory.js";
import { commandPathLabel, getDebugOptions, resolveDebugEnabled, writeDebugLine } from "./lib/debug-log.js";
import { setRootDebugScope } from "./lib/debug-log.js";
import {
  installDefaultSignalHandlers,
  removeDefaultSignalHandlers,
  asThreadType,
  isListenerAlreadyStarted,
  parseBooleanFromEnv,
  parseNonNegativeIntOption,
  parsePositiveIntFromEnv,
  registerShutdownCallback,
  retrySendMethod,
  sleep,
  toEpochMs,
  toEpochSeconds,
  toErrorText,
} from "./lib/runtime.js";
import {
  ListenerIpcServerHandle,
  ListenerOwnerLockHandle,
  acquireListenerOwnerLock,
  readActiveListenerOwner,
  startListenerIpcServer,
  withUploadListener,
} from "./lib/listener-ipc.js";
import { getDbWriteOverride, scheduleDbWrite, shouldWriteToDb } from "./lib/db-helpers.js";
import {
  SyncProgressReporter,
  hydrateUnknownLiveGroup,
  persistLiveDmContact,
  resolveSyncWindowCount,
} from "./lib/db-sync.js";
import {
  asObject,
  buildMediaAttachedText,
  buildReplyContextText,
  buildReplyMediaAttachedText,
  cacheRemoteMediaEntries,
  detectInboundMediaKind,
  extractInboundMentions,
  getStringCandidate,
  normalizeQuoteContext,
  normalizeStructuredContent,
  parseMaxInboundMediaBytes,
  parseMaxInboundMediaFiles,
  parseToggleDefaultTrue,
  resolveInboundMediaDir,
  resolvePreferredMediaUrls,
  summarizeStructuredContent,
} from "./lib/listen-inbound.js";

import type { OpContext, UploadRouteKind, WsAccess } from "./lib/ops/context.js";
import {
  accountAdd,
  accountLabel,
  accountList,
  accountRemove,
  accountSwitch,
  authCacheClear,
  authCacheInfo,
  authCacheRefresh,
  authLogout,
  authStatus,
} from "./lib/ops/auth.js";
import {
  dbChatInfo,
  dbChatList,
  dbChatMessages,
  dbContactFind,
  dbContactInfo,
  dbContactList,
  dbContactMessages,
  dbDisable,
  dbEnable,
  dbGroupInfo,
  dbGroupList,
  dbGroupMembers,
  dbGroupMessages,
  dbMeId,
  dbMeInfo,
  dbMessageGet,
  dbReset,
  dbStatus,
  dbSync as runDbSyncOp,
  type MessageQueryInput,
} from "./lib/ops/db.js";
import {
  friendAccept,
  friendAdd,
  friendAlias,
  friendAliases,
  friendBlock,
  friendBlockFeed,
  friendBoards,
  friendCancel,
  friendFind,
  friendList,
  friendListRows,
  friendOnline,
  friendRecommendations,
  friendReject,
  friendRemove,
  friendRemoveAlias,
  friendRequestStatus,
  friendSent,
} from "./lib/ops/friend.js";
import {
  groupAddDeputy,
  groupAddMembers,
  groupAvatar,
  groupBlock,
  groupBlocked,
  groupCreate,
  groupDisableLink,
  groupDisperse,
  groupEnableLink,
  groupInfo,
  groupJoinLink,
  groupLeave,
  groupLinkDetail,
  groupList,
  groupListRows,
  groupMembers,
  groupPending,
  groupPollCreate,
  groupPollDetail,
  groupPollLock,
  groupPollShare,
  groupPollVote,
  groupRemoveDeputy,
  groupRemoveMembers,
  groupRename,
  groupReview,
  groupSettings,
  groupTransfer,
  groupUnblock,
  type GroupPollCreateInput,
  type GroupSettingsInput,
} from "./lib/ops/group.js";
import {
  meAvatar,
  meAvatars,
  meDeleteAvatar,
  meId,
  meInfo,
  meLastOnline,
  meReuseAvatar,
  meStatus,
  meUpdate,
  type MeUpdateInput,
} from "./lib/ops/me.js";
import {
  msgCard,
  msgDelete,
  msgEdit,
  msgForward,
  msgImage,
  msgLink,
  msgListPins,
  msgMemberInfo,
  msgPin,
  msgReact,
  msgRecent,
  msgSend,
  msgSticker,
  msgTyping,
  msgUndo,
  msgUpload,
  msgVideo,
  msgVoice,
  summarizeMemberInfo,
} from "./lib/ops/msg.js";
import { stickerDetail, stickerSearch } from "./lib/ops/sticker.js";
import { resolveServeConfig, type ServeCliOptions } from "./lib/serve/config.js";
import { createServeApp } from "./lib/serve/server.js";

installDefaultSignalHandlers();

const program = new Command();
setRootDebugScope(program);

const DEBUG_COMMAND_START = new WeakMap<Command, number>();

function getActionCommand(args: unknown[]): Command | undefined {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    const item = args[index];
    if (item instanceof Command) {
      return item;
    }
  }
  return undefined;
}

function readCliFlag(names: string[]): boolean {
  const argv = process.argv.slice(2);
  return argv.some((item) => names.includes(item));
}

function readCliOptionValue(names: string[]): string | undefined {
  const argv = process.argv.slice(2);
  for (let index = argv.length - 1; index >= 0; index -= 1) {
    const item = argv[index];
    for (const name of names) {
      if (item === name) {
        return argv[index + 1];
      }
      if (item.startsWith(`${name}=`)) {
        return item.slice(name.length + 1);
      }
    }
  }
  return undefined;
}

function wrapAction<T extends unknown[]>(
  handler: (...args: T) => Promise<void>,
): (...args: T) => Promise<void> {
  return async (...args: T) => {
    const command = getActionCommand(args);
    try {
      await handler(...args);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeDebugLine(
        "command.error",
        {
          command: commandPathLabel(command),
          message,
          stack: error instanceof Error ? error.stack : undefined,
        },
        command,
      );
      console.error(`Error: ${message}`);
      process.exitCode = 1;
    }
  };
}

function output(value: unknown, asJson = false): void {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      console.log("(empty)");
      return;
    }

    const head = value[0];
    if (head && typeof head === "object" && !Array.isArray(head)) {
      console.table(value as Record<string, unknown>[]);
      return;
    }
  }

  if (value && typeof value === "object") {
    console.log(util.inspect(value, { colors: false, depth: 6 }));
    return;
  }

  console.log(String(value));
}

function shouldOutputJson(opts?: { json?: boolean }): boolean {
  return Boolean(opts?.json) || readCliFlag(["--json", "-j"]);
}

function normalizeCommandAliases(argv: string[]): string[] {
  const normalized = [...argv];
  const dbIndex = normalized.indexOf("db");
  if (dbIndex === -1 || normalized[dbIndex + 1] !== "chat") {
    return normalized;
  }

  const subcommandOrId = normalized[dbIndex + 2];
  if (!subcommandOrId || subcommandOrId.startsWith("-")) {
    return normalized;
  }

  if (["list", "info", "messages", "help"].includes(subcommandOrId)) {
    return normalized;
  }

  normalized.splice(dbIndex + 2, 0, "messages");
  return normalized;
}

async function currentProfile(_command?: Command): Promise<string> {
  const opts = program.opts() as { profile?: string };
  return resolveProfileName(opts.profile);
}

async function profileForLogin(): Promise<string> {
  const opts = program.opts() as { profile?: string };
  const explicit = opts.profile?.trim();
  const fromEnv = process.env.OPENZCA_PROFILE?.trim() || process.env.ZCA_PROFILE?.trim();

  if (explicit) {
    await ensureProfile(explicit);
    return explicit;
  }

  if (fromEnv) {
    await ensureProfile(fromEnv);
    return fromEnv;
  }

  const db = await listProfiles();
  const fallback = db.defaultProfile || "default";
  await ensureProfile(fallback);
  return fallback;
}

async function requireApi(
  command?: Command,
  options?: { selfListen?: boolean },
): Promise<{ profile: string; api: API }> {
  const profile = await currentProfile(command);
  const api = await loginWithStoredCredentials(profile, options);
  return { profile, api };
}

function createCliWsAccess(profile: string, command?: Command): WsAccess {
  return {
    historyListener: async (api) => api.listener,
    withUploads: (api, task) => withUploadListener(api, command, () => task(api)),
    ensureUploadRoute: async (kind: UploadRouteKind) => {
      if (!parseBooleanFromEnv("OPENZCA_UPLOAD_ENFORCE_SINGLE_OWNER", true)) return;
      const owner = await readActiveListenerOwner(profile);
      if (owner && owner.pid !== process.pid) {
        throw new Error(
          `Active listener owner detected for profile "${profile}" (pid ${owner.pid}), ` +
            `but ${kind === "video" ? "video upload" : "upload"} IPC is unavailable. Restart \`openzca listen\` with latest version ` +
            "or set OPENZCA_UPLOAD_ENFORCE_SINGLE_OWNER=0 to allow fallback listener startup.",
        );
      }
    },
  };
}

/** Operation context of one CLI command: the active profile, a lazy login, stderr warnings. */
async function cliContext(
  command?: Command,
  options: { selfListen?: boolean; progress?: (message: string) => void } = {},
): Promise<OpContext> {
  const profile = await currentProfile(command);
  let apiPromise: Promise<API> | undefined;
  return {
    profile,
    scope: command,
    getApi: () => (apiPromise ??= loginWithStoredCredentials(profile, { selfListen: options.selfListen })),
    warn: (message) => console.error(message),
    ws: createCliWsAccess(profile, command),
    progress: options.progress,
    checkLocalPath: async (input) => input,
  };
}

async function confirmDestructiveAction(message: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Refusing destructive operation without --yes in non-interactive mode.");
  }
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = (await rl.question(`${message} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

function createSyncProgressReporter(): SyncProgressReporter {
  if (!process.stderr.isTTY) {
    return () => {};
  }
  return (message: string) => {
    process.stderr.write(`[db sync] ${message}\n`);
  };
}

async function parseCredentialFile(filePath: string): Promise<Credentials> {
  const raw = await fs.readFile(filePath, "utf8");
  const parsed = JSON.parse(raw) as Partial<Credentials>;

  if (!parsed.imei || !parsed.cookie || !parsed.userAgent) {
    throw new Error("Credential file must include imei, cookie, and userAgent.");
  }

  return {
    imei: parsed.imei,
    cookie: parsed.cookie,
    userAgent: parsed.userAgent,
    language: parsed.language,
  };
}

async function waitForFileContent(filePath: string, timeoutMs: number): Promise<Buffer> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const data = await fs.readFile(filePath);
      if (data.length > 0) {
        return data;
      }
    } catch {
      // Wait until file is created.
    }

    await sleep(150);
  }

  throw new Error(`Timed out waiting for QR image file: ${filePath}`);
}

async function emitQrBase64FromDetachedLogin(profile: string, qrPath?: string): Promise<void> {
  const scriptPath = process.argv[1];
  if (!scriptPath) {
    throw new Error("Cannot resolve CLI entrypoint for QR base64 mode.");
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openzca-qr-"));
  const targetPath = path.resolve(qrPath ?? path.join(tempDir, "qr.png"));

  const child = spawn(
    process.execPath,
    [scriptPath, "--profile", profile, "auth", "login", "--qr-path", targetPath],
    {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        OPENZCA_QR_RENDER: "ascii",
        OPENZCA_QR_AUTO_OPEN: "0",
      },
    },
  );
  child.unref();

  const png = await waitForFileContent(targetPath, 20_000);
  console.log(`data:image/png;base64,${png.toString("base64")}`);
}

program
  .name("openzca")
  .description("Open-source zca-cli compatible wrapper powered by zca-js")
  .version(PKG_VERSION)
  .option("-p, --profile <name>", "Profile name")
  .option("--debug", "Enable debug logging")
  .option("--debug-file <path>", "Debug log file path")
  .showHelpAfterError();

program.hook("preAction", (_parent, actionCommand) => {
  if (!resolveDebugEnabled(actionCommand)) {
    return;
  }
  DEBUG_COMMAND_START.set(actionCommand, Date.now());
  writeDebugLine(
    "command.start",
    {
      command: commandPathLabel(actionCommand),
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      profileFlag: getDebugOptions(actionCommand).profile ?? null,
      envProfile: process.env.OPENZCA_PROFILE ?? process.env.ZCA_PROFILE ?? null,
    },
    actionCommand,
  );
});

program.hook("postAction", (_parent, actionCommand) => {
  if (!resolveDebugEnabled(actionCommand)) {
    return;
  }
  const startedAt = DEBUG_COMMAND_START.get(actionCommand);
  writeDebugLine(
    "command.done",
    {
      command: commandPathLabel(actionCommand),
      durationMs: typeof startedAt === "number" ? Date.now() - startedAt : undefined,
    },
    actionCommand,
  );
});

const account = program.command("account").description("Multi-account profile management");

account
  .command("list")
  .alias("ls")
  .alias("l")
  .description("List all account profiles")
  .action(
    wrapAction(async () => {
      output(await accountList(), false);
    }),
  );

account
  .command("current")
  .alias("whoami")
  .description("Show current active profile")
  .action(
    wrapAction(async (command: Command) => {
      const profile = await currentProfile(command);
      console.log(profile);
    }),
  );

account
  .command("switch <name>")
  .alias("use")
  .description("Set default profile")
  .action(
    wrapAction(async (name: string) => {
      await accountSwitch({ name });
      console.log(`Default profile set to: ${name}`);
    }),
  );

account
  .command("add [name]")
  .alias("new")
  .description("Create a new profile")
  .action(
    wrapAction(async (name = "default") => {
      await accountAdd({ name });
      console.log(`Profile created: ${name}`);
      console.log(`Next step: openzca --profile ${name} auth login`);
    }),
  );

account
  .command("label <name> <label>")
  .description("Set label for profile")
  .action(
    wrapAction(async (name: string, label: string) => {
      await accountLabel({ name, label });
      console.log(`Updated label for ${name}`);
    }),
  );

account
  .command("remove <name>")
  .alias("rm")
  .description("Remove profile")
  .action(
    wrapAction(async (name: string) => {
      await accountRemove({ name });
      console.log(`Removed profile: ${name}`);
    }),
  );

const auth = program.command("auth").description("Authentication and local cache");

auth
  .command("login")
  .description("Login with QR code")
  .option("-q, --qr-path <path>", "Save QR image path")
  .option(
    "--open-qr",
    "Open QR image in default viewer (or set OPENZCA_QR_OPEN=1)",
  )
  .option(
    "--qr-base64",
    "Output QR code as data URL and return immediately (integration mode)",
  )
  .action(
    wrapAction(
      async (
        opts: { qrPath?: string; qrBase64?: boolean; openQr?: boolean },
        command: Command,
      ) => {
      const profile = await profileForLogin();

      if (opts.qrBase64) {
        await emitQrBase64FromDetachedLogin(profile, opts.qrPath);
        return;
      }

      const { api } = await loginWithQrAndPersist(profile, opts.qrPath, {
        openQr: opts.openQr,
      });
      const me = normalizeAccountInfo(await api.fetchAccountInfo());

      console.log(`Logged in profile ${profile} as ${me.displayName} (${me.userId})`);

      try {
        const cache = await refreshCacheForProfile(profile, api);
        console.log(
          `Cache refreshed: ${cache.friends} friends, ${cache.groups} groups`,
        );
      } catch (error) {
        console.error(
          `Warning: login succeeded but cache refresh failed (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      },
    ),
  );

auth
  .command("login-cred [file]")
  .alias("login-creds")
  .description("Login using credential JSON file")
  .action(
    wrapAction(async (file: string | undefined, command: Command) => {
      const profile = await currentProfile(command);
      const credentials = file
        ? await parseCredentialFile(path.resolve(normalizeMediaInput(file)))
        : toCredentials(
            (await loadCredentials(profile)) ??
              (() => {
                throw new Error(
                  `No saved credentials for profile \"${profile}\". Run: openzca auth login`,
                );
              })(),
          );
      const api = await loginWithCredentialPayload(profile, credentials);
      const me = normalizeAccountInfo(await api.fetchAccountInfo());
      console.log(`Logged in profile ${profile} as ${me.displayName} (${me.userId})`);
    }),
  );

auth
  .command("logout")
  .description("Remove saved credentials from active profile")
  .action(
    wrapAction(async (_opts: unknown, command: Command) => {
      const ctx = await cliContext(command);
      await authLogout(ctx);
      console.log(`Logged out profile ${ctx.profile}`);
    }),
  );

auth
  .command("status")
  .description("Show login status")
  .action(
    wrapAction(async (_opts: unknown, command: Command) => {
      output(await authStatus(await cliContext(command)), false);
    }),
  );

auth
  .command("cache-refresh")
  .description("Refresh friends/groups cache")
  .action(
    wrapAction(async (_opts: unknown, command: Command) => {
      const counts = await authCacheRefresh(await cliContext(command));
      console.log(
        `Cache refreshed for ${counts.profile}: ${counts.friends} friends, ${counts.groups} groups`,
      );
    }),
  );

auth
  .command("cache-info")
  .description("Show cache metadata")
  .action(
    wrapAction(async (_opts: unknown, command: Command) => {
      output(await authCacheInfo(await cliContext(command)), false);
    }),
  );

auth
  .command("cache-clear")
  .description("Clear local cache")
  .action(
    wrapAction(async (_opts: unknown, command: Command) => {
      const ctx = await cliContext(command);
      await authCacheClear(ctx);
      console.log(`Cache cleared for profile ${ctx.profile}`);
    }),
  );

const dbCmd = program.command("db").description("Profile-scoped SQLite message database");

dbCmd
  .command("enable")
  .option("--path <path>", "Custom SQLite file path")
  .description("Enable local SQLite persistence for the active profile")
  .action(
    wrapAction(async (opts: { path?: string }, command: Command) => {
      output(await dbEnable(await cliContext(command), { path: opts.path }), false);
    }),
  );

dbCmd
  .command("disable")
  .description("Disable automatic SQLite persistence for the active profile")
  .action(
    wrapAction(async (_opts: unknown, command: Command) => {
      output(await dbDisable(await cliContext(command)), false);
    }),
  );

dbCmd
  .command("reset")
  .option("-y, --yes", "Delete the SQLite DB file for the active profile")
  .option("--drop-config", "Also remove the DB config file")
  .option("-j, --json", "JSON output")
  .description("Delete the local SQLite DB for the active profile")
  .action(
    wrapAction(async (
      opts: { yes?: boolean; dropConfig?: boolean; json?: boolean },
      command: Command,
    ) => {
      if (!opts.yes) {
        const confirmed = await confirmDestructiveAction(
          "Reset the local SQLite DB for the active profile?",
        );
        if (!confirmed) {
          console.log("Cancelled.");
          return;
        }
      }
      output(await dbReset(await cliContext(command), { dropConfig: opts.dropConfig }), Boolean(opts.json));
    }),
  );

dbCmd
  .command("status")
  .option("-j, --json", "JSON output")
  .description("Show DB status for the active profile")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      output(await dbStatus(await cliContext(command)), Boolean(opts.json));
    }),
  );

const dbMe = dbCmd.command("me").description("Query stored self profile data");

dbMe
  .command("info")
  .option("-j, --json", "JSON output")
  .description("Show stored self profile info")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      output(await dbMeInfo(await cliContext(command)), Boolean(opts.json));
    }),
  );

dbMe
  .command("id")
  .description("Show stored self user ID")
  .action(
    wrapAction(async (_opts: unknown, command: Command) => {
      console.log((await dbMeId(await cliContext(command))).userId);
    }),
  );

const dbGroup = dbCmd.command("group").description("Query stored group data");

dbGroup
  .command("list")
  .option("-j, --json", "JSON output")
  .description("List groups stored in the local DB")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      output(await dbGroupList(await cliContext(command)), Boolean(opts.json));
    }),
  );

dbGroup
  .command("info <groupId>")
  .option("-j, --json", "JSON output")
  .description("Show stored info for a group")
  .action(
    wrapAction(async (groupId: string, opts: { json?: boolean }, command: Command) => {
      output(await dbGroupInfo(await cliContext(command), { groupId }), Boolean(opts.json));
    }),
  );

dbGroup
  .command("members <groupId>")
  .option("-j, --json", "JSON output")
  .description("List stored members for a group")
  .action(
    wrapAction(async (groupId: string, opts: { json?: boolean }, command: Command) => {
      output(await dbGroupMembers(await cliContext(command), { groupId }), Boolean(opts.json));
    }),
  );

dbGroup
  .command("messages <groupId>")
  .option("--since <duration>", "Rolling window ending now: duration like 30s, 7m, 24h, 7d, or 2w")
  .option("--from <time>", "Lower time bound: ISO timestamp, date, or unix seconds/ms")
  .option("--until <time>", "Upper time bound: ISO timestamp, date, or unix seconds/ms")
  .option("--to <time>", "Alias for --until")
  .option("--limit <count>", "Maximum number of rows")
  .option("--all", "Return all matching rows")
  .option("--oldest-first", "Sort oldest-first instead of newest-first")
  .option("-j, --json", "JSON output")
  .description("List stored messages for a group")
  .action(
    wrapAction(async (
      groupId: string,
      opts: MessageQueryInput & { json?: boolean },
      command: Command,
    ) => {
      output(await dbGroupMessages(await cliContext(command), { ...opts, groupId }), Boolean(opts.json));
    }),
  );

function registerDbContactQueryCommand(params: {
  command: Command;
  label: string;
  relationship?: "friend";
}): void {
  params.command
    .command("list")
    .option("-j, --json", "JSON output")
    .description(`List ${params.label} stored in the local DB`)
    .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
        output(await dbContactList(await cliContext(command), params), Boolean(opts.json));
      }),
  );

  params.command
    .command("find <query>")
    .option("-j, --json", "JSON output")
    .description(`Find stored ${params.label} by ID or name`)
    .action(
    wrapAction(async (query: string, opts: { json?: boolean }, command: Command) => {
        output(await dbContactFind(await cliContext(command), params, { query }), Boolean(opts.json));
      }),
  );

  params.command
    .command("info <userId>")
    .option("-j, --json", "JSON output")
    .description(`Show stored info for a ${params.label.slice(0, -1)}`)
    .action(
    wrapAction(async (userId: string, opts: { json?: boolean }, command: Command) => {
        output(await dbContactInfo(await cliContext(command), params, { userId }), Boolean(opts.json));
      }),
  );

  params.command
    .command("messages <userId>")
  .option("--since <duration>", "Rolling window ending now: duration like 30s, 7m, 24h, 7d, or 2w")
  .option("--from <time>", "Lower time bound: ISO timestamp, date, or unix seconds/ms")
  .option("--until <time>", "Upper time bound: ISO timestamp, date, or unix seconds/ms")
  .option("--to <time>", "Alias for --until")
  .option("--limit <count>", "Maximum number of rows")
  .option("--all", "Return all matching rows")
  .option("--oldest-first", "Sort oldest-first instead of newest-first")
  .option("-j, --json", "JSON output")
  .description(`List stored direct-message rows for a ${params.label.slice(0, -1)}`)
  .action(
    wrapAction(async (
      userId: string,
      opts: MessageQueryInput & { json?: boolean },
      command: Command,
    ) => {
      output(
        await dbContactMessages(await cliContext(command), params, { ...opts, userId }),
        Boolean(opts.json),
      );
    }),
  );
}

const dbContact = dbCmd.command("contact").description("Query stored contact data");
registerDbContactQueryCommand({
  command: dbContact,
  label: "contacts",
});

const dbFriend = dbCmd.command("friend").description("Query stored confirmed friend contacts");
registerDbContactQueryCommand({
  command: dbFriend,
  label: "friends",
  relationship: "friend",
});

const dbChat = dbCmd
  .command("chat")
  .description("Query stored conversation data");

dbChat
  .command("list")
  .option("-j, --json", "JSON output")
  .description("List chats stored in the local DB")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      output(await dbChatList(await cliContext(command)), shouldOutputJson(opts));
    }),
  );

dbChat
  .command("info <chatId>")
  .option("-g, --group", "Read as a group chat")
  .option("-j, --json", "JSON output")
  .description("Show stored info for a chat")
  .action(
    wrapAction(async (
      chatId: string,
      opts: { group?: boolean; json?: boolean },
      command: Command,
    ) => {
      output(await dbChatInfo(await cliContext(command), { chatId, group: opts.group }), shouldOutputJson(opts));
    }),
  );

dbChat
  .command("messages <chatId>")
  .option("-g, --group", "Read as a group chat")
  .option("--since <duration>", "Rolling window ending now: duration like 30s, 7m, 24h, 7d, or 2w")
  .option("--from <time>", "Lower time bound: ISO timestamp, date, or unix seconds/ms")
  .option("--until <time>", "Upper time bound: ISO timestamp, date, or unix seconds/ms")
  .option("--to <time>", "Alias for --until")
  .option("--limit <count>", "Maximum number of rows")
  .option("--all", "Return all matching rows")
  .option("--oldest-first", "Sort oldest-first instead of newest-first")
  .option("-j, --json", "JSON output")
  .description("List stored messages for a chat")
  .action(
    wrapAction(async (
      chatId: string,
      opts: MessageQueryInput & { group?: boolean; json?: boolean },
      command: Command,
    ) => {
      output(await dbChatMessages(await cliContext(command), { ...opts, chatId }), shouldOutputJson(opts));
    }),
  );

const dbMessage = dbCmd.command("message").description("Query stored messages");

dbMessage
  .command("get <id>")
  .option("-j, --json", "JSON output")
  .description("Read one stored message by msgId, cliMsgId, or internal uid")
  .action(
    wrapAction(async (id: string, opts: { json?: boolean }, command: Command) => {
      output(await dbMessageGet(await cliContext(command), { id }), Boolean(opts.json));
    }),
  );

const dbSync = dbCmd.command("sync").description("Sync discoverable data into the local DB");
dbSync.enablePositionalOptions();

dbSync
  .option("-n, --count <count>", "Recent DM/chat messages to fetch per window", "200")
  .option("-j, --json", "JSON output")
  .action(
    wrapAction(async (opts: { count: string; json?: boolean }, command: Command) => {
      const count = String(resolveSyncWindowCount(opts.count));
      const ctx = await cliContext(command, { progress: createSyncProgressReporter() });
      output(await runDbSyncOp(ctx, { mode: "all", count }), Boolean(opts.json));
    }),
  );

dbSync
  .command("all")
  .option("-n, --count <count>", "Recent DM/chat messages to fetch per window", "200")
  .option("-j, --json", "JSON output")
  .description("Sync full group history, friend directory, and recent DM/chat windows")
  .action(
    wrapAction(async (_opts: { count: string; json?: boolean }, command: Command) => {
      const ctx = await cliContext(command, { progress: createSyncProgressReporter() });
      output(
        await runDbSyncOp(ctx, { mode: "all", count: readCliOptionValue(["--count", "-n"]) }),
        readCliFlag(["--json", "-j"]),
      );
    }),
  );

dbSync
  .command("groups")
  .option("-j, --json", "JSON output")
  .description("Sync group directory, members, and full group history")
  .action(
    wrapAction(async (_opts: { json?: boolean }, command: Command) => {
      const ctx = await cliContext(command, { progress: createSyncProgressReporter() });
      output(
        await runDbSyncOp(ctx, { mode: "groups" }),
        readCliFlag(["--json", "-j"]),
      );
    }),
  );

dbSync
  .command("friends")
  .option("-j, --json", "JSON output")
  .description("Sync friend directory only")
  .action(
    wrapAction(async (_opts: { json?: boolean }, command: Command) => {
      const ctx = await cliContext(command, { progress: createSyncProgressReporter() });
      output(
        await runDbSyncOp(ctx, { mode: "friends" }),
        readCliFlag(["--json", "-j"]),
      );
    }),
  );

dbSync
  .command("chats")
  .option("-n, --count <count>", "Recent messages to fetch per scan/window", "200")
  .option("-j, --json", "JSON output")
  .description("Sync discoverable chat windows (DM/chat sync is best-effort)")
  .action(
    wrapAction(async (_opts: { count: string; json?: boolean }, command: Command) => {
      const ctx = await cliContext(command, { progress: createSyncProgressReporter() });
      output(
        await runDbSyncOp(ctx, { mode: "chats", count: readCliOptionValue(["--count", "-n"]) }),
        readCliFlag(["--json", "-j"]),
      );
    }),
  );

dbSync
  .command("group <groupId>")
  .option("-j, --json", "JSON output")
  .description("Sync one group with full group history")
  .action(
    wrapAction(async (groupId: string, _opts: { json?: boolean }, command: Command) => {
      const ctx = await cliContext(command, { progress: createSyncProgressReporter() });
      output(
        await runDbSyncOp(ctx, { mode: "group", groupId }),
        readCliFlag(["--json", "-j"]),
      );
    }),
  );

dbSync
  .command("chat <chatId>")
  .option("-n, --count <count>", "Recent messages to fetch for this chat", "200")
  .option("-j, --json", "JSON output")
  .description("Sync one chat (best-effort for direct-message history)")
  .action(
    wrapAction(async (chatId: string, _opts: { count: string; json?: boolean }, command: Command) => {
      const ctx = await cliContext(command, { progress: createSyncProgressReporter() });
      output(
        await runDbSyncOp(ctx, { mode: "chat", chatId, count: readCliOptionValue(["--count", "-n"]) }),
        readCliFlag(["--json", "-j"]),
      );
    }),
  );

const msg = program.command("msg").description("Messaging commands");

msg
  .command("send <threadId> <message>")
  .option("-g, --group", "Send to group")
  .option("--raw", "Send raw text without parsing formatting markers")
  .option("--reply-id <id>", "Reply using a stored DB message id/msgId/cliMsgId")
  .option("--reply-message <json>", "Reply using a raw message.data JSON object")
  .description("Send text message with formatting (**bold** *italic* __bold__ ~~strike~~ {underline}text{/underline} {red}color{/red} {big}size{/big} lists indents). Group sends also resolve unique @Name/@userId mentions.")
  .action(
    wrapAction(async (
      threadId: string,
      message: string,
      opts: { group?: boolean; raw?: boolean; replyId?: string; replyMessage?: string },
      command: Command,
    ) => {
      output(await msgSend(await cliContext(command), { ...opts, threadId, message }), false);
    }),
  );

msg
  .command("analyze-text <threadId> <message>")
  .option("-g, --group", "Analyze as group text")
  .option("--raw", "Analyze raw text without parsing formatting markers")
  .option("-j, --json", "JSON output")
  .description("Build and analyze the exact text payload that msg send would hand to zca-js. Useful for pre-send chunking/debugging.")
  .action(
    wrapAction(async (
      threadId: string,
      message: string,
      opts: { group?: boolean; raw?: boolean; json?: boolean },
      command: Command,
    ) => {
      const threadType = asThreadType(opts.group);
      const mentionProbeText = opts.raw ? message : parseTextStyles(message).text;
      let listGroupMembers: ((threadId: string) => Promise<GroupMentionMember[]>) | undefined;

      if (threadType === ThreadType.Group && hasPotentialOutboundGroupMention(mentionProbeText)) {
        const { api } = await requireApi(command);
        listGroupMembers = (groupId) => listGroupMentionMembers(api, groupId);
      }

      const analysis = await analyzeTextSendPayload({
        message,
        raw: opts.raw,
        threadType,
        threadId,
        listGroupMembers,
      });
      output(analysis, shouldOutputJson(opts));
    }),
  );

msg
  .command("image <threadId> [file]")
  .option("-u, --url <url>", "Image URL (repeatable)", collectValues, [] as string[])
  .option("-m, --message <message>", "Caption")
  .option("-g, --group", "Send to group")
  .description("Send image(s) from file or URL")
  .action(
    wrapAction(
      async (
        threadId: string,
        file: string | undefined,
        opts: { url?: string[]; message?: string; group?: boolean },
        command: Command,
      ) => {
        output(await msgImage(await cliContext(command), { ...opts, threadId, file }), false);
      },
    ),
  );

msg
  .command("video <threadId> [file]")
  .option("-u, --url <url>", "Video URL (repeatable)", collectValues, [] as string[])
  .option("-m, --message <message>", "Caption")
  .option("--thumbnail <pathOrUrl>", "Thumbnail image path or URL (optional)")
  .option("-g, --group", "Send to group")
  .description("Send video(s) from file or URL")
  .action(
    wrapAction(
      async (
        threadId: string,
        file: string | undefined,
        opts: { url?: string[]; message?: string; group?: boolean; thumbnail?: string },
        command: Command,
      ) => {
        output(await msgVideo(await cliContext(command), { ...opts, threadId, file }), false);
      },
    ),
  );

msg
  .command("voice <threadId> [file]")
  .option("-u, --url <url>", "Voice URL (repeatable)", collectValues, [] as string[])
  .option("-g, --group", "Send to group")
  .description("Send voice message from file or URL")
  .action(
    wrapAction(
      async (
        threadId: string,
        file: string | undefined,
        opts: { url?: string[]; group?: boolean },
        command: Command,
      ) => {
        output(await msgVoice(await cliContext(command), { ...opts, threadId, file }), false);
      },
    ),
  );

msg
  .command("sticker <threadId> <stickerId>")
  .option("-g, --group", "Send to group")
  .description("Send a sticker by sticker ID")
  .action(
    wrapAction(
      async (threadId: string, stickerId: string, opts: { group?: boolean }, command: Command) => {
        output(await msgSticker(await cliContext(command), { ...opts, threadId, stickerId }), false);
      },
    ),
  );

msg
  .command("link <threadId> <url>")
  .option("-g, --group", "Send to group")
  .description("Send link")
  .action(
    wrapAction(async (threadId: string, url: string, opts: { group?: boolean }, command: Command) => {
      output(await msgLink(await cliContext(command), { ...opts, threadId, url }), false);
    }),
  );

msg
  .command("card <threadId> <contactId>")
  .option("-g, --group", "Send to group")
  .description("Send contact card")
  .action(
    wrapAction(
      async (threadId: string, contactId: string, opts: { group?: boolean }, command: Command) => {
        output(await msgCard(await cliContext(command), { ...opts, threadId, contactId }), false);
      },
    ),
  );

msg
  .command("react <msgId> <cliMsgId> <threadId> <reaction>")
  .option("-g, --group", "React in group")
  .description("React to a message")
  .action(
    wrapAction(
      async (
        msgId: string,
        cliMsgId: string,
        threadId: string,
        reaction: string,
        opts: { group?: boolean },
        command: Command,
      ) => {
        output(
          await msgReact(await cliContext(command), { ...opts, msgId, cliMsgId, threadId, reaction }),
          false,
        );
      },
    ),
  );

msg
  .command("typing <threadId>")
  .option("-g, --group", "Typing in group")
  .description("Send typing event")
  .action(
    wrapAction(async (threadId: string, opts: { group?: boolean }, command: Command) => {
      output(await msgTyping(await cliContext(command), { ...opts, threadId }), false);
    }),
  );

msg
  .command("forward <message> <targets...>")
  .option("-g, --group", "Forward to groups")
  .description("Forward text to multiple targets")
  .action(
    wrapAction(
      async (message: string, targets: string[], opts: { group?: boolean }, command: Command) => {
        output(await msgForward(await cliContext(command), { ...opts, message, targets }), false);
      },
    ),
  );

msg
  .command("delete <msgId> <cliMsgId> <uidFrom> <threadId>")
  .option("-g, --group", "Delete in group")
  .option("--only-me", "Delete only for yourself")
  .description("Delete message")
  .action(
    wrapAction(
      async (
        msgId: string,
        cliMsgId: string,
        uidFrom: string,
        threadId: string,
        opts: { group?: boolean; onlyMe?: boolean },
        command: Command,
      ) => {
        output(
          await msgDelete(await cliContext(command), { ...opts, msgId, cliMsgId, uidFrom, threadId }),
          false,
        );
      },
    ),
  );

msg
  .command("undo <msgId> <cliMsgId> <threadId>")
  .option("-g, --group", "Undo in group")
  .description("Recall your sent message")
  .action(
    wrapAction(
      async (msgId: string, cliMsgId: string, threadId: string, opts: { group?: boolean }, command: Command) => {
        output(await msgUndo(await cliContext(command), { ...opts, msgId, cliMsgId, threadId }), false);
      },
    ),
  );

msg
  .command("edit <msgId> <cliMsgId> <threadId> <message>")
  .option("-g, --group", "Edit in group")
  .description("Edit message (compatibility shim: recall old message then resend new text)")
  .action(
    wrapAction(
      async (
        msgId: string,
        cliMsgId: string,
        threadId: string,
        message: string,
        opts: { group?: boolean },
        command: Command,
      ) => {
        output(
          await msgEdit(await cliContext(command), { ...opts, msgId, cliMsgId, threadId, message }),
          false,
        );
      },
    ),
  );

msg
  .command("upload <arg1> [arg2]")
  .option("-u, --url <url>", "File URL (repeatable)", collectValues, [] as string[])
  .option("-g, --group", "Upload in group")
  .description("Upload and send file(s)")
  .action(
    wrapAction(
      async (
        arg1: string,
        arg2: string | undefined,
        opts: { url?: string[]; group?: boolean },
        command: Command,
      ) => {
        const [threadId, file] = arg2 ? [arg2, arg1] : [arg1, undefined];
        output(await msgUpload(await cliContext(command), { ...opts, threadId, file }), false);
      },
    ),
  );

msg
  .command("recent <threadId>")
  .option("-g, --group", "List recent messages for group thread")
  .option("-n, --count <count>", "Number of messages", "20")
  .option("--source <source>", "Message source: live, db, or auto", "live")
  .option("-j, --json", "JSON output")
  .description("List recent messages (group uses direct history API when available)")
  .action(
    wrapAction(
      async (
        threadId: string,
        opts: { group?: boolean; count: string; json?: boolean; source?: string },
        command: Command,
      ) => {
        const result = await msgRecent(await cliContext(command), {
          threadId,
          group: opts.group,
          count: opts.count,
          source: opts.source,
        });
        if (opts.json) {
          output(result, true);
          return;
        }
        output(result.messages, false);
      },
    ),
  );

msg
  .command("pin <threadId>")
  .option("-g, --group", "Pin group conversation")
  .description("Pin conversation")
  .action(
    wrapAction(async (threadId: string, opts: { group?: boolean }, command: Command) => {
      output(await msgPin(await cliContext(command), { ...opts, threadId, pinned: true }), false);
    }),
  );

msg
  .command("unpin <threadId>")
  .option("-g, --group", "Unpin group conversation")
  .description("Unpin conversation")
  .action(
    wrapAction(async (threadId: string, opts: { group?: boolean }, command: Command) => {
      output(await msgPin(await cliContext(command), { ...opts, threadId, pinned: false }), false);
    }),
  );

msg
  .command("list-pins")
  .option("-j, --json", "JSON output")
  .description("List pinned conversations")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const response = await msgListPins(await cliContext(command));
      if (opts.json) {
        output(response, true);
        return;
      }
      output(
        response.conversations.map((threadId) => ({
          threadId,
          pinned: true,
        })),
        false,
      );
    }),
  );

msg
  .command("member-info <userId>")
  .option("-j, --json", "JSON output")
  .description("Get member/user profile info")
  .action(
    wrapAction(async (userId: string, opts: { json?: boolean }, command: Command) => {
      const response = await msgMemberInfo(await cliContext(command), { userId });
      if (opts.json) {
        output(response, true);
        return;
      }
      output(summarizeMemberInfo(userId, response), false);
    }),
  );

const group = program.command("group").description("Group management");

group
  .command("list")
  .option("-j, --json", "JSON output")
  .description("List groups")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const groups = await groupList(await cliContext(command));
      if (opts.json) {
        output(groups, true);
        return;
      }
      output(groupListRows(groups));
    }),
  );

group
  .command("info <groupId>")
  .description("Get group info")
  .action(
    wrapAction(async (groupId: string, _opts: unknown, command: Command) => {
      output(await groupInfo(await cliContext(command), { groupId }), false);
    }),
  );

group
  .command("members <groupId>")
  .option("-j, --json", "JSON output")
  .description("List group members")
  .action(
    wrapAction(async (groupId: string, opts: { json?: boolean }, command: Command) => {
      output(await groupMembers(await cliContext(command), { groupId }), Boolean(opts.json));
    }),
  );

group
  .command("create <name> <members...>")
  .description("Create new group")
  .action(
    wrapAction(async (name: string, members: string[], _opts: unknown, command: Command) => {
      output(await groupCreate(await cliContext(command), { name, members }), false);
    }),
  );

const groupPoll = group.command("poll").description("Group poll management");

groupPoll
  .command("create <groupId>")
  .requiredOption("-q, --question <text>", "Poll question")
  .requiredOption("-o, --option <text>", "Poll option (repeatable)", collectValues, [] as string[])
  .option("-j, --json", "JSON output")
  .option("--multi", "Allow multiple choices")
  .option("--allow-add-option", "Allow members to add new options")
  .option("--hide-vote-preview", "Hide results until the member votes")
  .option("--anonymous", "Hide voters")
  .option("--expire-ms <ms>", "Poll expiration time in milliseconds")
  .description("Create a poll in a group")
  .action(
    wrapAction(
      async (groupId: string, opts: Omit<GroupPollCreateInput, "groupId"> & { json?: boolean }, command: Command) => {
        output(await groupPollCreate(await cliContext(command), { ...opts, groupId }), shouldOutputJson(opts));
      },
    ),
  );

groupPoll
  .command("detail <pollId>")
  .option("-j, --json", "JSON output")
  .description("Get poll detail")
  .action(
    wrapAction(async (pollId: string, opts: { json?: boolean }, command: Command) => {
      output(await groupPollDetail(await cliContext(command), { pollId }), shouldOutputJson(opts));
    }),
  );

groupPoll
  .command("vote <pollId>")
  .requiredOption("-o, --option <id>", "Poll option id (repeatable)", collectValues, [] as string[])
  .option("-j, --json", "JSON output")
  .description("Vote on a group poll")
  .action(
    wrapAction(
      async (pollId: string, opts: { option?: string[]; json?: boolean }, command: Command) => {
        output(await groupPollVote(await cliContext(command), { pollId, option: opts.option }), shouldOutputJson(opts));
      },
    ),
  );

groupPoll
  .command("lock <pollId>")
  .option("-j, --json", "JSON output")
  .description("Close a poll")
  .action(
    wrapAction(async (pollId: string, opts: { json?: boolean }, command: Command) => {
      output(await groupPollLock(await cliContext(command), { pollId }), shouldOutputJson(opts));
    }),
  );

groupPoll
  .command("share <pollId>")
  .option("-j, --json", "JSON output")
  .description("Share a poll")
  .action(
    wrapAction(async (pollId: string, opts: { json?: boolean }, command: Command) => {
      output(await groupPollShare(await cliContext(command), { pollId }), shouldOutputJson(opts));
    }),
  );

group
  .command("rename <groupId> <name>")
  .description("Rename group")
  .action(
    wrapAction(async (groupId: string, name: string, _opts: unknown, command: Command) => {
      output(await groupRename(await cliContext(command), { groupId, name }), false);
    }),
  );

group
  .command("avatar <groupId> <file>")
  .description("Change group avatar")
  .action(
    wrapAction(async (groupId: string, file: string, _opts: unknown, command: Command) => {
      output(await groupAvatar(await cliContext(command), { groupId, file }), false);
    }),
  );

group
  .command("settings <groupId>")
  .option("--lock-name", "Lock group name/avatar")
  .option("--unlock-name", "Unlock group name/avatar")
  .option("--sign-admin", "Highlight admin messages")
  .option("--no-sign-admin", "Disable admin message highlight")
  .description("Update group settings")
  .action(
    wrapAction(
      async (groupId: string, opts: Omit<GroupSettingsInput, "groupId">, command: Command) => {
        output(await groupSettings(await cliContext(command), { ...opts, groupId }), false);
      },
    ),
  );

group
  .command("add <groupId> <userIds...>")
  .description("Add users to group")
  .action(
    wrapAction(async (groupId: string, userIds: string[], _opts: unknown, command: Command) => {
      output(await groupAddMembers(await cliContext(command), { groupId, userIds }), false);
    }),
  );

group
  .command("remove <groupId> <userIds...>")
  .description("Remove users from group")
  .action(
    wrapAction(async (groupId: string, userIds: string[], _opts: unknown, command: Command) => {
      output(await groupRemoveMembers(await cliContext(command), { groupId, userIds }), false);
    }),
  );

group
  .command("add-deputy <groupId> <userId>")
  .description("Promote deputy")
  .action(
    wrapAction(async (groupId: string, userId: string, _opts: unknown, command: Command) => {
      output(await groupAddDeputy(await cliContext(command), { groupId, userId }), false);
    }),
  );

group
  .command("remove-deputy <groupId> <userId>")
  .description("Demote deputy")
  .action(
    wrapAction(async (groupId: string, userId: string, _opts: unknown, command: Command) => {
      output(await groupRemoveDeputy(await cliContext(command), { groupId, userId }), false);
    }),
  );

group
  .command("transfer <groupId> <newOwnerId>")
  .description("Transfer ownership")
  .action(
    wrapAction(async (groupId: string, newOwnerId: string, _opts: unknown, command: Command) => {
      output(await groupTransfer(await cliContext(command), { groupId, newOwnerId }), false);
    }),
  );

group
  .command("block <groupId> <userId>")
  .description("Block member")
  .action(
    wrapAction(async (groupId: string, userId: string, _opts: unknown, command: Command) => {
      output(await groupBlock(await cliContext(command), { groupId, userId }), false);
    }),
  );

group
  .command("unblock <groupId> <userId>")
  .description("Unblock member")
  .action(
    wrapAction(async (groupId: string, userId: string, _opts: unknown, command: Command) => {
      output(await groupUnblock(await cliContext(command), { groupId, userId }), false);
    }),
  );

group
  .command("blocked <groupId>")
  .description("List blocked members")
  .action(
    wrapAction(async (groupId: string, _opts: unknown, command: Command) => {
      output(await groupBlocked(await cliContext(command), { groupId }), false);
    }),
  );

group
  .command("enable-link <groupId>")
  .description("Enable invite link")
  .action(
    wrapAction(async (groupId: string, _opts: unknown, command: Command) => {
      output(await groupEnableLink(await cliContext(command), { groupId }), false);
    }),
  );

group
  .command("disable-link <groupId>")
  .description("Disable invite link")
  .action(
    wrapAction(async (groupId: string, _opts: unknown, command: Command) => {
      output(await groupDisableLink(await cliContext(command), { groupId }), false);
    }),
  );

group
  .command("link-detail <groupId>")
  .description("Get invite link detail")
  .action(
    wrapAction(async (groupId: string, _opts: unknown, command: Command) => {
      output(await groupLinkDetail(await cliContext(command), { groupId }), false);
    }),
  );

group
  .command("join-link <linkId>")
  .description("Join by invite link")
  .action(
    wrapAction(async (linkId: string, _opts: unknown, command: Command) => {
      output(await groupJoinLink(await cliContext(command), { linkId }), false);
    }),
  );

group
  .command("pending <groupId>")
  .description("List pending member requests")
  .action(
    wrapAction(async (groupId: string, _opts: unknown, command: Command) => {
      output(await groupPending(await cliContext(command), { groupId }), false);
    }),
  );

group
  .command("review <groupId> <userId> <action>")
  .description("Approve or deny pending request")
  .action(
    wrapAction(
      async (groupId: string, userId: string, action: string, _opts: unknown, command: Command) => {
        const review = await groupReview(await cliContext(command), { groupId, userId, action });
        if (review.success) {
          console.log(`${review.action} success for user ${userId}`);
        } else {
          output(review.result, false);
        }
      },
    ),
  );

group
  .command("leave <groupId>")
  .description("Leave group")
  .action(
    wrapAction(async (groupId: string, _opts: unknown, command: Command) => {
      output(await groupLeave(await cliContext(command), { groupId }), false);
    }),
  );

group
  .command("disperse <groupId>")
  .description("Disperse group")
  .action(
    wrapAction(async (groupId: string, _opts: unknown, command: Command) => {
      output(await groupDisperse(await cliContext(command), { groupId }), false);
    }),
  );

const friend = program.command("friend").description("Friend management");

friend
  .command("list")
  .option("-j, --json", "JSON output")
  .description("List all friends")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const friends = await friendList(await cliContext(command));
      if (opts.json) {
        output(friends, true);
        return;
      }
      output(friendListRows(friends));
    }),
  );

friend
  .command("find <query>")
  .option("-j, --json", "JSON output")
  .description("Find user by phone/username/name")
  .action(
    wrapAction(async (query: string, opts: { json?: boolean }, command: Command) => {
      const { rows, raw } = await friendFind(await cliContext(command), { query });
      const shouldJson = Boolean(opts.json) || !process.stdout.isTTY;

      if (shouldJson) {
        output(rows, true);
        return;
      }

      if (rows.length > 0) {
        output(rows, false);
        return;
      }

      output(raw, false);
    }),
  );

friend
  .command("online")
  .option("-j, --json", "JSON output")
  .description("List online friends")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      output(await friendOnline(await cliContext(command)), Boolean(opts.json));
    }),
  );

friend
  .command("recommendations")
  .option("-j, --json", "JSON output")
  .description("Get recommendations")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      output(await friendRecommendations(await cliContext(command)), Boolean(opts.json));
    }),
  );

friend
  .command("add <userId>")
  .option("-m, --message <message>", "Request message", "Hello!")
  .description("Send friend request")
  .action(
    wrapAction(async (userId: string, opts: { message: string }, command: Command) => {
        output(await friendAdd(await cliContext(command), { userId, message: opts.message }), false);
      }),
  );

friend
  .command("accept <userId>")
  .description("Accept friend request")
  .action(
    wrapAction(async (userId: string, _opts: unknown, command: Command) => {
      output(await friendAccept(await cliContext(command), { userId }), false);
    }),
  );

friend
  .command("reject <userId>")
  .description("Reject friend request")
  .action(
    wrapAction(async (userId: string, _opts: unknown, command: Command) => {
      output(await friendReject(await cliContext(command), { userId }), false);
    }),
  );

friend
  .command("cancel <userId>")
  .description("Cancel sent friend request")
  .action(
    wrapAction(async (userId: string, _opts: unknown, command: Command) => {
      output(await friendCancel(await cliContext(command), { userId }), false);
    }),
  );

friend
  .command("sent")
  .option("-j, --json", "JSON output")
  .description("List sent requests")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      output(await friendSent(await cliContext(command)), Boolean(opts.json));
    }),
  );

friend
  .command("request-status <userId>")
  .description("Request status for user")
  .action(
    wrapAction(async (userId: string, _opts: unknown, command: Command) => {
      output(await friendRequestStatus(await cliContext(command), { userId }), false);
    }),
  );

friend
  .command("remove <userId>")
  .description("Remove friend")
  .action(
    wrapAction(async (userId: string, _opts: unknown, command: Command) => {
      output(await friendRemove(await cliContext(command), { userId }), false);
    }),
  );

friend
  .command("alias <userId> <alias>")
  .description("Set friend alias")
  .action(
    wrapAction(async (userId: string, alias: string, _opts: unknown, command: Command) => {
      output(await friendAlias(await cliContext(command), { userId, alias }), false);
    }),
  );

friend
  .command("remove-alias <userId>")
  .description("Remove friend alias")
  .action(
    wrapAction(async (userId: string, _opts: unknown, command: Command) => {
      output(await friendRemoveAlias(await cliContext(command), { userId }), false);
    }),
  );

friend
  .command("aliases")
  .option("-j, --json", "JSON output")
  .description("List aliases")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      output(await friendAliases(await cliContext(command)), Boolean(opts.json));
    }),
  );

friend
  .command("block <userId>")
  .description("Block user")
  .action(
    wrapAction(async (userId: string, _opts: unknown, command: Command) => {
      output(await friendBlock(await cliContext(command), { userId, blocked: true }), false);
    }),
  );

friend
  .command("unblock <userId>")
  .description("Unblock user")
  .action(
    wrapAction(async (userId: string, _opts: unknown, command: Command) => {
      output(await friendBlock(await cliContext(command), { userId, blocked: false }), false);
    }),
  );

friend
  .command("block-feed <userId>")
  .description("Block viewing your feed")
  .action(
    wrapAction(async (userId: string, _opts: unknown, command: Command) => {
      output(await friendBlockFeed(await cliContext(command), { userId, blocked: true }), false);
    }),
  );

friend
  .command("unblock-feed <userId>")
  .description("Unblock viewing your feed")
  .action(
    wrapAction(async (userId: string, _opts: unknown, command: Command) => {
      output(await friendBlockFeed(await cliContext(command), { userId, blocked: false }), false);
    }),
  );

friend
  .command("boards <conversationId>")
  .option("-j, --json", "JSON output")
  .description("Get boards in conversation")
  .action(
    wrapAction(async (conversationId: string, opts: { json?: boolean }, command: Command) => {
      output(await friendBoards(await cliContext(command), { conversationId }), Boolean(opts.json));
    }),
  );

const stickerCmd = program.command("sticker").description("Sticker lookup (send with msg sticker)");

stickerCmd
  .command("search <keyword>")
  .option("-n, --limit <n>", "Maximum stickers (1-100, default 40)")
  .option("-j, --json", "JSON output")
  .description("Search stickers by keyword: id, cateId, type and image urls")
  .action(
    wrapAction(
      async (keyword: string, opts: { limit?: string; json?: boolean }, command: Command) => {
        output(await stickerSearch(await cliContext(command), { keyword, limit: opts.limit }), Boolean(opts.json));
      },
    ),
  );

stickerCmd
  .command("detail <stickerIds...>")
  .option("-j, --json", "JSON output")
  .description("Sticker details by id: cateId, type and image urls")
  .action(
    wrapAction(async (stickerIds: string[], opts: { json?: boolean }, command: Command) => {
      output(await stickerDetail(await cliContext(command), { stickerIds }), Boolean(opts.json));
    }),
  );

const me = program.command("me").description("Profile/account commands");

me
  .command("info")
  .option("-j, --json", "JSON output")
  .description("Get account info")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      output(await meInfo(await cliContext(command)), Boolean(opts.json));
    }),
  );

me
  .command("id")
  .description("Get own user ID")
  .action(
    wrapAction(async (_opts: unknown, command: Command) => {
      console.log((await meId(await cliContext(command))).userId);
    }),
  );

me
  .command("update")
  .option("--name <name>", "Display name")
  .option("--gender <gender>", "male|female")
  .option("--birthday <date>", "YYYY-MM-DD")
  .description("Update profile")
  .action(
    wrapAction(async (opts: MeUpdateInput, command: Command) => {
        output(await meUpdate(await cliContext(command), opts), false);
      }),
  );

me
  .command("avatar <file>")
  .description("Change profile avatar")
  .action(
    wrapAction(async (file: string, _opts: unknown, command: Command) => {
      output(await meAvatar(await cliContext(command), { file }), false);
    }),
  );

me
  .command("avatars")
  .option("-j, --json", "JSON output")
  .description("List avatars")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      output(await meAvatars(await cliContext(command)), Boolean(opts.json));
    }),
  );

me
  .command("delete-avatar <id>")
  .description("Delete avatar")
  .action(
    wrapAction(async (id: string, _opts: unknown, command: Command) => {
      output(await meDeleteAvatar(await cliContext(command), { id }), false);
    }),
  );

me
  .command("reuse-avatar <id>")
  .description("Reuse previous avatar")
  .action(
    wrapAction(async (id: string, _opts: unknown, command: Command) => {
      output(await meReuseAvatar(await cliContext(command), { id }), false);
    }),
  );

me
  .command("status <status>")
  .description("Set online status (online|offline)")
  .action(
    wrapAction(async (status: string, _opts: unknown, command: Command) => {
      output(await meStatus(await cliContext(command), { status }), false);
    }),
  );

me
  .command("last-online <userId>")
  .description("Get last online of a user")
  .action(
    wrapAction(async (userId: string, _opts: unknown, command: Command) => {
      output(await meLastOnline(await cliContext(command), { userId }), false);
    }),
  );

program
  .command("listen")
  .description("Listen for real-time incoming messages")
  .option("-e, --echo", "Echo incoming text message")
  .option("-p, --prefix <prefix>", "Only process text starting with prefix")
  .option("-w, --webhook <url>", "POST message payload to webhook")
  .option("-r, --raw", "Output JSON line payload")
  .option("--self", "Include events produced by the logged-in account")
  .option("--db", "Force DB persistence for this listener session")
  .option("--no-db", "Disable DB persistence for this listener session")
  .option("-k, --keep-alive", "Auto restart listener on disconnect")
  .option(
    "--supervised",
    "Supervisor mode (disable internal retry ownership; emit lifecycle events in --raw)",
  )
  .option(
    "--heartbeat-ms <ms>",
    "Lifecycle heartbeat interval in --supervised mode (default: 30000, 0 disables)",
  )
  .option(
    "--recycle-ms <ms>",
    "Force recycle listener after N ms (or use OPENZCA_LISTEN_RECYCLE_MS)",
  )
  .action(
    wrapAction(
      async (
        opts: {
          echo?: boolean;
          prefix?: string;
          webhook?: string;
          raw?: boolean;
          self?: boolean;
          db?: boolean;
          keepAlive?: boolean;
          supervised?: boolean;
          heartbeatMs?: string;
          recycleMs?: string;
        },
        command: Command,
      ) => {
        const selfListen = Boolean(opts.self);
        const { profile, api } = await requireApi(command, { selfListen });
        const supervised = Boolean(opts.supervised);
        const defaultRecycleMs = 30 * 60 * 1000;
        const recycleMs =
          parseNonNegativeIntOption("--recycle-ms", opts.recycleMs) ??
          parseNonNegativeIntOption(
            "OPENZCA_LISTEN_RECYCLE_MS",
            process.env.OPENZCA_LISTEN_RECYCLE_MS,
          ) ??
          defaultRecycleMs;
        const heartbeatMs =
          parseNonNegativeIntOption("--heartbeat-ms", opts.heartbeatMs) ??
          parseNonNegativeIntOption(
            "OPENZCA_LISTEN_HEARTBEAT_MS",
            process.env.OPENZCA_LISTEN_HEARTBEAT_MS,
          ) ??
          30_000;
        const lifecycleEventsEnabled = supervised && Boolean(opts.raw);
        const recycleEnabled = !supervised && Boolean(opts.keepAlive) && recycleMs > 0;
        const keepAliveRestartDelayMs = parsePositiveIntFromEnv(
          "OPENZCA_LISTEN_KEEPALIVE_RESTART_DELAY_MS",
          2_000,
        );
        const keepAliveRestartOnAnyClose = parseBooleanFromEnv(
          "OPENZCA_LISTEN_KEEPALIVE_RESTART_ON_ANY_CLOSE",
          false,
        );
        const recycleExitCode = 75;
        const includeReplyContext = parseToggleDefaultTrue(
          process.env.OPENZCA_LISTEN_INCLUDE_QUOTE_CONTEXT,
        );
        const downloadQuoteMedia = parseToggleDefaultTrue(
          process.env.OPENZCA_LISTEN_DOWNLOAD_QUOTE_MEDIA,
        );
        // Off by default: a consumer that does not know kind "reaction" would read it as a message.
        const emitReactions = parseBooleanFromEnv("OPENZCA_LISTEN_EMIT_REACTIONS", false);
        const sessionId = `${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`;
        const selfId = api.getOwnId();
        const dbWriteEnabled = await shouldWriteToDb(profile, getDbWriteOverride(opts));

        const emitLifecycle = (
          event: "session_id" | "connected" | "heartbeat" | "error" | "closed",
          fields?: Record<string, unknown>,
        ): void => {
          if (!lifecycleEventsEnabled) return;
          console.log(
            JSON.stringify({
              kind: "lifecycle",
              event,
              session_id: sessionId,
              profile,
              timestamp: Math.floor(Date.now() / 1000),
              ...fields,
            }),
          );
        };

        const enforceSingleOwner = parseBooleanFromEnv("OPENZCA_LISTEN_ENFORCE_SINGLE_OWNER", true);
        let ownerLock: ListenerOwnerLockHandle | null = null;
        let ipcServer: ListenerIpcServerHandle | null = null;
        let ipcSocketPath: string | undefined;
        let resourcesCleaned = false;

        const cleanupListenResources = async () => {
          if (resourcesCleaned) return;
          resourcesCleaned = true;

          if (ipcServer) {
            await ipcServer.close();
            ipcServer = null;
          }
          if (ownerLock) {
            await ownerLock.release();
            ownerLock = null;
          }
        };

        const unregisterResourceCleanup = registerShutdownCallback(async () => {
          await cleanupListenResources();
        });

        try {
          if (enforceSingleOwner) {
            ownerLock = await acquireListenerOwnerLock(profile, sessionId, command);
            writeDebugLine(
              "listen.owner.acquired",
              {
                profile,
                lockPath: ownerLock.lockPath,
                pid: process.pid,
                sessionId,
              },
              command,
            );
          }

          ipcServer = await startListenerIpcServer(api, profile, sessionId, command);
          ipcSocketPath = ipcServer?.socketPath;

          console.log("Listening... Press Ctrl+C to stop.");
          if (supervised && opts.keepAlive) {
            console.error("Warning: --supervised ignores internal --keep-alive reconnect ownership.");
          }
          writeDebugLine(
            "listen.start",
            {
              profile,
              mediaDir: resolveInboundMediaDir(profile),
              maxMediaBytes: parseMaxInboundMediaBytes(),
              maxMediaFiles: parseMaxInboundMediaFiles(),
              includeMediaUrl: process.env.OPENZCA_LISTEN_INCLUDE_MEDIA_URL?.trim() ?? null,
              keepAlive: Boolean(opts.keepAlive),
              selfListen,
              keepAliveRestartDelayMs: Boolean(opts.keepAlive)
                ? keepAliveRestartDelayMs
                : undefined,
              keepAliveRestartOnAnyClose: Boolean(opts.keepAlive)
                ? keepAliveRestartOnAnyClose
                : undefined,
              supervised,
              lifecycleEventsEnabled,
              heartbeatMs: lifecycleEventsEnabled ? heartbeatMs : undefined,
              recycleMs: recycleEnabled ? recycleMs : undefined,
              includeReplyContext,
              downloadQuoteMedia,
              sessionId,
              singleOwner: enforceSingleOwner,
              ipcSocketPath,
            },
            command,
          );
          emitLifecycle("session_id");

          let keepAliveRestartTimer: ReturnType<typeof setTimeout> | null = null;

          async function emitWebhook(payload: Record<string, unknown>): Promise<void> {
            if (!opts.webhook) return;
            try {
              const response = await fetch(opts.webhook, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                },
                body: JSON.stringify(payload),
              });
              if (!response.ok) {
                console.error(`Webhook response: ${response.status}`);
              }
            } catch (error) {
              console.error(
                `Webhook failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }

          api.listener.on("connected", () => {
            console.log("Connected to Zalo websocket.");
            if (keepAliveRestartTimer) {
              clearTimeout(keepAliveRestartTimer);
              keepAliveRestartTimer = null;
            }
            writeDebugLine(
              "listen.connected",
              {
                profile,
                sessionId,
              },
              command,
            );
            emitLifecycle("connected");
          });

          const resolveStickerUrl = createStickerUrlResolver((id) => api.getStickersDetail(id));
          api.listener.on("message", async (message) => {
          const messageData = message.data as Record<string, unknown>;
          const rawContent = messageData.content;
          const msgType = getStringCandidate(messageData, ["msgType"]);
          let quote = normalizeQuoteContext(messageData.quote);
          const parsedContent = normalizeStructuredContent(rawContent);
          const hasParsedStructuredContent = parsedContent !== rawContent;
          const rawText = typeof rawContent === "string" ? rawContent : "";

          const mediaKind = detectInboundMediaKind(msgType, parsedContent);
          const maxMediaFiles = parseMaxInboundMediaFiles();
          let remoteMediaUrls =
            mediaKind && maxMediaFiles > 0
              ? resolvePreferredMediaUrls(mediaKind, parsedContent).slice(0, maxMediaFiles)
              : [];
          // Stickers carry only { id, catId, type }: look the image up so it is cached like a photo.
          // An animated sticker caches its sprite and carries frames/frameMs (see lib/sticker.ts).
          const sticker = isStickerMessageType(msgType) ? parseStickerContent(parsedContent) : null;
          if (sticker) {
            Object.assign(sticker, await resolveStickerUrl(sticker.id));
            const stickerUrl = stickerMediaUrl(sticker);
            if (stickerUrl && remoteMediaUrls.length === 0 && maxMediaFiles > 0) {
              remoteMediaUrls = [stickerUrl];
            }
          }
          const quoteRemoteMediaUrls =
            quote && downloadQuoteMedia && maxMediaFiles > 0
              ? (quote.mediaUrls ?? []).slice(0, maxMediaFiles)
              : [];
          writeDebugLine(
            "listen.media.detected",
            {
              profile,
              threadId: message.threadId,
              msgType: msgType || undefined,
              mediaKind,
              hasParsedStructuredContent,
              remoteMediaUrls,
              hasQuote: Boolean(quote),
              quoteOwnerId: quote?.ownerId,
              quoteGlobalMsgId: quote?.globalMsgId,
              quoteCliMsgId: quote?.cliMsgId,
              quoteRemoteMediaUrls,
            },
            command,
          );

          const [mediaEntries, quoteMediaEntries] = await Promise.all([
            mediaKind
              ? cacheRemoteMediaEntries({
                  profile,
                  urls: remoteMediaUrls,
                  kind: mediaKind,
                  command,
                  warningLabel: "inbound media",
                  debugErrorEvent: "listen.media.cache_error",
                  debugUrlKey: "mediaUrl",
                })
              : Promise.resolve([]),
            cacheRemoteMediaEntries({
              profile,
              urls: quoteRemoteMediaUrls,
              kind: "file",
              command,
              warningLabel: "quoted media",
              debugErrorEvent: "listen.quote_media.cache_error",
              debugUrlKey: "quoteMediaUrl",
            }),
          ]);

          const localEntries = mediaEntries.filter((entry) => Boolean(entry.mediaPath));
          const mediaPaths = localEntries.map((entry) => entry.mediaPath as string);
          const mediaUrls =
            localEntries.length > 0
              ? localEntries
                  .map((entry) => entry.mediaUrl)
                  .filter((value): value is string => Boolean(value))
              : mediaEntries
                  .map((entry) => entry.mediaUrl)
                  .filter((value): value is string => Boolean(value));
          const mediaTypes =
            localEntries.length > 0
              ? localEntries
                  .map((entry) => entry.mediaType)
                  .filter((value): value is string => Boolean(value))
              : mediaEntries
                  .map((entry) => entry.mediaType)
                  .filter((value): value is string => Boolean(value));

          const mediaPath = mediaPaths[0];
          const mediaUrl = mediaUrls[0];
          const mediaType = mediaTypes[0];

          const quoteLocalEntries = quoteMediaEntries.filter((entry) => Boolean(entry.mediaPath));
          const quoteMediaPaths = quoteLocalEntries.map((entry) => entry.mediaPath as string);
          const quoteMediaUrls =
            quoteLocalEntries.length > 0
              ? quoteLocalEntries
                  .map((entry) => entry.mediaUrl)
                  .filter((value): value is string => Boolean(value))
              : quoteMediaEntries
                  .map((entry) => entry.mediaUrl)
                  .filter((value): value is string => Boolean(value));
          const quoteMediaTypes =
            quoteLocalEntries.length > 0
              ? quoteLocalEntries
                  .map((entry) => entry.mediaType)
                  .filter((value): value is string => Boolean(value))
              : quoteMediaEntries
                  .map((entry) => entry.mediaType)
                  .filter((value): value is string => Boolean(value));
          const quoteMediaPath = quoteMediaPaths[0];
          const quoteMediaUrl = quoteMediaUrls[0];
          const quoteMediaType = quoteMediaTypes[0];

          if (quote) {
            quote = {
              ...quote,
              mediaPath: quoteMediaPath,
              mediaPaths: quoteMediaPaths.length > 0 ? quoteMediaPaths : undefined,
              mediaUrl: quoteMediaUrl,
              mediaUrls: quoteMediaUrls.length > 0 ? quoteMediaUrls : quote.mediaUrls,
              mediaType: quoteMediaType,
              mediaTypes: quoteMediaTypes.length > 0 ? quoteMediaTypes : undefined,
            };
          }
          const replyContextText =
            includeReplyContext && quote ? buildReplyContextText(quote) : "";
          const replyMediaText =
            includeReplyContext && quoteMediaEntries.length > 0
              ? buildReplyMediaAttachedText({ mediaEntries: quoteMediaEntries })
              : "";

          const caption = sticker
            ? ""
            : rawText.trim().length > 0 && !hasParsedStructuredContent
              ? rawText.trim()
              : summarizeStructuredContent(msgType, parsedContent);
          let processedText = mediaEntries.length
            ? buildMediaAttachedText({
                mediaEntries,
                fallbackKind: mediaKind,
                caption,
              })
            : rawText.trim().length > 0 && !hasParsedStructuredContent
              ? rawText
              : summarizeStructuredContent(msgType, parsedContent);

          if (!processedText.trim() && !replyContextText && !replyMediaText) return;

          if (opts.prefix && processedText.trim().length > 0) {
            if (!processedText.startsWith(opts.prefix)) return;
            processedText = processedText.slice(opts.prefix.length).trimStart();
          }

          if (replyMediaText) {
            processedText = processedText.trim()
              ? `${processedText}\n${replyMediaText}`
              : replyMediaText;
          }
          if (replyContextText) {
            processedText = processedText.trim()
              ? `${processedText}\n${replyContextText}`
              : replyContextText;
          }

          const chatType = message.type === ThreadType.Group ? "group" : "user";
          const senderId = getStringCandidate(messageData, ["uidFrom"]) || message.data.uidFrom;
          const senderDisplayNameRaw = getStringCandidate(messageData, [
            "dName",
            "fromD",
            "senderName",
            "displayName",
          ]);
          const senderDisplayName = senderDisplayNameRaw || undefined;
          // Keep DM metadata senderName empty so downstream prefers stable numeric ids.
          const senderNameForMetadata = message.type === ThreadType.Group ? senderDisplayName : undefined;
          const toId = getStringCandidate(messageData, ["idTo"]) || undefined;
          const threadName =
            typeof messageData.threadName === "string"
              ? messageData.threadName
              : typeof messageData.tName === "string"
                ? messageData.tName
                : undefined;
          // A sticker's { id, type } is not a mention.
          const mentions = sticker
            ? []
            : extractInboundMentions({
                messageData,
                parsedContent,
                rawText,
              });
          const mentionIds = mentions.map((item) => item.uid);
          const poll = extractInboundPollInfo(messageData, parsedContent);
          const timestamp = toEpochSeconds(message.data.ts);
          const timestampMs = toEpochMs(message.data.ts);

          const payload = {
            threadId: message.threadId,
            targetId: message.threadId,
            conversationId: message.threadId,
            msgId: message.data.msgId,
            cliMsgId: message.data.cliMsgId,
            content: processedText,
            type: message.type,
            timestamp,
            msgType: msgType || undefined,
            quote: quote ?? undefined,
            quoteMediaPath,
            quoteMediaPaths: quoteMediaPaths.length > 0 ? quoteMediaPaths : undefined,
            quoteMediaUrl,
            quoteMediaUrls: quoteMediaUrls.length > 0 ? quoteMediaUrls : undefined,
            quoteMediaType,
            quoteMediaTypes: quoteMediaTypes.length > 0 ? quoteMediaTypes : undefined,
            mediaPath,
            mediaPaths: mediaPaths.length > 0 ? mediaPaths : undefined,
            mediaUrl,
            mediaUrls: mediaUrls.length > 0 ? mediaUrls : undefined,
            mediaType,
            mediaTypes: mediaTypes.length > 0 ? mediaTypes : undefined,
            mediaKind: mediaKind ?? undefined,
            sticker: sticker ?? undefined,
            mentions: mentions.length > 0 ? mentions : undefined,
            mentionIds: mentionIds.length > 0 ? mentionIds : undefined,
            poll: poll ?? undefined,
            pollId: poll?.pollId,
            pollTitle: poll?.title,
            pollOptionIds: poll?.optionIds,
            rawMessage: poll ? message.data : undefined,
            metadata: {
              isGroup: message.type === ThreadType.Group,
              chatType,
              threadId: message.threadId,
              targetId: message.threadId,
              threadName,
              senderName: senderNameForMetadata,
              senderDisplayName,
              senderId,
              fromId: senderId,
              toId,
              msgType: msgType || undefined,
              quote: quote ?? undefined,
              quoteMediaPath,
              quoteMediaPaths: quoteMediaPaths.length > 0 ? quoteMediaPaths : undefined,
              quoteMediaUrl,
              quoteMediaUrls: quoteMediaUrls.length > 0 ? quoteMediaUrls : undefined,
              quoteMediaType,
              quoteMediaTypes: quoteMediaTypes.length > 0 ? quoteMediaTypes : undefined,
              timestamp,
              mediaPath,
              mediaPaths: mediaPaths.length > 0 ? mediaPaths : undefined,
              mediaUrl,
              mediaUrls: mediaUrls.length > 0 ? mediaUrls : undefined,
              mediaType,
              mediaTypes: mediaTypes.length > 0 ? mediaTypes : undefined,
              mediaKind: mediaKind ?? undefined,
              sticker: sticker ?? undefined,
              mentions: mentions.length > 0 ? mentions : undefined,
              mentionIds: mentionIds.length > 0 ? mentionIds : undefined,
              mentionCount: mentions.length > 0 ? mentions.length : undefined,
              poll: poll ?? undefined,
              pollId: poll?.pollId,
              pollTitle: poll?.title,
              pollOptionIds: poll?.optionIds,
              rawMessage: poll ? message.data : undefined,
            },
            // Backward-compatible convenience fields.
            chatType,
            senderId,
            senderName: senderDisplayName,
            senderDisplayName,
            toId,
            ts: message.data.ts,
          };

          if (dbWriteEnabled) {
            const mediaForDb: DbMedia[] = mediaEntries.map((entry) => ({
              mediaKind: mediaKind ?? undefined,
              mediaUrl: entry.mediaUrl,
              mediaPath: entry.mediaPath,
              mediaType: entry.mediaType,
              rawJson: JSON.stringify(entry),
            }));
            const mentionsForDb: DbMention[] = mentions.map((mention) => ({
              uid: mention.uid,
              pos: mention.pos,
              len: mention.len,
              type: mention.type,
              rawJson: JSON.stringify(mention),
            }));
            scheduleDbWrite(profile, command, "listen.db.persist_error", async () => {
              const normalizedRecord = normalizeInboundListenRecord({
                profile,
                threadType: chatType,
                rawThreadId: message.threadId,
                senderId,
                senderName: senderDisplayName,
                toId,
                selfId,
                title: chatType === "group" ? threadName : senderDisplayName,
                msgId: message.data.msgId,
                cliMsgId: message.data.cliMsgId,
                actionId: getStringCandidate(messageData, ["actionId"]),
                timestampMs,
                msgType: msgType || undefined,
                contentText: processedText || rawText || undefined,
                contentJson:
                  rawContent && typeof rawContent === "object" ? JSON.stringify(rawContent) : undefined,
                quoteMsgId: quote?.globalMsgId ? String(quote.globalMsgId) : undefined,
                quoteCliMsgId: quote?.cliMsgId ? String(quote.cliMsgId) : undefined,
                quoteOwnerId: quote?.ownerId ? String(quote.ownerId) : undefined,
                quoteText: quote?.msg,
                media: mediaForDb,
                mentions: mentionsForDb,
                rawMessage: message.data,
                rawPayload: payload,
                source: "listen",
              });

              if (chatType === "group") {
                await hydrateUnknownLiveGroup({
                  profile,
                  api,
                  groupId: normalizedRecord.scopeThreadId,
                  fallbackTitle: threadName,
                });
              } else {
                await persistLiveDmContact({
                  profile,
                  api,
                  peerId: normalizedRecord.scopeThreadId,
                  senderDisplayName,
                  senderName: senderDisplayName,
                  timestampMs,
                  rawJson: JSON.stringify({
                    userId: normalizedRecord.scopeThreadId,
                    displayName: senderDisplayName,
                  }),
                });
              }

              await persistMessage(normalizedRecord);
            });
          }

          if (opts.raw) {
            console.log(JSON.stringify(payload));
          } else {
            console.log(
              `[${chatType}] ${payload.senderName || payload.senderId} -> ${payload.threadId}: ${payload.content}`,
            );
          }

          await emitWebhook(payload);

          if (opts.echo && rawText.trim().length > 0) {
            const sendMessage = retrySendMethod(
              api.sendMessage.bind(api),
              command,
              (_sendPayload, targetThreadId, targetThreadType) => ({
                kind: "listen.echo",
                threadId: targetThreadId,
                threadType: targetThreadType === ThreadType.Group ? "group" : "user",
              }),
            );
            try {
              await sendMessage({ msg: processedText }, message.threadId, message.type);
            } catch (error) {
              console.error(
                `Echo failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
          });

          const reactionNames = reactionIconNames(Reactions as unknown as Record<string, string>);
          api.listener.on("reaction", (reaction) => {
            if (!emitReactions || !opts.raw) return;
            const line = reactionLine(reaction, reactionNames);
            if (!line) return;
            writeDebugLine(
              "listen.reaction",
              {
                profile,
                threadId: line.threadId,
                isGroup: line.isGroup,
                isSelf: line.isSelf,
                icon: line.iconName ?? line.icon,
                targets: line.targets.length,
                sessionId,
              },
              command,
            );
            console.log(JSON.stringify(line));
          });

          api.listener.on("group_event", async (event: GroupEvent) => {
            const poll = extractInboundPollInfo(event);
            if (!poll) return;

            const eventData = asObject(event.data);
            const groupTopic = asObject(eventData?.groupTopic);
            const actorId =
              getStringCandidate(eventData ?? {}, ["sourceId", "creatorId", "actorId", "editorId"]) ||
              getStringCandidate(groupTopic ?? {}, ["creatorId", "editorId"]);
            const threadName = getStringCandidate(eventData ?? {}, ["groupName"]);
            const timestampSource =
              eventData?.time ?? groupTopic?.createTime ?? groupTopic?.editTime ?? Date.now();
            const timestamp = toEpochSeconds(timestampSource);

            const payload = {
              kind: "group_event",
              event: "poll",
              threadId: event.threadId,
              targetId: event.threadId,
              conversationId: event.threadId,
              type: ThreadType.Group,
              timestamp,
              groupEventType: event.type,
              act: event.act,
              poll,
              pollId: poll.pollId,
              pollTitle: poll.title,
              pollOptionIds: poll.optionIds,
              rawGroupEvent: event,
              metadata: {
                isGroup: true,
                chatType: "group",
                threadId: event.threadId,
                targetId: event.threadId,
                threadName: threadName || undefined,
                senderId: actorId || undefined,
                fromId: actorId || undefined,
                timestamp,
                groupEventType: event.type,
                act: event.act,
                poll,
                pollId: poll.pollId,
                pollTitle: poll.title,
                pollOptionIds: poll.optionIds,
                rawGroupEvent: event,
              },
              chatType: "group",
              senderId: actorId || undefined,
              senderName: undefined,
              senderDisplayName: undefined,
            };

            writeDebugLine(
              "listen.group_event.poll",
              {
                profile,
                threadId: event.threadId,
                groupEventType: event.type,
                act: event.act,
                pollId: poll.pollId,
                pollTitle: poll.title,
                sessionId,
              },
              command,
            );

            if (opts.raw) {
              console.log(JSON.stringify(payload));
            }
          });

          api.listener.on("error", (error) => {
            writeDebugLine(
              "listen.error",
              {
                profile,
                message: error instanceof Error ? error.message : String(error),
                sessionId,
              },
              command,
            );
            emitLifecycle("error", {
              message: error instanceof Error ? error.message : String(error),
            });
            console.error(
              `Listener error: ${error instanceof Error ? error.message : String(error)}`,
            );
          });

          await new Promise<void>((resolve) => {
            let settled = false;
            let recycleTimer: ReturnType<typeof setTimeout> | null = null;
            let recycleForceExitTimer: ReturnType<typeof setTimeout> | null = null;
            let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
            let recyclePendingExit = false;
            let unregisterShutdown = () => {};

            const finish = () => {
              if (settled) return;
              settled = true;
              if (recycleTimer) {
                clearTimeout(recycleTimer);
                recycleTimer = null;
              }
              if (recycleForceExitTimer && !recyclePendingExit) {
                clearTimeout(recycleForceExitTimer);
                recycleForceExitTimer = null;
              }
              if (heartbeatTimer) {
                clearInterval(heartbeatTimer);
                heartbeatTimer = null;
              }
              if (keepAliveRestartTimer) {
                clearTimeout(keepAliveRestartTimer);
                keepAliveRestartTimer = null;
              }
              unregisterShutdown();
              unregisterShutdown = () => {};
              resolve();
            };

            api.listener.on("closed", (code, reason) => {
              console.log(`Listener closed (${code}) ${reason || ""}`);
              writeDebugLine(
                "listen.closed",
                {
                  profile,
                  code,
                  reason: reason || undefined,
                  sessionId,
                },
                command,
              );
              emitLifecycle("closed", {
                code,
                reason: reason || undefined,
              });
              // In keep-alive mode, zca-js handles reconnect internally.
              // For NORMAL_CLOSURE / duplicate connection, enforce restart fallback
              // because server-provided retry code lists can omit those codes.
              if (!opts.keepAlive || supervised) {
                finish();
                return;
              }

              const shouldRestart =
                keepAliveRestartOnAnyClose || code === 1000 || code === 3000;
              if (!shouldRestart) return;

              if (keepAliveRestartTimer) {
                clearTimeout(keepAliveRestartTimer);
              }
              keepAliveRestartTimer = setTimeout(() => {
                keepAliveRestartTimer = null;
                writeDebugLine(
                  "listen.keepalive.restart",
                  {
                    profile,
                    code,
                    reason: reason || undefined,
                    delayMs: keepAliveRestartDelayMs,
                    sessionId,
                  },
                  command,
                );
                try {
                  api.listener.start({ retryOnClose: true });
                } catch (error) {
                  if (!isListenerAlreadyStarted(error)) {
                    writeDebugLine(
                      "listen.keepalive.restart_error",
                      {
                        profile,
                        code,
                        reason: reason || undefined,
                        delayMs: keepAliveRestartDelayMs,
                        message: toErrorText(error),
                        sessionId,
                      },
                      command,
                    );
                  }
                }
              }, keepAliveRestartDelayMs);
            });

          const onSignal = () => {
            try {
              api.listener.stop();
            } catch {
              // ignore
            }
            finish();
          };

          unregisterShutdown = registerShutdownCallback(onSignal);

          if (lifecycleEventsEnabled && heartbeatMs > 0) {
            heartbeatTimer = setInterval(() => {
              emitLifecycle("heartbeat");
            }, heartbeatMs);
          }

          if (recycleEnabled) {
            recycleTimer = setTimeout(() => {
              console.error(
                `Listener recycle triggered after ${recycleMs}ms to prevent stale session.`,
              );
              writeDebugLine(
                "listen.recycle",
                {
                  profile,
                  recycleMs,
                  exitCode: recycleExitCode,
                  sessionId,
                },
                command,
              );

              // Exit non-zero so an external supervisor (e.g. OpenClaw Gateway)
              // can restart this listener process reliably.
              process.exitCode = recycleExitCode;
              recyclePendingExit = true;
              recycleForceExitTimer = setTimeout(() => {
                recycleForceExitTimer = null;
                process.exit(recycleExitCode);
              }, 3000);
              recycleForceExitTimer.unref();

              try {
                api.listener.stop();
              } catch {
                // ignore
              }
              finish();
            }, recycleMs);
          }

            api.listener.start({ retryOnClose: supervised ? false : Boolean(opts.keepAlive) });
          });
        } finally {
          unregisterResourceCleanup();
          await cleanupListenResources();
        }
      },
    ),
  );

program
  .command("serve")
  .description("Run the HTTP API (see docs/http-api.md)")
  .option("--host <host>", "TCP host (default 127.0.0.1, or OPENZCA_SERVE_HOST)")
  .option("--port <port>", "TCP port (default 8787, or OPENZCA_SERVE_PORT; 0 = random)")
  .option("--socket <path>", "Listen on a Unix socket (mode 0600) instead of TCP")
  .option("--profiles <names>", "Comma-separated profiles the server may use (default: all)")
  .option("--token-file <path>", "Bearer token file (or OPENZCA_SERVE_TOKEN)")
  .option("--media-root <dir>", "Accept server-side media paths only under this directory")
  .option("--no-auth", "Development only: no token on a loopback host")
  .action(
    wrapAction(async (opts: ServeCliOptions) => {
      const config = await resolveServeConfig(opts);
      const app = createServeApp(config, { version: PKG_VERSION });
      removeDefaultSignalHandlers();
      let signals = 0;
      const onSignal = (signal: NodeJS.Signals) => {
        signals += 1;
        if (signals > 1) {
          process.exit(1);
        }
        process.stderr.write(`serve: ${signal} received, shutting down\n`);
        void app.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      };
      process.on("SIGTERM", onSignal);
      process.on("SIGINT", onSignal);
      const address = await app.listen();
      const authMode = config.tokens.length > 0 ? `${config.tokens.length} token(s)` : "no auth";
      process.stderr.write(
        `serve: openzca ${PKG_VERSION} listening on ${address} (${authMode}` +
          `${config.profiles ? `, profiles ${config.profiles.join(",")}` : ""}` +
          `${config.mediaRoot ? `, media root ${config.mediaRoot}` : ""})\n`,
      );
      await new Promise<void>(() => {
        // runs until a signal closes the server
      });
    }),
  );

program.parseAsync(normalizeCommandAliases(process.argv));
