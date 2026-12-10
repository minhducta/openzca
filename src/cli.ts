#!/usr/bin/env node
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";

const require = createRequire(import.meta.url);
const { version: PKG_VERSION } = require("../package.json");
import util from "node:util";
import { Command } from "commander";
import {
  DestType,
  Gender,
  Reactions,
  ReviewPendingMemberRequestStatus,
  ThreadType,
  type API,
  type Credentials,
  type GroupEvent,
  type SendMessageQuote,
} from "zca-js";
import {
  APP_HOME,
  PROFILES_FILE,
  addProfile,
  clearCache,
  clearCredentials,
  ensureProfile,
  getCredentialsPath,
  getProfileDir,
  listProfiles,
  loadCredentials,
  readCache,
  removeProfile,
  resolveProfileName,
  setDefaultProfile,
  setProfileLabel,
  writeCache,
} from "./lib/store.js";
import {
  closeDb,
  disableDb,
  enableDb,
  enqueueDbWrite,
  findContacts,
  findFriends,
  getContactInfo,
  getFriendInfo,
  getDbConfigPath,
  getDbStatus,
  getMessageById,
  getSelfProfile,
  getThreadInfo,
  isDbEnabled,
  listChats,
  listContacts,
  listFriends,
  listGroups,
  listMessages,
  listRecentMessages,
  listSyncState,
  listThreadMembers,
  normalizeInboundListenRecord,
  persistContact,
  persistMessage,
  persistSelfProfile,
  persistThread,
  readDbConfig,
  reconcileFriendRelationships,
  replaceThreadMembers,
  resolveDbPath,
  resolveScopeThreadId,
  setSyncState,
  type DbMedia,
  type DbMention,
  type DbThreadType,
} from "./lib/db.js";
import {
  createZaloClient,
  loginWithCredentialPayload,
  loginWithQrAndPersist,
  loginWithStoredCredentials,
  toCredentials,
} from "./lib/client.js";
import {
  assertFilesExist,
  collectValues,
  downloadUrlsToTempFiles,
  isHttpUrl,
  normalizeMediaInput,
  normalizeInputList,
} from "./lib/media.js";
import { buildCreatePollOptions, parsePollId, parsePollOptionIds } from "./lib/group-poll.js";
import { extractInboundPollInfo } from "./lib/listen-poll.js";
import { parseDurationInput, parseTimeBoundaryInput } from "./lib/time-range.js";
import { hasPotentialOutboundGroupMention, type GroupMentionMember } from "./lib/group-mentions.js";
import {
  analyzeTextSendPayload,
  buildTextSendPayload,
  planTextSendPayloadsForDelivery,
  ZALO_TEXT_MESSAGE_MAX_LENGTH,
  ZALO_TEXT_REQUEST_PARAMS_MAX_ESTIMATE,
} from "./lib/text-send.js";
import { parseTextStyles } from "./lib/text-styles.js";
import { isFfmpegAvailable, planVideoSendMode, sendNativeVideo } from "./lib/video-send.js";
import {
  getVoicePublishCommandFromEnv,
  normalizeVoiceForPublish,
  publishVoiceFile,
} from "./lib/voice-send.js";
import { prepareReplyMessage, prepareStoredReplyMessage } from "./lib/reply.js";
import { getSendRetryConfigFromEnv, retryable } from "./lib/send-retry.js";
import { fetchAdaptiveObjectBatches } from "./lib/adaptive-batch.js";
import {
  createStickerUrlResolver,
  isStickerMessageType,
  parseStickerContent,
  stickerIdsOf,
  stickerMediaUrl,
  stickerSummary,
} from "./lib/sticker.js";
import { reactionIconNames, reactionLine } from "./lib/reaction.js";
import {
  buildGroupsDetailed,
  formatDateOnly,
  listGroupMemberRows,
  listGroupMentionMembers,
  normalizeAccountInfo,
  normalizeFriendLookupRows,
  normalizeMeInfoOutput,
  parseReaction,
  refreshCacheForProfile,
  resolveUploadThreadType,
} from "./lib/zalo-directory.js";
import { commandPathLabel, getDebugOptions, resolveDebugEnabled, writeDebugLine } from "./lib/debug-log.js";
import { setRootDebugScope } from "./lib/debug-log.js";
import {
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
  tryUploadViaListenerIpc,
  withUploadListener,
} from "./lib/listener-ipc.js";
import {
  getDbWriteOverride,
  persistOutgoingMessageBestEffort,
  resolveMessageQueryOptions,
  resolveSendReplyQuote,
  resolveStoredChatThreadType,
  scheduleDbWrite,
  shouldWriteToDb,
} from "./lib/db-helpers.js";
import {
  SyncProgressReporter,
  hydrateUnknownLiveGroup,
  persistLiveDmContact,
  resolveSyncWindowCount,
  runDbSync,
} from "./lib/db-sync.js";
import { fetchRecentGroupMessagesViaApi, fetchRecentUserMessagesViaListener } from "./lib/history.js";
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
      const db = await listProfiles();
      const active = await resolveProfileName();

      const rows = await Promise.all(
        Object.entries(db.profiles).map(async ([name, meta]) => ({
          name,
          label: meta.label ?? "",
          default: name === db.defaultProfile,
          active: name === active,
          loggedIn: Boolean(await loadCredentials(name)),
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
        })),
      );

      output(rows, false);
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
      await setDefaultProfile(name);
      console.log(`Default profile set to: ${name}`);
    }),
  );

account
  .command("add [name]")
  .alias("new")
  .description("Create a new profile")
  .action(
    wrapAction(async (name = "default") => {
      await addProfile(name);
      console.log(`Profile created: ${name}`);
      console.log(`Next step: openzca --profile ${name} auth login`);
    }),
  );

account
  .command("label <name> <label>")
  .description("Set label for profile")
  .action(
    wrapAction(async (name: string, label: string) => {
      await setProfileLabel(name, label);
      console.log(`Updated label for ${name}`);
    }),
  );

account
  .command("remove <name>")
  .alias("rm")
  .description("Remove profile")
  .action(
    wrapAction(async (name: string) => {
      await removeProfile(name);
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
    wrapAction(async (command: Command) => {
      const profile = await currentProfile(command);
      await clearCredentials(profile);
      console.log(`Logged out profile ${profile}`);
    }),
  );

auth
  .command("status")
  .description("Show login status")
  .action(
    wrapAction(async (command: Command) => {
      const profile = await currentProfile(command);
      const credentials = await loadCredentials(profile);
      if (!credentials) {
        throw new Error(`Profile ${profile}: not logged in`);
      }

      const api = await createZaloClient().login(toCredentials(credentials));
      const me = normalizeAccountInfo(await api.fetchAccountInfo());

      output(
        {
          profile,
          loggedIn: true,
          userId: me.userId,
          displayName: me.displayName,
          credentialsPath: getCredentialsPath(profile),
        },
        false,
      );
    }),
  );

auth
  .command("cache-refresh")
  .description("Refresh friends/groups cache")
  .action(
    wrapAction(async (command: Command) => {
      const { profile, api } = await requireApi(command);
      const counts = await refreshCacheForProfile(profile, api);
      console.log(
        `Cache refreshed for ${profile}: ${counts.friends} friends, ${counts.groups} groups`,
      );
    }),
  );

auth
  .command("cache-info")
  .description("Show cache metadata")
  .action(
    wrapAction(async (command: Command) => {
      const profile = await currentProfile(command);
      const cache = await readCache(profile);
      output(
        {
          profile,
          appHome: APP_HOME,
          profilesFile: PROFILES_FILE,
          friendsCount: cache.friends.length,
          groupsCount: cache.groups.length,
          updatedAt: cache.updatedAt,
        },
        false,
      );
    }),
  );

auth
  .command("cache-clear")
  .description("Clear local cache")
  .action(
    wrapAction(async (command: Command) => {
      const profile = await currentProfile(command);
      await clearCache(profile);
      console.log(`Cache cleared for profile ${profile}`);
    }),
  );

const dbCmd = program.command("db").description("Profile-scoped SQLite message database");

dbCmd
  .command("enable")
  .option("--path <path>", "Custom SQLite file path")
  .description("Enable local SQLite persistence for the active profile")
  .action(
    wrapAction(async (opts: { path?: string }, command: Command) => {
      const profile = await currentProfile(command);
      await enableDb(profile, opts.path);
      output(await getDbStatus(profile), false);
    }),
  );

dbCmd
  .command("disable")
  .description("Disable automatic SQLite persistence for the active profile")
  .action(
    wrapAction(async (command: Command) => {
      const profile = await currentProfile(command);
      await disableDb(profile);
      await closeDb(profile);
      output(await getDbStatus(profile), false);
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
      const profile = await currentProfile(command);
      const dbPath = await resolveDbPath(profile);
      const configPath = getDbConfigPath(profile);
      await closeDb(profile);

      const removedPaths: string[] = [];
      const deleteIfExists = async (filename: string) => {
        try {
          await fs.unlink(filename);
          removedPaths.push(filename);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
      };

      await deleteIfExists(dbPath);
      await deleteIfExists(`${dbPath}-wal`);
      await deleteIfExists(`${dbPath}-shm`);

      if (opts.dropConfig) {
        await deleteIfExists(configPath);
      }

      const status = await getDbStatus(profile);
      output(
        {
          profile,
          removedPaths,
          droppedConfig: Boolean(opts.dropConfig),
          status: {
            enabled: status.enabled,
            path: status.path,
            exists: status.exists,
            messageCount: status.messageCount,
            threadCount: status.threadCount,
            groupCount: status.groupCount,
            userCount: status.userCount,
          },
        },
        Boolean(opts.json),
      );
    }),
  );

dbCmd
  .command("status")
  .option("-j, --json", "JSON output")
  .description("Show DB status for the active profile")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const profile = await currentProfile(command);
      const config = await readDbConfig(profile);
      const status = await getDbStatus(profile);
      const syncRows = await listSyncState({ profile });
      output(
        {
          profile,
          enabled: status.enabled,
          path: await resolveDbPath(profile),
          exists: status.exists,
          configuredPath: config.path ?? null,
          messageCount: status.messageCount,
          threadCount: status.threadCount,
          groupCount: status.groupCount,
          userCount: status.userCount,
          syncStates: {
            total: syncRows.length,
            synced: syncRows.filter((row) => row.status === "synced").length,
            errors: syncRows.filter((row) => row.status === "error").length,
          },
          lastMessageAtMs: status.lastMessageAtMs ?? null,
          updatedAt: status.updatedAt ?? null,
        },
        Boolean(opts.json),
      );
    }),
  );

