import { isSemver } from "../shared/version.js";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { AccountService } from "../accounts/accountService.js";
import { AccountRepository } from "../accounts/accountRepository.js";
import { AuthService } from "../auth/authService.js";
import { InMemoryLoginRateLimiter } from "../auth/rateLimiter.js";
import { SessionRepository } from "../auth/sessionRepository.js";
import { SessionService } from "../auth/sessionService.js";
import { bootstrapAdmin } from "../bootstrap/bootstrapAdmin.js";
import { loadBotCatalog, type BotCatalog } from "../bots/botCatalog.js";
import { assertServerConfigPaths, type ServerConfig } from "../config/config.js";
import { resolveServerLayout, type ServerLayout } from "../shared/serverPackageLayout.js";
import { isServerUpdateBlocked } from "../update/serverUpdate.js";
import { FriendService } from "../friends/friendService.js";
import { FriendStore } from "../friends/friendStore.js";
import { GameServerShutdownRetryError, MatchExecutor } from "../game/matchExecutor.js";
import { delay } from "../shared/async.js";
import { MatchDemoLifecycle, probeDemoRoot, probeDemoOwner } from "../game/matchDemoLifecycle.js";
import { readGet5DemoEvidence } from "../game/get5MatchResult.js";
import { SevenZipTarXzCodec } from "../archive/tarXzCodec.js";
import { loadRunCsgoSource } from "../game/runCsgoAssets.js";
import { publishMysqlPreinitScripts } from "../game/mysqlPreinitScripts.js";
import { LinuxGameServerLauncher } from "../game/linuxGameServerLauncher.js";
import { MysqlDatabaseBackup } from "../game/mysqlDatabaseBackup.js";
import { prepareSourceModForServerStartup } from "../game/sourceModStartup.js";
import { MatchmakingService, type ServiceShutdownSummary } from "../matchmaking/matchmakingService.js";
import { MatchmakingStore } from "../matchmaking/matchmakingStore.js";
import { PresenceService } from "../presence/presenceService.js";
import { ServerSteamPersonaDirectory } from "../profiles/serverSteamPersonaDirectory.js";
import { RankmeScoreStore, type RankmeScoreReader } from "../rankme/rankmeScoreStore.js";
import { RealtimeEventBus } from "../realtime/eventBus.js";
import { MatchRecordStore } from "../records/matchRecordStore.js";
import { PlayerMatchPolicyStore } from "../matchmaking/playerMatchPolicyStore.js";
import { openCompetDatabase } from "../storage/competDatabase.js";
import {
  createMatchRetentionBackupGate, deleteRetentionBatch, isFatalMatchRetentionError,
  readRetentionPage, readRetentionUpperBound,
} from "../storage/matchRetention.js";
import { ensureServerCertificate } from "../tls/certificateService.js";
import { writeActivityLog } from "./activityLogger.js";
import { createServer } from "./createServer.js";
import { createOfflineCleanupScheduler } from "./offlineCleanup.js";

export interface Runtime {
  app: Awaited<ReturnType<typeof createServer>>;
  close(reason: string): Promise<ServiceShutdownSummary>;
  /** First startup recovery attempt; failures remain observable while background retries continue. */
  recovery: Promise<void>;
  retentionFailure: Promise<never>;
  accounts: AccountService;
  sessions: SessionService;
  auth: AuthService;
  friends: FriendService;
  matchmaking: MatchmakingService;
  events: RealtimeEventBus;
  records: MatchRecordStore;
}

const DEFAULT_OFFLINE_CLEANUP_GRACE_MS = 15_000;

async function retryGameServerShutdown<T>(shutdown: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await shutdown();
    } catch (error) {
      if (!(error instanceof GameServerShutdownRetryError) || isFatalMatchRetentionError(error)) throw error;
      if (attempt === 1) console.error("Waiting to finish game server shutdown", error);
      await delay(1000);
    }
  }
}