const dbMe = dbCmd.command("me").description("Query stored self profile data");

dbMe
  .command("info")
  .option("-j, --json", "JSON output")
  .description("Show stored self profile info")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const profile = await currentProfile(command);
      const row = await getSelfProfile(profile);
      if (!row?.info) {
        throw new Error("No stored self profile in DB. Run `openzca db sync` first.");
      }
      output(row.info, Boolean(opts.json));
    }),
  );

dbMe
  .command("id")
  .description("Show stored self user ID")
  .action(
    wrapAction(async (command: Command) => {
      const profile = await currentProfile(command);
      const row = await getSelfProfile(profile);
      if (!row?.userId) {
        throw new Error("No stored self profile in DB. Run `openzca db sync` first.");
      }
      console.log(row.userId);
    }),
  );

const dbGroup = dbCmd.command("group").description("Query stored group data");

dbGroup
  .command("list")
  .option("-j, --json", "JSON output")
  .description("List groups stored in the local DB")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const profile = await currentProfile(command);
      output(await listGroups(profile), Boolean(opts.json));
    }),
  );

dbGroup
  .command("info <groupId>")
  .option("-j, --json", "JSON output")
  .description("Show stored info for a group")
  .action(
    wrapAction(async (groupId: string, opts: { json?: boolean }, command: Command) => {
      const profile = await currentProfile(command);
      const row = await getThreadInfo({ profile, threadId: groupId, threadType: "group" });
      if (!row) {
        throw new Error(`Group not found in DB: ${groupId}`);
      }
      output(row, Boolean(opts.json));
    }),
  );

dbGroup
  .command("members <groupId>")
  .option("-j, --json", "JSON output")
  .description("List stored members for a group")
  .action(
    wrapAction(async (groupId: string, opts: { json?: boolean }, command: Command) => {
      const profile = await currentProfile(command);
      output(await listThreadMembers({ profile, threadId: groupId }), Boolean(opts.json));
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
      opts: {
        since?: string;
        from?: string;
        until?: string;
        to?: string;
        limit?: string;
        all?: boolean;
        oldestFirst?: boolean;
        json?: boolean;
      },
      command: Command,
    ) => {
      const profile = await currentProfile(command);
      const { sinceMs, untilMs, limit, newestFirst } = resolveMessageQueryOptions(opts);
      const rows = await listMessages({
        profile,
        threadId: groupId,
        threadType: "group",
        sinceMs,
        untilMs,
        limit,
        newestFirst,
      });
      output(
        {
          groupId,
          count: rows.length,
          messages: rows,
        },
        Boolean(opts.json),
      );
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
        const profile = await currentProfile(command);
        const rows = params.relationship === "friend"
          ? await listFriends(profile)
          : await listContacts({ profile });
        output(rows, Boolean(opts.json));
      }),
    );

  params.command
    .command("find <query>")
    .option("-j, --json", "JSON output")
    .description(`Find stored ${params.label} by ID or name`)
    .action(
      wrapAction(async (query: string, opts: { json?: boolean }, command: Command) => {
        const profile = await currentProfile(command);
        const rows = params.relationship === "friend"
          ? await findFriends({ profile, query })
          : await findContacts({ profile, query });
        output(rows, Boolean(opts.json));
      }),
    );

  params.command
    .command("info <userId>")
    .option("-j, --json", "JSON output")
    .description(`Show stored info for a ${params.label.slice(0, -1)}`)
    .action(
      wrapAction(async (userId: string, opts: { json?: boolean }, command: Command) => {
        const profile = await currentProfile(command);
        const row = params.relationship === "friend"
          ? await getFriendInfo({ profile, userId })
          : await getContactInfo({ profile, userId });
        if (!row) {
          throw new Error(`${params.label.slice(0, -1).replace(/^./, (value) => value.toUpperCase())} not found in DB: ${userId}`);
        }
        output(row, Boolean(opts.json));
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
      opts: {
        since?: string;
        from?: string;
        until?: string;
        to?: string;
        limit?: string;
        all?: boolean;
        oldestFirst?: boolean;
        json?: boolean;
      },
      command: Command,
    ) => {
      const profile = await currentProfile(command);
      const { sinceMs, untilMs, limit, newestFirst } = resolveMessageQueryOptions(opts);
      const contact = params.relationship === "friend"
        ? await getFriendInfo({ profile, userId })
        : await getContactInfo({ profile, userId });
      const threadId =
        contact && typeof contact.chatId === "string" && contact.chatId.trim()
          ? contact.chatId
          : userId;
      const rows = await listMessages({
        profile,
        threadId,
        threadType: "user",
        sinceMs,
        untilMs,
        limit,
        newestFirst,
      });
      output(
        {
          userId,
          chatId: threadId,
          count: rows.length,
          messages: rows,
        },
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
      const profile = await currentProfile(command);
      output(await listChats(profile), shouldOutputJson(opts));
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
      const profile = await currentProfile(command);
      const row = await getThreadInfo({
        profile,
        threadId: chatId,
        threadType: opts.group ? "group" : undefined,
      });
      if (!row) {
        throw new Error(`Chat not found in DB: ${chatId}`);
      }
      output(row, shouldOutputJson(opts));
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
      opts: {
        group?: boolean;
        since?: string;
        from?: string;
        until?: string;
        to?: string;
        limit?: string;
        all?: boolean;
        oldestFirst?: boolean;
        json?: boolean;
      },
      command: Command,
    ) => {
      const profile = await currentProfile(command);
      const threadType = await resolveStoredChatThreadType(profile, chatId, opts.group);
      const { sinceMs, untilMs, limit, newestFirst } = resolveMessageQueryOptions(opts);
      const rows = await listMessages({
        profile,
        threadId: chatId,
        threadType,
        sinceMs,
        untilMs,
        limit,
        newestFirst,
      });
      output(
        {
          chatId,
          threadType,
          count: rows.length,
          messages: rows,
        },
        shouldOutputJson(opts),
      );
    }),
  );

const dbMessage = dbCmd.command("message").description("Query stored messages");

dbMessage
  .command("get <id>")
  .option("-j, --json", "JSON output")
  .description("Read one stored message by msgId, cliMsgId, or internal uid")
  .action(
    wrapAction(async (id: string, opts: { json?: boolean }, command: Command) => {
      const profile = await currentProfile(command);
      const row = await getMessageById({ profile, id });
      if (!row) {
        throw new Error(`Message not found in DB: ${id}`);
      }
      output(row, Boolean(opts.json));
    }),
  );

const dbSync = dbCmd.command("sync").description("Sync discoverable data into the local DB");
dbSync.enablePositionalOptions();

dbSync
  .option("-n, --count <count>", "Recent DM/chat messages to fetch per window", "200")
  .option("-j, --json", "JSON output")
  .action(
    wrapAction(async (opts: { count: string; json?: boolean }, command: Command) => {
      const count = resolveSyncWindowCount(opts.count);
      const progress = createSyncProgressReporter();
      const summary = await runDbSync({
        ...(await requireApi(command)),
        command,
        mode: "all",
        count,
        progress,
      });
      output(summary, Boolean(opts.json));
    }),
  );

dbSync
  .command("all")
  .option("-n, --count <count>", "Recent DM/chat messages to fetch per window", "200")
  .option("-j, --json", "JSON output")
  .description("Sync full group history, friend directory, and recent DM/chat windows")
  .action(
    wrapAction(async (_opts: { count: string; json?: boolean }, command: Command) => {
      const count = resolveSyncWindowCount(readCliOptionValue(["--count", "-n"]));
      output(
        await runDbSync({ ...(await requireApi(command)), command, mode: "all", count, progress: createSyncProgressReporter() }),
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
      output(
        await runDbSync({ ...(await requireApi(command)), command, mode: "groups", count: 0, progress: createSyncProgressReporter() }),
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
      output(
        await runDbSync({ ...(await requireApi(command)), command, mode: "friends", count: 0, progress: createSyncProgressReporter() }),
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
      const count = resolveSyncWindowCount(readCliOptionValue(["--count", "-n"]));
      output(
        await runDbSync({ ...(await requireApi(command)), command, mode: "chats", count, progress: createSyncProgressReporter() }),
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
      output(
        await runDbSync({
          ...(await requireApi(command)),
          command,
          mode: "group",
          count: 0,
          groupId,
          progress: createSyncProgressReporter(),
        }),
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
      const count = resolveSyncWindowCount(readCliOptionValue(["--count", "-n"]));
      output(
        await runDbSync({
          ...(await requireApi(command)),
          command,
          mode: "chat",
          count,
          threadId: chatId,
          progress: createSyncProgressReporter(),
        }),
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
      const { api, profile } = await requireApi(command);
      const threadType = asThreadType(opts.group);
      const textPayload = await buildTextSendPayload({
        message,
        raw: opts.raw,
        threadType,
        threadId,
        listGroupMembers: threadType === ThreadType.Group ? (groupId) => listGroupMentionMembers(api, groupId) : undefined,
      });
      const quote = await resolveSendReplyQuote({
        profile,
        api,
        threadId,
        threadType,
        replyId: opts.replyId,
        replyMessage: opts.replyMessage,
      });
      const payload =
        quote || typeof textPayload !== "string"
          ? {
              ...(typeof textPayload === "string" ? { msg: textPayload } : textPayload),
              ...(quote ? { quote } : {}),
            }
          : textPayload;

      const deliveryPlan = planTextSendPayloadsForDelivery({
        payload: textPayload,
        threadType,
        threadId,
        maxMessageLength: parsePositiveIntFromEnv(
          "OPENZCA_TEXT_MESSAGE_MAX_LENGTH",
          ZALO_TEXT_MESSAGE_MAX_LENGTH,
        ),
        maxRequestParamsLengthEstimate: parsePositiveIntFromEnv(
          "OPENZCA_TEXT_REQUEST_PARAMS_MAX_ESTIMATE",
          ZALO_TEXT_REQUEST_PARAMS_MAX_ESTIMATE,
        ),
      });
      const payloadChunks = deliveryPlan.chunks;
      const sendMessage = retrySendMethod(
        api.sendMessage.bind(api),
        command,
        (_payload, targetThreadId, targetThreadType) => ({
          kind: "msg.send",
          threadId: targetThreadId,
          threadType: targetThreadType === ThreadType.Group ? "group" : "user",
        }),
      );
      const responses: Array<Awaited<ReturnType<typeof api.sendMessage>>> = [];
      const sentPayloads: Array<typeof payload> = [];
      for (let index = 0; index < payloadChunks.length; index += 1) {
        const chunk = payloadChunks[index];
        const chunkPayload =
          quote && index === 0
            ? {
                ...(typeof chunk === "string" ? { msg: chunk } : chunk),
                quote,
              }
            : chunk;
        sentPayloads.push(chunkPayload);
        responses.push(await sendMessage(chunkPayload, threadId, threadType));
      }

      const response =
        responses.length === 1
          ? responses[0]
          : {
              chunked: true,
              chunkCount: responses.length,
              msgId: responses
                .at(-1)
                ?.message?.msgId
                ?.toString(),
              response: responses,
            };

      output(response, false);
      if (await shouldWriteToDb(profile)) {
        scheduleDbWrite(profile, command, "msg.send.db.persist_error", async () => {
          if (payloadChunks.length === 1) {
            await persistOutgoingMessageBestEffort({
              profile,
              api,
              threadId,
              group: opts.group,
              text: message,
              msgType: "text",
              response,
              rawPayload: payload,
            });
            return;
          }

          for (let index = 0; index < payloadChunks.length; index += 1) {
            const chunk = sentPayloads[index];
            const chunkText = typeof chunk === "string" ? chunk : chunk.msg;
            await persistOutgoingMessageBestEffort({
              profile,
              api,
              threadId,
              group: opts.group,
              text: chunkText,
              msgType: "text",
              response: responses[index],
              rawPayload: chunk,
            });
          }
        });
      }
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
        const { api, profile } = await requireApi(command);
        const sendMessage = retrySendMethod(
          api.sendMessage.bind(api),
          command,
          (payload, targetThreadId, targetThreadType) => ({
            kind: "msg.image",
            threadId: targetThreadId,
            threadType: targetThreadType === ThreadType.Group ? "group" : "user",
            attachmentCount:
              payload && typeof payload === "object" && Array.isArray((payload as { attachments?: unknown[] }).attachments)
                ? (payload as { attachments: unknown[] }).attachments.length
                : undefined,
          }),
        );

        const normalizedFile = file ? normalizeMediaInput(file) : undefined;
        const files = [normalizedFile, ...normalizeInputList(opts.url)].filter(Boolean) as string[];
        const urlInputs = files.filter((entry) => isHttpUrl(entry));
        const localInputs = files.filter((entry) => !isHttpUrl(entry));
        writeDebugLine(
          "msg.image.inputs",
          {
            threadId,
            isGroup: Boolean(opts.group),
            localInputs,
            urlInputs,
          },
          command,
        );

        const downloaded = await downloadUrlsToTempFiles(urlInputs);
        try {
          const attachments = [...localInputs, ...downloaded.files];
          if (attachments.length === 0) {
            throw new Error("Provide at least one image file or --url.");
          }
          await assertFilesExist(attachments);

          const response = await sendMessage(
            {
              msg: opts.message ?? "",
              attachments,
            },
            threadId,
            asThreadType(opts.group),
          );

          output(response, false);
          if (await shouldWriteToDb(profile)) {
            scheduleDbWrite(profile, command, "msg.image.db.persist_error", async () => {
              await persistOutgoingMessageBestEffort({
                profile,
                api,
                threadId,
                group: opts.group,
                text: opts.message ?? "",
                msgType: "image",
                response,
                rawPayload: {
                  msg: opts.message ?? "",
                  attachments,
                },
                media: attachments.map((item) => ({
                  mediaKind: "image",
                  mediaPath: isHttpUrl(item) ? undefined : item,
                  mediaUrl: isHttpUrl(item) ? item : undefined,
                })),
              });
            });
          }
        } finally {
          await downloaded.cleanup();
        }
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
        const { api, profile } = await requireApi(command);
        const threadType = asThreadType(opts.group);
        const sendMessage = retrySendMethod(
          api.sendMessage.bind(api),
          command,
          (payload, targetThreadId, targetThreadType) => ({
            kind: "msg.video.fallback",
            threadId: targetThreadId,
            threadType: targetThreadType === ThreadType.Group ? "group" : "user",
            attachmentCount:
              payload && typeof payload === "object" && Array.isArray((payload as { attachments?: unknown[] }).attachments)
                ? (payload as { attachments: unknown[] }).attachments.length
                : undefined,
          }),
        );

        const normalizedFile = file ? normalizeMediaInput(file) : undefined;
        const files = [normalizedFile, ...normalizeInputList(opts.url)].filter(Boolean) as string[];
        const urlInputs = files.filter((entry) => isHttpUrl(entry));
        const localInputs = files.filter((entry) => !isHttpUrl(entry));
        const normalizedThumbnail = opts.thumbnail ? normalizeMediaInput(opts.thumbnail) : undefined;
        const thumbnailUrlInputs =
          normalizedThumbnail && isHttpUrl(normalizedThumbnail) ? [normalizedThumbnail] : [];
        const thumbnailLocalPath =
          normalizedThumbnail && !isHttpUrl(normalizedThumbnail) ? normalizedThumbnail : undefined;
        writeDebugLine(
          "msg.video.inputs",
          {
            threadId,
            isGroup: Boolean(opts.group),
            localInputs,
            urlInputs,
            thumbnail: normalizedThumbnail,
          },
          command,
        );

        const downloaded = await downloadUrlsToTempFiles(urlInputs);
        const downloadedThumbnail = await downloadUrlsToTempFiles(thumbnailUrlInputs);
        try {
          const attachments = [...localInputs, ...downloaded.files];
          if (attachments.length === 0) {
            throw new Error("Provide at least one video file or --url.");
          }
          await assertFilesExist(attachments);
          if (thumbnailLocalPath) {
            await assertFilesExist([thumbnailLocalPath]);
          }

          const enforceSingleOwner = parseBooleanFromEnv("OPENZCA_UPLOAD_ENFORCE_SINGLE_OWNER", true);
          if (enforceSingleOwner) {
            const owner = await readActiveListenerOwner(profile);
            if (owner && owner.pid !== process.pid) {
              throw new Error(
                `Active listener owner detected for profile "${profile}" (pid ${owner.pid}), ` +
                  "but video upload IPC is unavailable. Restart `openzca listen` with latest version " +
                  "or set OPENZCA_UPLOAD_ENFORCE_SINGLE_OWNER=0 to allow fallback listener startup.",
              );
            }
          }

          const ffmpegAvailable = await isFfmpegAvailable();
          const videoPlan = planVideoSendMode({
            files: attachments,
            ffmpegAvailable,
          });

          if (videoPlan.mode === "native") {
            const thumbnailPath = thumbnailLocalPath ?? downloadedThumbnail.files[0];
            try {
              const response = await withUploadListener(api, command, async () =>
                sendNativeVideo({
                  api,
                  threadId,
                  threadType,
                  videoPath: attachments[0],
                  message: opts.message,
                  thumbnailPath,
                }),
              );

              writeDebugLine(
                "msg.video.native.success",
                {
                  threadId,
                  isGroup: Boolean(opts.group),
                  videoPath: attachments[0],
                  thumbnailPath: thumbnailPath ?? null,
                },
                command,
              );
              output(response, false);
              if (await shouldWriteToDb(profile)) {
                scheduleDbWrite(profile, command, "msg.video.db.persist_error", async () => {
                  await persistOutgoingMessageBestEffort({
                    profile,
                    api,
                    threadId,
                    group: opts.group,
                    text: opts.message ?? "",
                    msgType: "video",
                    response,
                    rawPayload: {
                      msg: opts.message ?? "",
                      videoPath: attachments[0],
                      thumbnailPath: thumbnailPath ?? null,
                    },
                    media: [
                      {
                        mediaKind: "video",
                        mediaPath: attachments[0],
                      },
                    ],
                  });
                });
              }
              return;
            } catch (error) {
              writeDebugLine(
                "msg.video.native.failed",
                {
                  threadId,
                  isGroup: Boolean(opts.group),
                  videoPath: attachments[0],
                  thumbnailPath: thumbnailPath ?? null,
                  message: error instanceof Error ? error.message : String(error),
                },
                command,
              );
            }
          } else {
            writeDebugLine(
              "msg.video.native.skipped",
              {
                threadId,
                isGroup: Boolean(opts.group),
                reason: videoPlan.reason,
              },
              command,
            );
          }

          const response = await withUploadListener(api, command, async () =>
            sendMessage(
              {
                msg: opts.message ?? "",
                attachments,
              },
              threadId,
              threadType,
            ),
          );

          output(response, false);
          if (await shouldWriteToDb(profile)) {
            scheduleDbWrite(profile, command, "msg.video.db.persist_error", async () => {
              await persistOutgoingMessageBestEffort({
                profile,
                api,
                threadId,
                group: opts.group,
                text: opts.message ?? "",
                msgType: "video",
                response,
                rawPayload: {
                  msg: opts.message ?? "",
                  attachments,
                },
                media: attachments.map((item) => ({
                  mediaKind: "video",
                  mediaPath: isHttpUrl(item) ? undefined : item,
                  mediaUrl: isHttpUrl(item) ? item : undefined,
                })),
              });
            });
          }
        } finally {
          await downloaded.cleanup();
          await downloadedThumbnail.cleanup();
        }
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
        const { api, profile } = await requireApi(command);
        const type = asThreadType(opts.group);
        const sendVoice = retrySendMethod(
          api.sendVoice.bind(api),
          command,
          (_payload, targetThreadId, targetThreadType) => ({
            kind: "msg.voice",
            threadId: targetThreadId,
            threadType: targetThreadType === ThreadType.Group ? "group" : "user",
          }),
        );

        const normalizedFile = file ? normalizeMediaInput(file) : undefined;
        const files = [normalizedFile, ...normalizeInputList(opts.url)].filter(Boolean) as string[];
        if (files.length === 0) {
          throw new Error("Provide a voice file or --url.");
        }

        const urlInputs = files.filter((entry) => isHttpUrl(entry));
        const localInputs = files.filter((entry) => !isHttpUrl(entry));
        const publishCommand = getVoicePublishCommandFromEnv();
        const ffmpegAvailable =
          localInputs.length > 0 && publishCommand ? await isFfmpegAvailable() : false;
        const usePublishFlow =
          localInputs.length > 0 && Boolean(publishCommand) && ffmpegAvailable;
        writeDebugLine(
          "msg.voice.inputs",
          {
            threadId,
            isGroup: Boolean(opts.group),
            localInputs,
            urlInputs,
            publishConfigured: Boolean(publishCommand),
            ffmpegAvailable: localInputs.length > 0 ? ffmpegAvailable : undefined,
            mode: usePublishFlow ? "publish" : "legacy",
          },
          command,
        );
        await assertFilesExist(localInputs);

        const publishedLocals: Array<{ mediaPath: string; mediaUrl: string }> = [];
        let uploadedLocals: Awaited<ReturnType<API["uploadAttachment"]>> = [];

        if (usePublishFlow) {
          for (const localInput of localInputs) {
            const normalized = await normalizeVoiceForPublish(localInput);
            try {
              const mediaUrl = await publishVoiceFile(publishCommand!, normalized.path);
              publishedLocals.push({
                mediaPath: localInput,
                mediaUrl,
              });
            } finally {
              await normalized.cleanup();
            }
          }
        } else if (localInputs.length > 0) {
          uploadedLocals = await withUploadListener(api, command, async () =>
            api.uploadAttachment(localInputs, threadId, type),
          );
        }

        const pendingPublished = [...publishedLocals];
        const pendingUploaded = [...uploadedLocals];
        const outboundVoices: Array<{
          mediaPath?: string;
          mediaUrl: string;
          rawJson?: string;
        }> = [];

        for (const entry of files) {
          if (isHttpUrl(entry)) {
            outboundVoices.push({
              mediaUrl: entry,
            });
            continue;
          }

          if (usePublishFlow) {
            const nextPublished = pendingPublished.shift();
            if (!nextPublished) {
              throw new Error(`Voice publish flow lost local file mapping for: ${entry}`);
            }
            outboundVoices.push(nextPublished);
            continue;
          }

          const nextUploaded = pendingUploaded.shift();
          if (!nextUploaded) {
            throw new Error(`Voice upload flow lost local file mapping for: ${entry}`);
          }
          if (nextUploaded.fileType === "others" || nextUploaded.fileType === "video") {
            outboundVoices.push({
              mediaPath: entry,
              mediaUrl: nextUploaded.fileUrl,
              rawJson: JSON.stringify(nextUploaded),
            });
          }
        }

        if (outboundVoices.length === 0) {
          throw new Error(
            "No valid voice attachment generated. Use an audio file (e.g. .aac, .mp3, .m4a, .wav, .ogg).",
          );
        }

        const results: unknown[] = [];
        for (const item of outboundVoices) {
          results.push(await sendVoice({ voiceUrl: item.mediaUrl }, threadId, type));
        }

        output(results, false);
        if (await shouldWriteToDb(profile)) {
          scheduleDbWrite(profile, command, "msg.voice.db.persist_error", async () => {
            await persistOutgoingMessageBestEffort({
              profile,
              api,
              threadId,
              group: opts.group,
              msgType: "voice",
              response: results,
              rawPayload: {
                mode: usePublishFlow ? "publish" : "legacy",
                directUrls: urlInputs,
                published: publishedLocals,
                uploaded: uploadedLocals,
              },
              media: outboundVoices.map((item) => ({
                mediaKind: "voice",
                mediaPath: item.mediaPath,
                mediaUrl: item.mediaUrl,
                rawJson: item.rawJson,
              })),
            });
          });
        }
      },
    ),
  );

msg
  .command("sticker <threadId> <stickerId>")
  .option("-g, --group", "Send to group")
  .description("Send a sticker by sticker ID")
  .action(
    wrapAction(
      async (
        threadId: string,
        stickerId: string,
        opts: { group?: boolean },
        command: Command,
      ) => {
        const { api } = await requireApi(command);
        const details = await api.getStickersDetail(Number(stickerId));
        const first = details[0];
        if (!first) {
          throw new Error(`Sticker ${stickerId} not found.`);
        }

        const response = await api.sendSticker(
          {
            id: Number(first.id),
            cateId: Number(first.cateId),
            type: Number(first.type),
          },
          threadId,
          asThreadType(opts.group),
        );
        output(response, false);
      },
    ),
  );

msg
  .command("link <threadId> <url>")
  .option("-g, --group", "Send to group")
  .description("Send link")
  .action(
    wrapAction(async (threadId: string, url: string, opts: { group?: boolean }, command: Command) => {
      const { api, profile } = await requireApi(command);
      const sendLink = retrySendMethod(
        api.sendLink.bind(api),
        command,
        (_payload, targetThreadId, targetThreadType) => ({
          kind: "msg.link",
          threadId: targetThreadId,
          threadType: targetThreadType === ThreadType.Group ? "group" : "user",
        }),
      );
      const response = await sendLink({ link: url }, threadId, asThreadType(opts.group));
      output(response, false);
      if (await shouldWriteToDb(profile)) {
        scheduleDbWrite(profile, command, "msg.link.db.persist_error", async () => {
          await persistOutgoingMessageBestEffort({
            profile,
            api,
            threadId,
            group: opts.group,
            text: url,
            msgType: "link",
            response,
            rawPayload: { link: url },
          });
        });
      }
    }),
  );

msg
  .command("card <threadId> <contactId>")
  .option("-g, --group", "Send to group")
  .description("Send contact card")
  .action(
    wrapAction(
      async (
        threadId: string,
        contactId: string,
        opts: { group?: boolean },
        command: Command,
      ) => {
        const { api } = await requireApi(command);
        const response = await api.sendCard(
          { userId: contactId },
          threadId,
          asThreadType(opts.group),
        );
        output(response, false);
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
        const { api } = await requireApi(command);
        const response = await api.addReaction(parseReaction(reaction), {
          data: {
            msgId,
            cliMsgId,
          },
          threadId,
          type: asThreadType(opts.group),
        });
        output(response, false);
      },
    ),
  );

msg
  .command("typing <threadId>")
  .option("-g, --group", "Typing in group")
  .description("Send typing event")
  .action(
    wrapAction(async (threadId: string, opts: { group?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.sendTypingEvent(
        threadId,
        asThreadType(opts.group),
        DestType.User,
      );
      output(response, false);
    }),
  );

msg
  .command("forward <message> <targets...>")
  .option("-g, --group", "Forward to groups")
  .description("Forward text to multiple targets")
  .action(
    wrapAction(
      async (
        message: string,
        targets: string[],
        opts: { group?: boolean },
        command: Command,
      ) => {
        const { api } = await requireApi(command);
        const response = await api.forwardMessage(
          { message },
          targets,
          asThreadType(opts.group),
        );
        output(response, false);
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
        const { api } = await requireApi(command);
        const response = await api.deleteMessage(
          {
            data: {
              msgId,
              cliMsgId,
              uidFrom,
            },
            threadId,
            type: asThreadType(opts.group),
          },
          Boolean(opts.onlyMe),
        );
        output(response, false);
      },
    ),
  );

msg
  .command("undo <msgId> <cliMsgId> <threadId>")
  .option("-g, --group", "Undo in group")
  .description("Recall your sent message")
  .action(
    wrapAction(
      async (
        msgId: string,
        cliMsgId: string,
        threadId: string,
        opts: { group?: boolean },
        command: Command,
      ) => {
        const { api } = await requireApi(command);
        const response = await api.undo(
          {
            msgId,
            cliMsgId,
          },
          threadId,
          asThreadType(opts.group),
        );
        output(response, false);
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
        const { api } = await requireApi(command);
        const type = asThreadType(opts.group);
        const sendMessage = retrySendMethod(
          api.sendMessage.bind(api),
          command,
          (_payload, targetThreadId, targetThreadType) => ({
            kind: "msg.edit.resend",
            threadId: targetThreadId,
            threadType: targetThreadType === ThreadType.Group ? "group" : "user",
          }),
        );
        const undoResponse = await api.undo(
          {
            msgId,
            cliMsgId,
          },
          threadId,
          type,
        );
        const sendResponse = await sendMessage(message, threadId, type);
        output(
          {
            mode: "undo+send",
            nativeEditSupported: false,
            undo: undoResponse,
            send: sendResponse,
          },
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
        const { api, profile } = await requireApi(command);
        const sendMessage = retrySendMethod(
          api.sendMessage.bind(api),
          command,
          (payload, targetThreadId, targetThreadType) => ({
            kind: "msg.upload",
            threadId: targetThreadId,
            threadType: targetThreadType === ThreadType.Group ? "group" : "user",
            attachmentCount:
              payload && typeof payload === "object" && Array.isArray((payload as { attachments?: unknown[] }).attachments)
                ? (payload as { attachments: unknown[] }).attachments.length
                : undefined,
          }),
        );
        const inputs = normalizeInputList(opts.url);
        const urlInputs = inputs.filter((entry) => isHttpUrl(entry));
        const localInputs = inputs.filter((entry) => !isHttpUrl(entry));

        const [threadId, file] = arg2 ? [arg2, arg1] : [arg1, undefined];
        const threadResolution = await resolveUploadThreadType(
          api,
          profile,
          threadId,
          opts.group,
          command,
        );
        const normalizedFile = file ? normalizeMediaInput(file) : undefined;
        const localFiles = [normalizedFile, ...localInputs].filter(Boolean) as string[];
        writeDebugLine(
          "msg.upload.inputs",
          {
            threadId,
            explicitGroupFlag: Boolean(opts.group),
            isGroup: threadResolution.type === ThreadType.Group,
            threadType: threadResolution.type === ThreadType.Group ? "group" : "user",
            threadTypeReason: threadResolution.reason,
            localFiles,
            urlInputs,
          },
          command,
        );

        const downloaded = await downloadUrlsToTempFiles(urlInputs);
        try {
          const attachments = [...localFiles, ...downloaded.files];
          if (attachments.length === 0) {
            throw new Error(
              "Provide file and threadId (upload <file> <threadId>) or use --url.",
            );
          }
          await assertFilesExist(attachments);

          const ipcResult = await tryUploadViaListenerIpc(
            profile,
            threadId,
            threadResolution.type,
            attachments,
            command,
          );
          if (ipcResult.handled) {
            writeDebugLine(
              "msg.upload.ipc.done",
              {
                threadId,
                threadType: threadResolution.type === ThreadType.Group ? "group" : "user",
              },
              command,
            );
            output(ipcResult.response, false);
            return;
          }

          writeDebugLine(
            "msg.upload.ipc.fallback",
            {
              threadId,
              threadType: threadResolution.type === ThreadType.Group ? "group" : "user",
              reason: ipcResult.reason,
            },
            command,
          );

          const enforceSingleOwner = parseBooleanFromEnv("OPENZCA_UPLOAD_ENFORCE_SINGLE_OWNER", true);
          if (enforceSingleOwner) {
            const owner = await readActiveListenerOwner(profile);
            if (owner && owner.pid !== process.pid) {
              throw new Error(
                `Active listener owner detected for profile "${profile}" (pid ${owner.pid}), ` +
                  "but upload IPC is unavailable. Restart `openzca listen` with latest version " +
                  "or set OPENZCA_UPLOAD_ENFORCE_SINGLE_OWNER=0 to allow fallback listener startup.",
              );
            }
          }

          const response = await withUploadListener(api, command, async () =>
            sendMessage(
              {
                msg: "",
                attachments,
              },
              threadId,
              threadResolution.type,
            ),
          );
          output(response, false);
        } finally {
          await downloaded.cleanup();
        }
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
        const { api, profile } = await requireApi(command);
        const parsedCount = Number(opts.count);
        const count = Number.isFinite(parsedCount)
          ? Math.min(Math.max(Math.trunc(parsedCount), 1), 200)
          : 20;

        const threadType = opts.group ? ThreadType.Group : ThreadType.User;
        const source = (opts.source ?? "live").trim().toLowerCase();
        if (!["live", "db", "auto"].includes(source)) {
          throw new Error("--source must be one of: live, db, auto");
        }

        let rows =
          source === "db" || source === "auto"
            ? await listRecentMessages({
                profile,
                threadId,
                threadType: opts.group ? "group" : "user",
                count,
              })
            : [];

        if (source === "live" || (source === "auto" && rows.length === 0)) {
          const messages = opts.group
            ? await fetchRecentGroupMessagesViaApi(api, threadId, count)
            : await fetchRecentUserMessagesViaListener(
                api,
                threadId,
                count,
              );
          rows = messages.map((message) => ({
            msgId: message.data.msgId,
            cliMsgId: message.data.cliMsgId,
            threadId: message.threadId || threadId,
            threadType: message.type === ThreadType.Group ? "group" : "user",
            senderId: message.data.uidFrom,
            senderName: message.data.dName ?? "",
            ts: message.data.ts,
            msgType: message.data.msgType,
            undo: {
              msgId: message.data.msgId,
              cliMsgId: message.data.cliMsgId,
              threadId: message.threadId || threadId,
              group: message.type === ThreadType.Group,
            },
            content:
              typeof message.data.content === "string"
                ? message.data.content
                : JSON.stringify(message.data.content),
          }));
        }

        if (opts.json) {
          output(
            {
              threadId,
              threadType: threadType === ThreadType.Group ? "group" : "user",
              count: rows.length,
              messages: rows,
            },
            true,
          );
          return;
        }

        output(rows, false);
      },
    ),
  );

msg
  .command("pin <threadId>")
  .option("-g, --group", "Pin group conversation")
  .description("Pin conversation")
  .action(
    wrapAction(async (threadId: string, opts: { group?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      const type = asThreadType(opts.group);
      const response = await api.setPinnedConversations(true, threadId, type);
      output(
        {
          threadId,
          threadType: type === ThreadType.Group ? "group" : "user",
          pinned: true,
          response,
        },
        false,
      );
    }),
  );

msg
  .command("unpin <threadId>")
  .option("-g, --group", "Unpin group conversation")
  .description("Unpin conversation")
  .action(
    wrapAction(async (threadId: string, opts: { group?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      const type = asThreadType(opts.group);
      const response = await api.setPinnedConversations(false, threadId, type);
      output(
        {
          threadId,
          threadType: type === ThreadType.Group ? "group" : "user",
          pinned: false,
          response,
        },
        false,
      );
    }),
  );

msg
  .command("list-pins")
  .option("-j, --json", "JSON output")
  .description("List pinned conversations")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.getPinConversations();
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
      const { api } = await requireApi(command);
      const response = await api.getUserInfo(userId);
      if (opts.json) {
        output(response, true);
        return;
      }

      const profiles = (response.changed_profiles ?? {}) as Record<string, Record<string, unknown>>;
      const matchedProfile =
        profiles[userId] ??
        profiles[`${userId}_0`] ??
        Object.values(profiles)[0] ??
        null;

      output(
        {
          userId,
          found: Boolean(matchedProfile),
          profile: matchedProfile,
        },
        false,
      );
    }),
  );

const group = program.command("group").description("Group management");

group
  .command("list")
  .option("-j, --json", "JSON output")
  .description("List groups")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      const groups = await buildGroupsDetailed(api);

      if (opts.json) {
        output(groups, true);
        return;
      }

      output(
        groups.map((item) => ({
          groupId: item.groupId,
          name: item.name,
          totalMember: item.totalMember,
          type: item.type,
        })),
      );
    }),
  );

group
  .command("info <groupId>")
  .description("Get group info")
  .action(
    wrapAction(async (groupId: string, command: Command) => {
      const { api } = await requireApi(command);
      const data = await api.getGroupInfo(groupId);
      output(data.gridInfoMap[groupId], false);
    }),
  );

group
  .command("members <groupId>")
  .option("-j, --json", "JSON output")
  .description("List group members")
  .action(
    wrapAction(async (groupId: string, opts: { json?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      const rows = await listGroupMemberRows(api, groupId);

      if (opts.json) {
        output(rows, true);
        return;
      }

      output(rows, false);
    }),
  );

group
  .command("create <name> <members...>")
  .description("Create new group")
  .action(
    wrapAction(async (name: string, members: string[], command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.createGroup({
        name,
        members,
      });
      output(response, false);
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
      async (
        groupId: string,
        opts: {
          question?: string;
          option?: string[];
          multi?: boolean;
          allowAddOption?: boolean;
          hideVotePreview?: boolean;
          anonymous?: boolean;
          expireMs?: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        const pollOptions = buildCreatePollOptions(opts);
        const { api } = await requireApi(command);
        output(await api.createPoll(pollOptions, groupId), shouldOutputJson(opts));
      },
    ),
  );

groupPoll
  .command("detail <pollId>")
  .option("-j, --json", "JSON output")
  .description("Get poll detail")
  .action(
    wrapAction(async (pollId: string, opts: { json?: boolean }, command: Command) => {
      const normalizedPollId = parsePollId(pollId);
      const { api } = await requireApi(command);
      output(await api.getPollDetail(normalizedPollId), shouldOutputJson(opts));
    }),
  );

groupPoll
  .command("vote <pollId>")
  .requiredOption("-o, --option <id>", "Poll option id (repeatable)", collectValues, [] as string[])
  .option("-j, --json", "JSON output")
  .description("Vote on a group poll")
  .action(
    wrapAction(
      async (
        pollId: string,
        opts: { option?: string[]; json?: boolean },
        command: Command,
      ) => {
        const normalizedPollId = parsePollId(pollId);
        const optionIds = parsePollOptionIds(opts.option);
        const { api } = await requireApi(command);
        const response = await api.votePoll(
          normalizedPollId,
          optionIds.length === 1 ? optionIds[0] : optionIds,
        );
        output(response, shouldOutputJson(opts));
      },
    ),
  );

groupPoll
  .command("lock <pollId>")
  .option("-j, --json", "JSON output")
  .description("Close a poll")
  .action(
    wrapAction(async (pollId: string, opts: { json?: boolean }, command: Command) => {
      const normalizedPollId = parsePollId(pollId);
      const { api } = await requireApi(command);
      output(await api.lockPoll(normalizedPollId), shouldOutputJson(opts));
    }),
  );

groupPoll
  .command("share <pollId>")
  .option("-j, --json", "JSON output")
  .description("Share a poll")
  .action(
    wrapAction(async (pollId: string, opts: { json?: boolean }, command: Command) => {
      const normalizedPollId = parsePollId(pollId);
      const { api } = await requireApi(command);
      output(await api.sharePoll(normalizedPollId), shouldOutputJson(opts));
    }),
  );

group
  .command("rename <groupId> <name>")
  .description("Rename group")
  .action(
    wrapAction(async (groupId: string, name: string, command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.changeGroupName(name, groupId);
      output(response, false);
    }),
  );

group
  .command("avatar <groupId> <file>")
  .description("Change group avatar")
  .action(
    wrapAction(async (groupId: string, file: string, command: Command) => {
      const { api } = await requireApi(command);
      const normalizedFile = normalizeMediaInput(file);
      await assertFilesExist([normalizedFile]);
      const response = await api.changeGroupAvatar(normalizedFile, groupId);
      output(response, false);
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
      async (
        groupId: string,
        opts: {
          lockName?: boolean;
          unlockName?: boolean;
          signAdmin?: boolean;
          noSignAdmin?: boolean;
        },
        command: Command,
      ) => {
        if (
          !opts.lockName &&
          !opts.unlockName &&
          !opts.signAdmin &&
          !opts.noSignAdmin
        ) {
          throw new Error("Provide at least one setting option.");
        }

        const { api } = await requireApi(command);
        const current = (await api.getGroupInfo(groupId)).gridInfoMap[groupId]?.setting;
        if (!current) {
          throw new Error(`Group not found: ${groupId}`);
        }

        const payload = {
          blockName: Boolean(current.blockName),
          signAdminMsg: Boolean(current.signAdminMsg),
          setTopicOnly: Boolean(current.setTopicOnly),
          enableMsgHistory: Boolean(current.enableMsgHistory),
          joinAppr: Boolean(current.joinAppr),
          lockCreatePost: Boolean(current.lockCreatePost),
          lockCreatePoll: Boolean(current.lockCreatePoll),
          lockSendMsg: Boolean(current.lockSendMsg),
          lockViewMember: Boolean(current.lockViewMember),
        };

        if (opts.lockName) payload.blockName = true;
        if (opts.unlockName) payload.blockName = false;
        if (opts.signAdmin) payload.signAdminMsg = true;
        if (opts.noSignAdmin) payload.signAdminMsg = false;

        const response = await api.updateGroupSettings(payload, groupId);
        output(response, false);
      },
    ),
  );

group
  .command("add <groupId> <userIds...>")
  .description("Add users to group")
  .action(
    wrapAction(async (groupId: string, userIds: string[], command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.addUserToGroup(userIds, groupId);
      output(response, false);
    }),
  );

group
  .command("remove <groupId> <userIds...>")
  .description("Remove users from group")
  .action(
    wrapAction(async (groupId: string, userIds: string[], command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.removeUserFromGroup(userIds, groupId);
      output(response, false);
    }),
  );

group
  .command("add-deputy <groupId> <userId>")
  .description("Promote deputy")
  .action(
    wrapAction(async (groupId: string, userId: string, command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.addGroupDeputy(userId, groupId);
      output(response, false);
    }),
  );

group
  .command("remove-deputy <groupId> <userId>")
  .description("Demote deputy")
  .action(
    wrapAction(async (groupId: string, userId: string, command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.removeGroupDeputy(userId, groupId);
      output(response, false);
    }),
  );

group
  .command("transfer <groupId> <newOwnerId>")
  .description("Transfer ownership")
  .action(
    wrapAction(async (groupId: string, newOwnerId: string, command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.changeGroupOwner(newOwnerId, groupId);
      output(response, false);
    }),
  );

group
  .command("block <groupId> <userId>")
  .description("Block member")
  .action(
    wrapAction(async (groupId: string, userId: string, command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.addGroupBlockedMember(userId, groupId);
      output(response, false);
    }),
  );

group
  .command("unblock <groupId> <userId>")
  .description("Unblock member")
  .action(
    wrapAction(async (groupId: string, userId: string, command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.removeGroupBlockedMember(userId, groupId);
      output(response, false);
    }),
  );

group
  .command("blocked <groupId>")
  .description("List blocked members")
  .action(
    wrapAction(async (groupId: string, command: Command) => {
      const { api } = await requireApi(command);
      const response = await api.getGroupBlockedMember({}, groupId);
      output(response.blocked_members, false);
    }),
  );

group
  .command("enable-link <groupId>")
  .description("Enable invite link")
  .action(
    wrapAction(async (groupId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.enableGroupLink(groupId), false);
    }),
  );

group
  .command("disable-link <groupId>")
  .description("Disable invite link")
  .action(
    wrapAction(async (groupId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.disableGroupLink(groupId), false);
    }),
  );

group
  .command("link-detail <groupId>")
  .description("Get invite link detail")
  .action(
    wrapAction(async (groupId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.getGroupLinkDetail(groupId), false);
    }),
  );

group
  .command("join-link <linkId>")
  .description("Join by invite link")
  .action(
    wrapAction(async (linkId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.joinGroupLink(linkId), false);
    }),
  );

group
  .command("pending <groupId>")
  .description("List pending member requests")
  .action(
    wrapAction(async (groupId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.getPendingGroupMembers(groupId), false);
    }),
  );

group
  .command("review <groupId> <userId> <action>")
  .description("Approve or deny pending request")
  .action(
    wrapAction(
      async (
        groupId: string,
        userId: string,
        action: string,
        command: Command,
      ) => {
        const normalized = action.trim().toLowerCase();
        if (!["approve", "deny"].includes(normalized)) {
          throw new Error('Action must be "approve" or "deny".');
        }

        const { api } = await requireApi(command);
        const result = await api.reviewPendingMemberRequest(
          {
            members: userId,
            isApprove: normalized === "approve",
          },
          groupId,
        );

        const status = result[userId];
        if (status === ReviewPendingMemberRequestStatus.SUCCESS) {
          console.log(`${normalized} success for user ${userId}`);
        } else {
          output(result, false);
        }
      },
    ),
  );

group
  .command("leave <groupId>")
  .description("Leave group")
  .action(
    wrapAction(async (groupId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.leaveGroup(groupId), false);
    }),
  );

group
  .command("disperse <groupId>")
  .description("Disperse group")
  .action(
    wrapAction(async (groupId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.disperseGroup(groupId), false);
    }),
  );

const friend = program.command("friend").description("Friend management");

friend
  .command("list")
  .option("-j, --json", "JSON output")
  .description("List all friends")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      const friends = await api.getAllFriends();
      if (opts.json) {
        output(friends, true);
        return;
      }

      output(
        friends.map((item) => ({
          userId: item.userId,
          displayName: item.displayName,
          username: item.username,
          phone: item.phoneNumber,
        })),
      );
    }),
  );