export async function createRuntime(config: ServerConfig, layout?: ServerLayout): Promise<Runtime> {
  if (!isSemver(config.requiredClientVersion)) throw new Error("Invalid requiredClientVersion");
  if (layout) assertServerConfigPaths(config, layout);
  await prepareSourceModForServerStartup(config.gameServer.serverRoot);
  const runtimeEntry = path.resolve(process.argv[1] ?? "src/main.ts");
  const packaged = layout !== undefined || (path.basename(runtimeEntry) === "main.cjs" && path.basename(path.dirname(runtimeEntry)) === "dist");
  const assetAppRoot = layout?.appRoot ?? (packaged ? path.dirname(path.dirname(runtimeEntry)) : process.cwd());
  const scripts = await publishMysqlPreinitScripts({
    sourceRoot: path.join(assetAppRoot, packaged ? "mysql_preinit" : "src/mysql_preinit"),
    serverRoot: config.gameServer.serverRoot,
  });
  if (scripts.preserved.length) {
    process.stderr.write(`MySQL preinitialization scripts preserved: ${scripts.preserved.join(", ")}; review and replace them manually if needed\n`);
  }
  const recordsDir = path.join(config.dataDir, "records");
  await mkdir(recordsDir, { recursive: true });
  const database = await openCompetDatabase(recordsDir, {
    maintenance: {
      now: new Date().toISOString(),
      retentionDays: 30,
      maxDeleteRows: 5000,
    },
  });

  let demos: MatchDemoLifecycle | undefined;
  let stopMatchmaking: (() => Promise<void>) | undefined;
  try {
    const ensureRetentionBackup = createMatchRetentionBackupGate(database, path.join(recordsDir, "sqlite-backups"));
    let onRetentionFatal!: (error: unknown) => void;
    const retentionFailure = new Promise<never>((_, reject) => { onRetentionFatal = reject; });
    void retentionFailure.catch(() => undefined);
    const certificate = await ensureServerCertificate(path.join(config.dataDir, "certs"));
    const accounts = new AccountService(new AccountRepository(database));
    const sessions = new SessionService(
      new SessionRepository(database),
      config.tokenTtlMinutes,
    );

    await sessions.revokePlayerSessions();
    await bootstrapAdmin(accounts, path.join(config.dataDir, "bootstrap-admin.json"));

    const records = new MatchRecordStore(recordsDir, database);
    const databaseBackup = new MysqlDatabaseBackup({
      serverRoot: config.gameServer.serverRoot,
      backupDir: path.join(recordsDir, "mysql-backups"),
    });
    const rankme: RankmeScoreReader = await RankmeScoreStore.create(config.gameServer.serverRoot) ?? {
      getScoreBySteam64: async () => null,
      lookupScoreBySteam64: async () => ({ status: "unavailable" as const }),
      lookupStandingBySteam64: async () => ({ status: "unavailable" as const }),
      lookupStandingByBotName: async () => ({ status: "unavailable" as const }),
    };
    const events = new RealtimeEventBus();
    const presence = new PresenceService();
    for (const [accountId, lastSeenAt] of await sessions.listLatestLastSeenByAccount()) {
      presence.seedLastSeen(accountId, lastSeenAt);
    }
    const friends = new FriendService({
      store: new FriendStore(database),
      accounts,
      presence,
      events,
      rankme,
    });
    const steamPersonas = await ServerSteamPersonaDirectory.create({
      baseUrl: config.profileBaseUrl,
      seedPath: path.join(layout?.installRoot ?? process.cwd(), "runtime", "profiles", "human-index.json"),
      cachePath: path.join(recordsDir, "profiles", "human-index.json"),
      onLog: (message) => writeActivityLog({ source: "server", level: "info", message: `Steam profile directory: ${message}` }),
    });
    const gameStdoutHandler = (chunk: string) => {
      process.stdout.write(chunk);
    };
    let matchmaking: MatchmakingService | undefined;
    const demoServerRoot = path.resolve(config.gameServer.serverRoot);
    const compressor = path.join(assetAppRoot, packaged ? "runtime/7z/7zr" : ".local-tools/7zr");
    demos = new MatchDemoLifecycle({
      serverRoot: demoServerRoot, jobDirectory: path.resolve(recordsDir, "demo-jobs"),
      codec: new SevenZipTarXzCodec(compressor, { processTimeoutMs: 900000 }),
      readEvidence: id => readGet5DemoEvidence(demoServerRoot, id, new Date().toISOString()),
      probePrepared: () => probeDemoRoot(demoServerRoot, config.gameServer.portRange.start),
      probeOwner: probeDemoOwner,
      onError: (id, error) => process.stderr.write("Demo lifecycle " + id + ": " + (error instanceof Error ? error.message : String(error)) + "\n"),
    });
    const matchmakingStore = await MatchmakingStore.create(path.join(recordsDir, "matchmaking"));
    const executor = new MatchExecutor({
      demos,
      assets: () => loadRunCsgoSource({ appRoot: assetAppRoot, ...(layout ? { layout } : {}),
        ...(packaged ? {} : { developmentRoot: path.join(assetAppRoot, "src/run_csgo") }) }),
      launcher: new LinuxGameServerLauncher({ onStdout: gameStdoutHandler }),
      records,
      config: config.gameServer,
      onServerExit: async (matchId, report, attempt) => {
        await matchmaking?.completeMatchFromServerExit(matchId, report, attempt);
      },
      shouldReadServerExitResult: (matchId) => matchmaking?.acceptsServerExitResults(matchId) ?? true,
      onServerExitReportPending: (matchId, retry, attempt) => matchmaking?.scheduleServerExitReportAssemblyRetry(matchId, retry, attempt),
      onGameServerPresence: (matchId, steam64s, attempt) => matchmaking?.updateGameServerPresence(matchId, steam64s, attempt),
    });
    const botCatalog = await loadRuntimeBotCatalog(config.gameServer.serverRoot);
    const matchmakingService = new MatchmakingService({
      playerPolicies: new PlayerMatchPolicyStore(database),
      hasPendingDemoJobs: async () => (await demos!.pendingMatchIds()).length > 0,
      retention: {
        pendingDemoKeys: () => demos!.pendingMatchIds(),
        deleteBatch: (keys, protectedIds, reportIssue) => deleteRetentionBatch(database, keys, protectedIds, reportIssue),
        schedule: {
          ensureBackup: ensureRetentionBackup,
          readUpperBound: kind => readRetentionUpperBound(database, kind),
          readPage: (kind, after, limit, through) => readRetentionPage(database, kind, after, limit, through),
          onFatal: onRetentionFatal,
        },
      },
      store: matchmakingStore,
      accounts,
      friends,
      botCatalog,
      executor,
      databaseBackup,
      records,
      rankme,
      events,
      steamPersonas,
      presence,
      isServerUpdateBlocked: async () => {
        const updateLayout = layout ?? (packaged
          ? resolveServerLayout({ platform: "linux-x64", installRoot: assetAppRoot }) : undefined);
        return updateLayout ? isServerUpdateBlocked(updateLayout, config) : true;
      },
    });
    matchmaking = matchmakingService;
    stopMatchmaking = () => matchmakingService.stopBackgroundTasks();
    const offlineCleanupScheduler = createOfflineCleanupScheduler({
      presence,
      matchmaking: {
        isMatchmakingParticipant: (accountId) => matchmakingService.isMatchmakingParticipant(accountId),
        handleAccountOffline: (accountId, shouldContinue) => (
          matchmakingService.handleAccountOffline(accountId, undefined, shouldContinue)
        ),
      },
      friends,
      graceMs: resolveOfflineCleanupGraceMs(),
      onError: (accountId, operation, error) => {
        process.stderr.write(
          `Offline cleanup ${operation} failed for ${accountId}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      },
    });
    const unsubscribePresence = events.subscribe((event) => {
      if (event.type === "presence_updated") {
        offlineCleanupScheduler.onPresenceUpdated(event.accountId, event.online);
      }
    });
    let offlineCleanupClosed = false;
    const closeOfflineCleanup = () => {
      if (offlineCleanupClosed) return;
      offlineCleanupClosed = true;
      unsubscribePresence();
      offlineCleanupScheduler.close();
    };

    const auth = new AuthService(accounts, sessions, new InMemoryLoginRateLimiter());
    const app = await createServer({
      requiredClientVersion: config.requiredClientVersion,
      accounts,
      sessions,
      auth,
      friends,
      matchmaking: matchmakingService,
      records,
      rankme,
      events,
      presence,
      https: { key: certificate.keyPem, cert: certificate.certPem },
    });
    app.addHook("onClose", async () => {
      closeOfflineCleanup();
      const errors: unknown[] = [];
      const demoClose = demos?.close();
      void demoClose?.catch(() => undefined);
      try { await retryGameServerShutdown(() => matchmakingService.stopBackgroundTasks()); }
      catch (error) { errors.push(error); }
      try { await demoClose; }
      catch (error) { errors.push(error); }
      try { await sessions.revokePlayerSessions(); }
      catch (error) { errors.push(error); }
      try { database.close(); }
      catch (error) { errors.push(error); }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "Service close failed");
    });

    let closePromise: Promise<ServiceShutdownSummary> | undefined;
    const close = (reason: string): Promise<ServiceShutdownSummary> => {
      void reason;
      closePromise ??= (async () => {
        closeOfflineCleanup();
        const shutdown = retryGameServerShutdown(() => matchmakingService.shutdownForServiceStop());
        demos?.beginServiceShutdown();
        try {
          return await shutdown;
        } finally {
          await app.close();
        }
      })();
      return closePromise;
    };
    const recovery = matchmakingService.recoverForStartup(async () => {
      const rooms = await matchmakingStore.listRooms();
      const managedAttempts = new Set(rooms.map(room => room.gameServerAttempt?.id ?? room.id));
      await demos!.recover(managedAttempts);
    });
    void recovery.catch(error => process.stderr.write("Startup match recovery failed: " + String(error) + "\n"));
    return { app, close, recovery, retentionFailure, accounts, sessions, auth, friends, matchmaking: matchmakingService, events, records };
  } catch (error) {
    await stopMatchmaking?.().catch(cleanup => process.stderr.write("Matchmaking close failed: " + String(cleanup) + "\n"));
    await demos?.close().catch(cleanup => process.stderr.write("Demo close failed: " + String(cleanup) + "\n"));
    if (database.isOpen) database.close();
    throw error;
  }
}

function resolveOfflineCleanupGraceMs(): number {
  const configured = Number(process.env.COMPET_OFFLINE_CLEANUP_GRACE_MS);
  if (Number.isFinite(configured) && configured >= 0) {
    return configured;
  }
  return DEFAULT_OFFLINE_CLEANUP_GRACE_MS;
}

async function loadRuntimeBotCatalog(serverRoot: string) {
  if (!serverRoot.trim()) return emptyBotCatalog();

  try {
    return await loadBotCatalog({
      profileDbPath: path.join(serverRoot, "csgo", "botprofile.db"),
      botInfoPath: path.join(serverRoot, "csgo", "addons", "sourcemod", "data", "bot_info.json"),
      botRostersPath: path.join(serverRoot, "csgo", "addons", "sourcemod", "configs", "bot_rosters.txt"),
      teamLogoDirectoryPath: path.join(serverRoot, "csgo", "materials", "panorama", "images", "tournaments", "teams"),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyBotCatalog();
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to load BetterBots catalog from ${serverRoot}: ${message}`);
  }
}

function emptyBotCatalog(): BotCatalog {
  return {
    candidates: [],
    rosters: [],
    findCandidate() {
      return undefined;
    },
    pickRandom() {
      return [];
    },
  };
}