friend
  .command("find <query>")
  .option("-j, --json", "JSON output")
  .description("Find user by phone/username/name")
  .action(
    wrapAction(async (query: string, opts: { json?: boolean }, command: Command) => {
      const { profile, api } = await requireApi(command);
      let result: unknown;

      if (/^\d+$/.test(query.replace(/^\+/, ""))) {
        result = await api.findUser(query);
      } else {
        try {
          const withUsernameSearch = api as unknown as {
            findUserByUsername: (value: string) => Promise<unknown>;
          };
          result = await withUsernameSearch.findUserByUsername(query);
        } catch {
          const cache = await readCache(profile);
          const lowered = query.toLowerCase();
          const friends = cache.friends as Array<Record<string, string>>;
          const matched = friends.filter((item) =>
            [
              item.displayName,
              item.zaloName,
              item.username,
              item.userId,
              item.phoneNumber,
            ]
              .filter(Boolean)
              .some((value) => String(value).toLowerCase().includes(lowered)),
          );
          result = matched;
        }
      }

      const rows = normalizeFriendLookupRows(result);
      const shouldJson = Boolean(opts.json) || !process.stdout.isTTY;

      if (shouldJson) {
        output(rows, true);
        return;
      }

      if (rows.length > 0) {
        output(rows, false);
        return;
      }

      output(result, false);
    }),
  );

friend
  .command("online")
  .option("-j, --json", "JSON output")
  .description("List online friends")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      try {
        const data = await api.getFriendOnlines();
        output(data.onlines, Boolean(opts.json));
      } catch (error) {
        // zca-js may throw JSON parse error for unexpected status payloads.
        // Fallback to active flags from friend list to keep command usable.
        const friends = await api.getAllFriends();
        const fallback = friends
          .filter(
            (friendItem) =>
              Number(friendItem.isActive) === 1 ||
              Number(friendItem.isActiveWeb) === 1 ||
              Number(friendItem.isActivePC) === 1,
          )
          .map((friendItem) => ({
            userId: friendItem.userId,
            status: "online",
            displayName: friendItem.displayName,
            source: "fallback_active_flags",
          }));

        console.error(
          `Warning: friend online fallback used (${error instanceof Error ? error.message : String(error)})`,
        );
        output(fallback, Boolean(opts.json));
      }
    }),
  );

friend
  .command("recommendations")
  .option("-j, --json", "JSON output")
  .description("Get recommendations")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      const data = await api.getFriendRecommendations();
      output(data.recommItems, Boolean(opts.json));
    }),
  );

friend
  .command("add <userId>")
  .option("-m, --message <message>", "Request message", "Hello!")
  .description("Send friend request")
  .action(
    wrapAction(
      async (
        userId: string,
        opts: { message: string },
        command: Command,
      ) => {
        const { api } = await requireApi(command);
        output(await api.sendFriendRequest(opts.message, userId), false);
      },
    ),
  );

friend
  .command("accept <userId>")
  .description("Accept friend request")
  .action(
    wrapAction(async (userId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.acceptFriendRequest(userId), false);
    }),
  );

friend
  .command("reject <userId>")
  .description("Reject friend request")
  .action(
    wrapAction(async (userId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.rejectFriendRequest(userId), false);
    }),
  );

friend
  .command("cancel <userId>")
  .description("Cancel sent friend request")
  .action(
    wrapAction(async (userId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.undoFriendRequest(userId), false);
    }),
  );

friend
  .command("sent")
  .option("-j, --json", "JSON output")
  .description("List sent requests")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.getSentFriendRequest(), Boolean(opts.json));
    }),
  );

friend
  .command("request-status <userId>")
  .description("Request status for user")
  .action(
    wrapAction(async (userId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.getFriendRequestStatus(userId), false);
    }),
  );

friend
  .command("remove <userId>")
  .description("Remove friend")
  .action(
    wrapAction(async (userId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.removeFriend(userId), false);
    }),
  );

friend
  .command("alias <userId> <alias>")
  .description("Set friend alias")
  .action(
    wrapAction(async (userId: string, alias: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.changeFriendAlias(alias, userId), false);
    }),
  );

friend
  .command("remove-alias <userId>")
  .description("Remove friend alias")
  .action(
    wrapAction(async (userId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.removeFriendAlias(userId), false);
    }),
  );

friend
  .command("aliases")
  .option("-j, --json", "JSON output")
  .description("List aliases")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.getAliasList(), Boolean(opts.json));
    }),
  );

friend
  .command("block <userId>")
  .description("Block user")
  .action(
    wrapAction(async (userId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.blockUser(userId), false);
    }),
  );

friend
  .command("unblock <userId>")
  .description("Unblock user")
  .action(
    wrapAction(async (userId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.unblockUser(userId), false);
    }),
  );

friend
  .command("block-feed <userId>")
  .description("Block viewing your feed")
  .action(
    wrapAction(async (userId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.blockViewFeed(true, userId), false);
    }),
  );

friend
  .command("unblock-feed <userId>")
  .description("Unblock viewing your feed")
  .action(
    wrapAction(async (userId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.blockViewFeed(false, userId), false);
    }),
  );

friend
  .command("boards <conversationId>")
  .option("-j, --json", "JSON output")
  .description("Get boards in conversation")
  .action(
    wrapAction(async (conversationId: string, opts: { json?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.getFriendBoardList(conversationId), Boolean(opts.json));
    }),
  );

const stickerCmd = program.command("sticker").description("Sticker lookup (send with msg sticker)");

async function stickerSummaries(api: API, ids: number[]): Promise<StickerSummaryOut[]> {
  if (ids.length === 0) return [];
  const details = await api.getStickersDetail(ids);
  const byId = new Map<number, StickerSummaryOut>();
  for (const detail of details ?? []) {
    const summary = stickerSummary(detail);
    if (summary) byId.set(summary.id, summary);
  }
  return ids.map((id) => byId.get(id)).filter((s): s is StickerSummaryOut => Boolean(s));
}

type StickerSummaryOut = NonNullable<ReturnType<typeof stickerSummary>>;

stickerCmd
  .command("search <keyword>")
  .option("-n, --limit <n>", "Maximum stickers (1-100, default 40)")
  .option("-j, --json", "JSON output")
  .description("Search stickers by keyword: id, cateId, type and image urls")
  .action(
    wrapAction(
      async (keyword: string, opts: { limit?: string; json?: boolean }, command: Command) => {
        const limit = Math.min(100, Math.max(1, Number.parseInt(opts.limit ?? "40", 10) || 40));
        const text = keyword.trim();
        if (!text) throw new Error("Keyword is required.");
        const { api } = await requireApi(command);
        let ids: number[] = [];
        try {
          ids = stickerIdsOf(await api.searchSticker(text, limit));
        } catch (error) {
          writeDebugLine("sticker.search.fallback", { error: String(error) }, command);
        }
        if (ids.length === 0) {
          ids = stickerIdsOf(await api.getStickers(text));
        }
        const result = await stickerSummaries(api, ids.slice(0, limit));
        output(result, Boolean(opts.json));
      },
    ),
  );

stickerCmd
  .command("detail <stickerIds...>")
  .option("-j, --json", "JSON output")
  .description("Sticker details by id: cateId, type and image urls")
  .action(
    wrapAction(async (stickerIds: string[], opts: { json?: boolean }, command: Command) => {
      const ids = stickerIdsOf(stickerIds).slice(0, 100);
      if (ids.length === 0) throw new Error("At least one sticker id is required.");
      const { api } = await requireApi(command);
      output(await stickerSummaries(api, ids), Boolean(opts.json));
    }),
  );

const me = program.command("me").description("Profile/account commands");

me
  .command("info")
  .option("-j, --json", "JSON output")
  .description("Get account info")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      const outputValue = normalizeMeInfoOutput(await api.fetchAccountInfo());
      if (opts.json) {
        output(outputValue, true);
        return;
      }
      output(outputValue, false);
    }),
  );

me
  .command("id")
  .description("Get own user ID")
  .action(
    wrapAction(async (command: Command) => {
      const { api } = await requireApi(command);
      console.log(api.getOwnId());
    }),
  );

me
  .command("update")
  .option("--name <name>", "Display name")
  .option("--gender <gender>", "male|female")
  .option("--birthday <date>", "YYYY-MM-DD")
  .description("Update profile")
  .action(
    wrapAction(
      async (
        opts: { name?: string; gender?: string; birthday?: string },
        command: Command,
      ) => {
        if (!opts.name && !opts.gender && !opts.birthday) {
          throw new Error("Provide at least one of --name, --gender, --birthday");
        }

        const { api } = await requireApi(command);
        const currentInfo = normalizeAccountInfo(await api.fetchAccountInfo());
        const current = currentInfo.profile;
        const currentSdob = String(current.sdob ?? "");
        const currentDob = Number(current.dob ?? 0);

        let dob = opts.birthday;
        if (!dob) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(currentSdob)) {
            dob = currentSdob;
          } else if (currentDob && Number.isFinite(currentDob)) {
            const ms = currentDob > 10_000_000_000 ? currentDob : currentDob * 1000;
            dob = formatDateOnly(new Date(ms));
          } else {
            dob = "1970-01-01";
          }
        }

        let gender =
          Number(current.gender) === Gender.Female ? Gender.Female : Gender.Male;
        if (opts.gender) {
          const normalized = opts.gender.trim().toLowerCase();
          if (normalized === "male") gender = Gender.Male;
          else if (normalized === "female") gender = Gender.Female;
          else throw new Error('Gender must be "male" or "female"');
        }

        const name =
          opts.name ??
          String(
            current.displayName ?? current.zaloName ?? current.username ?? currentInfo.displayName,
          );

        const response = await api.updateProfile({
          profile: {
            name,
            dob: dob as `${string}-${string}-${string}`,
            gender,
          },
        });
        output(response, false);
      },
    ),
  );

me
  .command("avatar <file>")
  .description("Change profile avatar")
  .action(
    wrapAction(async (file: string, command: Command) => {
      const { api } = await requireApi(command);
      const normalizedFile = normalizeMediaInput(file);
      await assertFilesExist([normalizedFile]);
      output(await api.changeAccountAvatar(normalizedFile), false);
    }),
  );

me
  .command("avatars")
  .option("-j, --json", "JSON output")
  .description("List avatars")
  .action(
    wrapAction(async (opts: { json?: boolean }, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.getAvatarList(), Boolean(opts.json));
    }),
  );

me
  .command("delete-avatar <id>")
  .description("Delete avatar")
  .action(
    wrapAction(async (id: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.deleteAvatar(id), false);
    }),
  );

me
  .command("reuse-avatar <id>")
  .description("Reuse previous avatar")
  .action(
    wrapAction(async (id: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.reuseAvatar(id), false);
    }),
  );

me
  .command("status <status>")
  .description("Set online status (online|offline)")
  .action(
    wrapAction(async (status: string, command: Command) => {
      const normalized = status.trim().toLowerCase();
      if (!["online", "offline"].includes(normalized)) {
        throw new Error('Status must be "online" or "offline"');
      }

      const { api } = await requireApi(command);
      output(await api.updateActiveStatus(normalized === "online"), false);
    }),
  );

me
  .command("last-online <userId>")
  .description("Get last online of a user")
  .action(
    wrapAction(async (userId: string, command: Command) => {
      const { api } = await requireApi(command);
      output(await api.lastOnline(userId), false);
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

program.parseAsync(normalizeCommandAliases(process.argv));
