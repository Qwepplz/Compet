import { randomUUID } from "node:crypto";
import type { AccountService } from "../accounts/accountService.js";
import type { AccountRecord } from "../accounts/accountTypes.js";
import type { BotCatalog } from "../bots/botCatalog.js";
import type { FriendListDto } from "../friends/friendService.js";
import type { CompetMatchHalfScores, CompetMatchPlayerStats, CompetSideHalfScore } from "../game/competMatchStats.js";
import type { Get5MatchSeriesResult } from "../game/get5MatchResult.js";
import { gameServerRecordKey, type GameServerAttempt } from "../game/gameServerAttempt.js";
import { GameServerStartupExitError, wasGameServerWrapperNeverCreated } from "../game/gameServerLauncher.js";
import { calculateHltvRating2 } from "../game/matchRating.js";
import type { ShutdownEvidence } from "../game/shutdownEvidence.js";
import { GameServerShutdownRetryError, improvesServerExitReport, type GameServerShutdownResult, type MatchConnectInfo, type MatchServerExitObservation, type MatchServerExitReport } from "../game/matchExecutor.js";
import { DEFAULT_RANKME_SCORE, lookupRankmeScore, type RankmeScoreReader } from "../rankme/rankmeScoreStore.js";
import { rankmeDisplayFromLookup, type RankmeDisplay } from "../rankme/rankmeStandings.js";
import type { GamePresenceChange, PresenceService } from "../presence/presenceService.js";
import { type RealtimeEvent } from "../realtime/realtimeTypes.js";
import type { CompletedMatchRecord, MatchRecordStore } from "../records/matchRecordStore.js";
import { requiresPolicyReceipt, type PlayerMatchPolicyOutcome, type PlayerMatchPolicyPort } from "./playerMatchPolicyStore.js";
import type { RetentionCounts, RetentionIssue, RetentionKey } from "../storage/matchRetention.js";
import { MatchRetentionScheduler, MatchRetentionSnapshotError, type MatchRetentionSchedulerOptions,
  type ObserveRetentionBlock } from "./matchRetention.js";
import type { PlayerMarkView } from "../shared/playerMarkTypes.js";
import { assignDevTeams, assignTeams } from "./teamAssignment.js";
import type { PartyInvitationDto } from "./partyInvitationTypes.js";
import type { GameSide, MatchFailureCause, MatchHalfScore, MatchParticipant, MatchPlan, MatchPlayerResult, MatchSeriesResult, MatchTeam, TeamSide } from "./types.js";
import {
  MatchmakingStore,
  type MatchMapSelectionState,
  type MapSelectionContent,
  type PendingMatchDraft,
  type MatchRoomReadyState,
  type MatchRoomRecord,
  type MatchFailedEventOutboxEntry,
  type PartyInvitationRecord,
  type PartyRecord,
  type QueueEntry,
} from "./matchmakingStore.js";

const DEFAULT_MAP_POOL = ["de_mirage", "de_inferno", "de_nuke", "de_cache", "de_dust2", "de_ancient", "de_anubis"];
const MAP_RANDOMIZATION_MS = 7_000;
const RECENT_MAP_EXCLUSION_COUNT = 3;
const MAX_PARTY_HUMANS = 5;
const PREPARATION_TIMEOUT_MS = 45_000;
const PARTY_INVITE_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 45_000;
const FLOW_START_LEAD_MS = 1_000;

const TERMINAL_ROOM_MEMORY_TTL_MS = 60 * 60 * 1000;

function matchCompletedBeforeBackup(completedAt: string | undefined, backupTime: number): boolean {
  return Date.parse(completedAt ?? "") < backupTime;
}

function committedMatchNeedsRollback(committed: Pick<CompletedMatchRecord, "plan" | "completionEventPublished">): boolean {
  return committed.plan.dev === true && !committed.completionEventPublished;
}

function isRetentionSqliteError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR";
}

function getPendingPreparation(party: PartyRecord | undefined): { deadlineAt: string; cancelled?: boolean } | undefined {
  if (!party) return undefined;
  const pending = party.pendingPreparation;
  const legacy = party.preload;
  if (pending && legacy && (pending.deadlineAt !== legacy.deadlineAt || Boolean(pending.cancelled) !== Boolean(legacy.cancelled))) {
    throw new Error("Conflicting pending preparation state");
  }
  return pending ?? legacy;
}

function mergeMatchResultPlayers(
  room: MatchRoomRecord,
  competStats: CompetMatchPlayerStats[],
): MatchPlayerResult[] {
  const competBySteam64 = new Map(competStats.filter((stats) => stats.steam64).map((stats) => [stats.steam64, stats]));
  const competByName = new Map<string, CompetMatchPlayerStats>();
  for (const stats of competStats) {
    const name = normalizePlayerName(stats.name);
    if (name && !competByName.has(name)) {
      competByName.set(name, stats);
    }
  }
  return [
    ...room.teamA.participants.map((participant) => mergeParticipantResult(participant, "teamA", competBySteam64, competByName)),
    ...room.teamB.participants.map((participant) => mergeParticipantResult(participant, "teamB", competBySteam64, competByName)),
  ];
}

function alignGet5ResultToRoom(room: MatchRoomRecord, result: Get5MatchSeriesResult): Get5MatchSeriesResult {
  if (!shouldSwapGet5Teams(room, result.players)) return result;
  return {
    ...result,
    winner: oppositeTeam(result.winner),
    team1SeriesScore: result.team2SeriesScore,
    team2SeriesScore: result.team1SeriesScore,
    team1Score: result.team2Score,
    team2Score: result.team1Score,
    team1StartingSide: result.team2StartingSide,
    team2StartingSide: result.team1StartingSide,
  };
}

function shouldSwapGet5Teams(room: MatchRoomRecord, players: Get5MatchSeriesResult["players"]): boolean {
  const roomTeamA = new Set(room.teamA.participants.map((participant) => participant.steam64).filter(Boolean));
  const roomTeamB = new Set(room.teamB.participants.map((participant) => participant.steam64).filter(Boolean));
  let direct = 0;
  let swapped = 0;

  for (const player of players) {
    if (!player.steam64) continue;
    if (player.team === "teamA") {
      if (roomTeamA.has(player.steam64)) direct++;
      if (roomTeamB.has(player.steam64)) swapped++;
    } else {
      if (roomTeamB.has(player.steam64)) direct++;
      if (roomTeamA.has(player.steam64)) swapped++;
    }
  }

  return swapped > direct;
}

function oppositeTeam(team: TeamSide): TeamSide {
  return team === "teamA" ? "teamB" : "teamA";
}

function matchHalfScoresForRoom(
  halfScores: CompetMatchHalfScores | undefined,
  result: Get5MatchSeriesResult,
): { firstHalfScore?: MatchHalfScore; secondHalfScore?: MatchHalfScore } {
  if (!halfScores) return {};
  return matchHalfScoresForSides(result.team1StartingSide, result.team2StartingSide, halfScores);
}

function matchHalfScoresForSides(
  team1StartingSide: GameSide,
  team2StartingSide: GameSide,
  halfScores: CompetMatchHalfScores,
): { firstHalfScore?: MatchHalfScore; secondHalfScore?: MatchHalfScore } {
  return {
    ...(halfScores.firstHalfScore ? { firstHalfScore: matchHalfScoreForSides(team1StartingSide, team2StartingSide, halfScores.firstHalfScore) } : {}),
    ...(halfScores.secondHalfScore ? {
      secondHalfScore: matchHalfScoreForSides(
        oppositeGameSide(team1StartingSide),
        oppositeGameSide(team2StartingSide),
        halfScores.secondHalfScore,
      ),
    } : {}),
  };
}

function matchHalfScoreForSides(team1Side: GameSide, team2Side: GameSide, halfScore: CompetSideHalfScore): MatchHalfScore {
  return {
    team1Score: halfScore[team1Side],
    team2Score: halfScore[team2Side],
  };
}

function oppositeGameSide(side: GameSide): GameSide {
  return side === "t" ? "ct" : "t";
}

function mergeParticipantResult(
  participant: MatchParticipant,
  team: TeamSide,
  competBySteam64: Map<string, CompetMatchPlayerStats>,
  competByName: Map<string, CompetMatchPlayerStats>,
): MatchPlayerResult {
  const stats = findCompetStats(participant, competBySteam64, competByName);
  const humanName = participant.steamPersonaName?.trim()
    || stats?.name.trim()
    || participant.displayName.trim()
    || participant.steam64
    || "";
  const botName = stats?.name.trim()
    || participant.botProfileName?.trim()
    || participant.displayName.trim()
    || "";
  const avatarUrl = participant.kind === "human" ? participant.steamAvatarUrl?.trim() : undefined;
  const kills = stats?.kills ?? 0;
  const deaths = stats?.deaths ?? 0;
  const assists = stats?.assists ?? 0;
  const damage = stats?.damage ?? 0;
  const rating2 = calculateHltvRating2(
    { kills, deaths, assists, damage },
    stats?.kastRounds,
    stats?.roundsPlayed,
  );
  return {
    steam64: participant.steam64 ?? stats?.steam64 ?? "",
    name: participant.kind === "human" ? humanName : botName,
    kind: participant.kind,
    ...(participant.botCategory ? { botCategory: participant.botCategory } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    team,
    kills,
    deaths,
    assists,
    damage,
    headshots: stats?.headshots ?? 0,
    ...(rating2 !== undefined ? { rating2 } : {}),
  };
}

function findCompetStats(
  participant: MatchParticipant,
  competBySteam64: Map<string, CompetMatchPlayerStats>,
  competByName: Map<string, CompetMatchPlayerStats>,
): CompetMatchPlayerStats | undefined {
  if (participant.steam64) {
    const bySteam64 = competBySteam64.get(participant.steam64);
    if (bySteam64) return bySteam64;
  }
  if (participant.kind !== "bot") return undefined;
  return competByName.get(normalizePlayerName(participant.botProfileName))
    ?? competByName.get(normalizePlayerName(participant.displayName));
}

function normalizePlayerName(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function isSoloOpenParty(party: PartyRecord): boolean {
  return (party.status ?? "open") === "open" && party.memberAccountIds.length === 1;
}
type ReadyTimeoutHandle = ReturnType<typeof setTimeout>;
type ReadyTimeoutScheduler = (handler: () => void, timeoutMs: number) => ReadyTimeoutHandle;
type ReadyTimeoutCanceler = (handle: ReadyTimeoutHandle) => void;

export interface MatchExecutorPort {
  collectShutdownEvidence?(
    matchId: string, attempt?: GameServerAttempt,
  ): Promise<ShutdownEvidence>;
  prepareMatchDemoSettlement?(matchId: string, attempt?: GameServerAttempt): Promise<boolean>;
  discardUnlaunchedDemos?(matchId: string, attempt: GameServerAttempt): Promise<boolean>;
  settleMatchDemos?(matchId: string, attempt?: GameServerAttempt, intent?: "normal" | "abnormal"): Promise<void>;
  getGameServerStatus?(): Promise<import("../server/adminStatus.js").AdminGameStatus>;
  prepare(plan: MatchPlan, signal?: AbortSignal, attempt?: GameServerAttempt): Promise<MatchConnectInfo>;
  deleteMatchArtifacts?(matchId: string, attempt?: GameServerAttempt, scope?: "attempt" | "match"): Promise<void>;
  requestGameServerShutdown?(matchId: string, attempt?: GameServerAttempt): Promise<GameServerShutdownResult>;
  checkPendingGameServerStartup?(matchId: string, attempt: GameServerAttempt): Promise<"pending" | "owned" | "reported" | undefined>;
  prepareFailedGameServerExit?(matchId: string, attempt: GameServerAttempt): Promise<"pending" | "reported" | "confirmed">;
  confirmGameServerExit?(matchId: string, attempt: GameServerAttempt): Promise<boolean>;
  waitForServerExitHandoffs?(): Promise<ReadonlySet<string>>;
  hasPendingServerExitObservation?(matchId: string, attempt?: GameServerAttempt): boolean;
  flushPendingServerExitObservations?(): Promise<void>;
  readObservedServerExitReport?(observation: MatchServerExitObservation): Promise<MatchServerExitReport>;
  readUnreportedNormalServerExitReport?(
    matchId: string, completedAt: string, attempt?: GameServerAttempt,
  ): Promise<MatchServerExitReport | undefined>;
  stopGameServerPresence?(matchId: string, attempt?: GameServerAttempt): Promise<void>;
}

export interface MatchDatabaseBackup {
  create(matchId: string, signal?: AbortSignal): Promise<void>;
  restore(
    matchId: string, options?: { preserveBackup?: boolean }, beforeImport?: () => Promise<boolean>,
  ): Promise<void | "deferred">;
  exists?(matchId: string): Promise<boolean>;
  createdAt?(matchId: string): Promise<string | undefined>;
  discard(matchId: string): Promise<void>;
}

export interface MatchRetentionPort {
  pendingDemoKeys(): Promise<readonly string[]>;
  deleteBatch(
    keys: readonly RetentionKey[],
    protectedIds: ReadonlySet<string>,
    reportIssue?: (key: RetentionKey, reason: RetentionIssue) => void,
  ): RetentionCounts;
  schedule?: Omit<MatchRetentionSchedulerOptions, "ready" | "prune" | "sweep">;
}

interface RetentionSnapshot {
  rooms: Map<string, MatchRoomRecord>;
  locked: Set<string>;
  outbox: Set<string>;
  cleanup: Set<string>;
  demos: Set<string>;
}

export interface MatchmakingServiceDeps {
  hasPendingDemoJobs?: () => Promise<boolean>;
  retention?: MatchRetentionPort;
  isServerUpdateBlocked?: () => Promise<boolean>;
  playerPolicies: PlayerMatchPolicyPort;
  store: MatchmakingStore;
  accounts: AccountService;
  friends?: { listFriends(accountId: string): Promise<FriendListDto> };
  botCatalog: BotCatalog;
  executor?: MatchExecutorPort;
  databaseBackup?: MatchDatabaseBackup;
  records?: Pick<MatchRecordStore, "appendEvent" | "completeMatch" | "cleanupCompletedMatchFiles" | "deleteMatch" | "discardInterruptedMatchResults" | "listPlayerCompletedMatches" | "listRecentMatchMaps" | "readCompletedMatch" | "readMatchPlan" | "saveMatchPlan" | "saveStatus"> & Partial<Pick<MatchRecordStore, "readServerExitReport" | "readServerExitObservation" | "serverExitObservationRevision" | "saveServerExitReport" | "readShutdownEvidence" | "saveShutdownEvidence" |
    "hasGameServerAttemptStarted" | "listGameServerAttemptIds">>;
  rankme?: RankmeScoreReader;
  events?: { publish(event: RealtimeEvent): void };
  presence?: Pick<PresenceService, "get" | "replaceInGameAccounts">;
  steamPersonas?: {
    displayName(steam64: string): string;
  };
  mapPool?: string[];
  now?: () => string;
  idFactory?: () => string;
  random?: () => number;
  setTimeout?: ReadyTimeoutScheduler;
  clearTimeout?: ReadyTimeoutCanceler;
  unrefReadyTimeouts?: boolean;
}

export interface PublicMatchRoomRecord {
  id: string;
  phase: MatchRoomRecord["phase"];
  teamA: MatchRoomRecord["teamA"];
  teamB: MatchRoomRecord["teamB"];
  humanAccountIds?: string[];
  botParticipantIds?: string[];
  ready?: MatchRoomReadyState[];
  readyStartsAt?: string;
  readyDeadlineAt?: string;
  partyId?: string;
  mapSelection?: MatchMapSelectionState;
  connect?: MatchConnectInfo;
  createdAt: string;
}

export interface PublicPartyRecord extends Omit<PartyRecord, "draft" | "matchmakingForcedBalance" | "preload" | "pendingPreparation"> {
  rankmeStandings: Record<string, RankmeDisplay | null>;
}

export interface MatchmakingOccupancySummary {
  activeCount: number;
}

export interface ServiceShutdownSummary {
  failedMatchIds: string[];
  unlockedPartyIds: string[];
  pendingCleanupMatchIds: string[];
}

interface CommittedMatchRepair {
  room: MatchRoomRecord;
  cleanupComplete: boolean;
  demoPending?: true;
}

interface CommittedMatchReconciliation {
  room: MatchRoomRecord;
  retryRequired: boolean;
}

interface MatchTask {
  controller: AbortController;
  backup: Promise<void>;
  draft?: Promise<void>;
  prepare?: Promise<void>;
  cancelled: boolean;
  plan?: MatchPlan;
  attempt?: GameServerAttempt;
  nextAttempt?: GameServerAttempt;
  retryConnectionWithdrawalPending?: true;
  resumeMapReveal?: true;
}

interface ServerExitFailure {
  report?: MatchServerExitReport;
  cause: "server_quit" | "other";
  terminal?: true;
}

interface AttemptExitCheckpoint<T> {
  matchId: string;
  attempt?: GameServerAttempt;
  value: T;
}

interface PendingServerExitReport extends AttemptExitCheckpoint<MatchServerExitReport> {
  exitInfoObserved: boolean;
  resultNeedsObservationTime: boolean;
}

type StopMatchTaskOptions = { discardBackup: boolean };
type FailedMatchCleanupStage = "match_task" | "backup" | "server_presence" | "artifacts" | "party_unlock" | "event";

interface FailedMatchCleanupProgress {
  room: MatchRoomRecord;
  failedAt: string;
  failureCause: MatchFailureCause;
  reason: "match_failed";
  readyDeclinedByDisplayName?: string;
  completed: Set<FailedMatchCleanupStage>;
  serverPresenceChanges?: readonly GamePresenceChange[];
  publishedServerPresenceAccountIds: Set<string>;
  running: boolean;
}

export class MatchmakingService {
  private readonly now: () => string;
  private readonly idFactory: () => string;
  private readonly random?: () => number;
  private readonly setTimeoutFn: ReadyTimeoutScheduler;
  private readonly clearTimeoutFn: ReadyTimeoutCanceler;
  private readonly unrefReadyTimeouts: boolean;
  private readonly partyInviteTimeouts = new Map<string, ReadyTimeoutHandle>();
  private readonly partyMatchmakingTimeouts = new Map<string, { startAt: string; timeout: ReadyTimeoutHandle }>();
  private readonly readyTimeouts = new Map<string, ReadyTimeoutHandle>();
  private readonly mapRevealTimers = new Map<string, ReadyTimeoutHandle>();
  private readonly serverFailureCleanupReveals = new Map<string, string>();
  private readonly recoveredOfflineTimers = new Map<string, { matchId: string; timeout: ReadyTimeoutHandle }>();
  private readonly failedMatchCleanupTimers = new Map<string, ReadyTimeoutHandle>();
  private pendingFailedEventRetryTimer?: ReadyTimeoutHandle;
  private readonly staleCompensationRetryTimers = new Map<string, ReadyTimeoutHandle>();
  private readonly staleCompensationAttempts = new Map<string, { description: string; run: () => Promise<void>; delayMs: number }>();
  private readonly failedMatchCleanups = new Map<string, FailedMatchCleanupProgress>();
  private readonly preparationCancellationFailureEvents = new Map<string, string>();
  private readonly pendingServerExitReports = new Map<string, PendingServerExitReport>();
  private readonly serverExitFailures = new Map<string, ServerExitFailure>();
  private readonly pendingTerminalRollbackCheckpoints = new Set<string>();
  private readonly pendingShutdownEvidence = new Map<string, AttemptExitCheckpoint<ShutdownEvidence>>();
  private readonly serverExitTasks = new Map<string, {
    matchId: string; work: Promise<PublicMatchRoomRecord | undefined>;
  }>();
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private activeRetryRollback?: symbol;
  private readonly retryRollbackReaders = new Set<(window: symbol) => void>();
  private readonly matchTasks = new Map<string, MatchTask>();
  private readonly committedMatchRecoveries = new Map<string, Promise<void>>();
  private retentionRoomsNeedSync = true;
  private retentionStartupRecovered = false;
  private readonly retentionScheduler?: MatchRetentionScheduler;
  private shutdownPromise?: Promise<ServiceShutdownSummary>;
  private shutdownRequested = false;
  private maintenanceRequested = false;
  private backgroundTasksStopping = false;
  private preserveBackupsDuringShutdown = false;

  private ensureMatchTask(matchId: string) {
    let task = this.matchTasks.get(matchId);
    if (!task) {
      const controller = new AbortController();
      const backup = Promise.resolve().then(() => this.deps.databaseBackup?.create(matchId, controller.signal));
      task = { controller, backup, cancelled: false };
      this.matchTasks.set(matchId, task);
      void backup.catch(() => undefined);
    }
    return task;
  }

  private ensurePendingDraft(partyId: string, matchId: string): Promise<void> {
    const task = this.ensureMatchTask(matchId);
    if (task.draft) return task.draft;
    task.draft = (async () => {
      const parties = await this.deps.store.listParties();
      const party = parties.find((entry) => entry.id === partyId && entry.lockedMatchId === matchId);
      if (!party || !getPendingPreparation(party) || getPendingPreparation(party)!.cancelled || party.draft || task.cancelled) return;
      if ((await this.deps.store.listRooms()).some((room) => room.id === matchId)) return;
      const humans = await Promise.all(party.memberAccountIds.map((id) => this.toHumanParticipant(id)));
      const teams = party.matchmakingDev
        ? assignDevTeams({ humans, botCandidates: this.deps.botCatalog.candidates, botRosters: this.deps.botCatalog.rosters, random: this.random })
        : assignTeams({ humans, parties, forcedBalance: party.matchmakingForcedBalance, botCandidates: this.deps.botCatalog.candidates, botRosters: this.deps.botCatalog.rosters, random: this.random });
      const draft: PendingMatchDraft = { ...teams, mapSelection: await this.buildMapSelection() };
      await this.enqueueMutation(async () => {
        const latest = await this.deps.store.listParties();
        const current = latest.find((entry) => entry.id === partyId && entry.lockedMatchId === matchId);
        if (!current || !getPendingPreparation(current) || getPendingPreparation(current)!.cancelled || current.draft || task.cancelled) return;
        const updated = { ...current, draft };
        await this.deps.store.saveParties(latest.map((entry) => entry.id === partyId ? updated : entry));
        await this.emitPartyUpdated(await this.toPlayerPublicParty(updated));
      });
    })().catch((error) => { task.draft = undefined; throw error; });
    return task.draft;
  }

  private async stopMatchTask(
    matchId: string,
    options: StopMatchTaskOptions = { discardBackup: !this.preserveBackupsDuringShutdown },
  ): Promise<void> {
    this.clearRecoveredOfflineTimers(matchId);
    const task = this.matchTasks.get(matchId);
    if (task) {
      task.cancelled = true;
      task.controller.abort();
      await task.backup.catch(() => undefined);
      await task.prepare?.catch(() => undefined);
      await task.draft?.catch(() => undefined);
    }
    if (options.discardBackup) await this.deps.databaseBackup?.discard(matchId);
    this.matchTasks.delete(matchId);
  }

  constructor(private readonly deps: MatchmakingServiceDeps) {
    if (!deps.playerPolicies) throw new Error("Player match policies unavailable");
    this.now = deps.now ?? (() => new Date().toISOString());
    this.idFactory = deps.idFactory ?? randomUUID;
    this.random = deps.random;
    this.setTimeoutFn = deps.setTimeout ?? setTimeout;
    this.clearTimeoutFn = deps.clearTimeout ?? clearTimeout;
    this.unrefReadyTimeouts = deps.unrefReadyTimeouts ?? true;
    if (deps.retention?.schedule) {
      this.retentionScheduler = new MatchRetentionScheduler({
        ...deps.retention.schedule,
        ready: () => this.retentionStartupRecovered && !this.retentionPaused(),
        prune: (id, observe) => this.pruneSettledRooms(id, observe),
        sweep: (keys, observe) => this.sweepRetentionBatch(keys, observe),
      });
    }
  }

  private readonly cleanupTasks = new Set<Promise<void>>();

  private trackCleanup<T>(task: Promise<T>): Promise<T> {
    const tracked = task.then(() => undefined, () => undefined);
    this.cleanupTasks.add(tracked);
    void tracked.then(() => this.cleanupTasks.delete(tracked));
    return task;
  }

  private scheduleStaleCompensationRetry(
    key: string,
    description: string,
    run: () => Promise<void>,
    delayMs = 1000,
  ): void {
    if (this.shutdownRequested || this.backgroundTasksStopping) return;
    this.staleCompensationAttempts.set(key, { description, run, delayMs });
    if (this.staleCompensationRetryTimers.has(key)) return;
    const timeout = this.setTimeoutFn(() => {
      this.staleCompensationRetryTimers.delete(key);
      void this.runStaleCompensationRetry(key);
    }, delayMs);
    if (this.unrefReadyTimeouts) timeout.unref?.();
    this.staleCompensationRetryTimers.set(key, timeout);
  }

  private async runStaleCompensationRetry(key: string): Promise<void> {
    if (this.shutdownRequested || this.backgroundTasksStopping) {
      this.staleCompensationAttempts.delete(key);
      return;
    }
    const attempt = this.staleCompensationAttempts.get(key);
    if (!attempt) return;
    try {
      await attempt.run();
      this.staleCompensationAttempts.delete(key);
    } catch (error) {
      process.stderr.write(attempt.description + " retry failed for " + key + ": " + String(error) + "\n");
      this.scheduleStaleCompensationRetry(key, attempt.description, attempt.run, attempt.delayMs);
    }
  }

  private clearPendingTimeouts(): void {
    this.clearRecoveredOfflineTimers();
    for (const entry of this.partyMatchmakingTimeouts.values()) this.clearTimeoutFn(entry.timeout);
    for (const timer of [...this.readyTimeouts.values(), ...this.mapRevealTimers.values(), ...this.partyInviteTimeouts.values()]) this.clearTimeoutFn(timer);
    this.partyMatchmakingTimeouts.clear();
    for (const roomId of this.failedMatchCleanupTimers.keys()) this.clearFailedMatchCleanupTimer(roomId);
    if (this.pendingFailedEventRetryTimer) this.clearTimeoutFn(this.pendingFailedEventRetryTimer);
    this.pendingFailedEventRetryTimer = undefined;
    for (const timer of this.staleCompensationRetryTimers.values()) this.clearTimeoutFn(timer);
    this.staleCompensationRetryTimers.clear();
    this.staleCompensationAttempts.clear();
    this.readyTimeouts.clear();
    this.mapRevealTimers.clear();
    this.partyInviteTimeouts.clear();
  }

  async stopBackgroundTasks(): Promise<void> {
    this.backgroundTasksStopping = true;
    await this.retentionScheduler?.close();
    this.clearPendingTimeouts();
    for (const task of this.matchTasks.values()) { task.cancelled = true; task.controller.abort(); }
    await Promise.allSettled([...this.matchTasks.values()].flatMap((task) => [task.backup, ...(task.draft ? [task.draft] : []), ...(task.prepare ? [task.prepare] : [])]));
    do {
      await Promise.allSettled([...this.cleanupTasks]);
      await this.mutationQueue;
    } while (this.cleanupTasks.size > 0);
    this.clearPendingTimeouts();
    await this.deps.executor?.flushPendingServerExitObservations?.();
    if (this.shutdownRequested) this.pendingServerExitReports.clear();
    else await this.enqueueMutation(() => this.flushPendingServerExitReports());
    await this.flushPendingShutdownEvidence();
    this.serverExitFailures.clear();
    this.failedMatchCleanups.clear();
    this.serverFailureCleanupReveals.clear();
    this.preparationCancellationFailureEvents.clear();
  }

  async shutdownForServiceStop(): Promise<ServiceShutdownSummary> {
    if (!this.shutdownPromise) {
      this.shutdownRequested = true;
      this.shutdownPromise = this.performShutdownForServiceStop().catch(error => {
        if (error instanceof GameServerShutdownRetryError) delete this.shutdownPromise;
        throw error;
      });
    }
    return this.shutdownPromise;
  }

  private async performShutdownForServiceStop(): Promise<ServiceShutdownSummary> {
    this.preserveBackupsDuringShutdown = true;
    await this.stopBackgroundTasks();

    try {
      await this.discardInterruptedMatchResults();
    } catch (error) {
      throw new GameServerShutdownRetryError([error], "Failed to discard interrupted match results");
    }
    const [initialRooms, partiesBeforeStop, indexedPendingCleanupIds] = await Promise.all([
      this.restoreUndispatchedAttemptsForShutdown(),
      this.deps.store.listParties(),
      this.deps.store.listPendingBackupCleanupMatchIds(),
    ]);
    const roomIdsBeforeStop = new Set(initialRooms.map((room) => room.id));
    const orphanedMatchIds = new Set([
      ...[...this.matchTasks.keys()].filter((matchId) => !roomIdsBeforeStop.has(matchId)),
      ...this.pendingPartyMatchIdsWithoutRoom(partiesBeforeStop, roomIdsBeforeStop),
      ...indexedPendingCleanupIds.filter((matchId) => !roomIdsBeforeStop.has(matchId)),
    ]);
    const knownMatchIds = new Set([
      ...this.matchTasks.keys(),
      ...initialRooms.map((room) => room.id),
      ...indexedPendingCleanupIds,
      ...orphanedMatchIds,
    ]);
    await Promise.all([...knownMatchIds].map(matchId => this.stopMatchTask(matchId, { discardBackup: false })));
    const roomsBeforeStop = initialRooms.some(room => room.gameServerRetryFrom)
      ? await this.restoreUndispatchedAttemptsForShutdown() : initialRooms;

    const gameServerShutdown = new Map<string, GameServerShutdownResult>();
    const gameServerPresenceStopped = new Map<string, boolean>();
    for (const room of await this.deps.store.listRooms()) {
      if (!isServerManagedPhase(room.phase)) continue;
      let result: GameServerShutdownResult = "not_observed";
      try {
        result = await this.deps.executor?.requestGameServerShutdown?.(room.id, room.gameServerAttempt) ?? "not_observed";
      } catch (error) {
        if (error instanceof GameServerShutdownRetryError) throw error;
        result = "timeout";
        process.stderr.write(`Failed to request game server shutdown for ${room.id}: ${error instanceof Error ? error.message : String(error)}\n`);
      }
      gameServerShutdown.set(room.id, result);
      try {
        await this.deps.executor?.stopGameServerPresence?.(room.id, room.gameServerAttempt);
        gameServerPresenceStopped.set(room.id, true);
      } catch (error) {
        gameServerPresenceStopped.set(room.id, false);
        process.stderr.write(`Failed to stop game server presence for ${room.id}: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }

    // A timed-out probe can precede the launcher's exit notice. Drain the
    // registered handoffs before snapshotting the observations and settlement tasks.
    await this.deps.executor?.waitForServerExitHandoffs?.();
    await Promise.allSettled([...this.serverExitTasks.values()].map(task => task.work));
    await this.deps.executor?.flushPendingServerExitObservations?.();
    await this.flushPendingShutdownEvidence();
    const blockedDemos = new Set<string>();
    for (const matchId of knownMatchIds) {
      const attempt = roomsBeforeStop.find(room => room.id === matchId)?.gameServerAttempt;
      const shutdown = gameServerShutdown.get(matchId);
      if (shutdown === "exit_report_pending" ||
          (attempt && shutdown && shutdown !== "stopped" && shutdown !== "not_observed")) {
        blockedDemos.add(matchId);
        continue;
      }
      try {
        const room = roomsBeforeStop.find(entry => entry.id === matchId);
        if (room && attempt && isServerManagedPhase(room.phase)) {
          const confirmed = await Promise.resolve(this.deps.executor?.confirmGameServerExit?.(matchId, attempt))
            .catch(error => { throw new GameServerShutdownRetryError([error], "Failed to confirm server exit for " + matchId); });
          if (!confirmed) { blockedDemos.add(matchId); continue; }
        }
        const completed = room ? room.phase === "completed" : !!await this.deps.records?.readCompletedMatch?.(matchId);
        await this.settleDemosOutsideMutation(matchId, attempt, completed ? "normal" : "abnormal");
      } catch (error) {
        if (error instanceof GameServerShutdownRetryError) throw error;
        blockedDemos.add(matchId);
      }
    }
    const summary = await this.enqueueMutation(async () => {
      if (blockedDemos.size) {
        const indexed = await this.deps.store.listPendingBackupCleanupMatchIds();
        await this.deps.store.savePendingBackupCleanupMatchIds([...new Set([...indexed, ...blockedDemos])]);
      }
      const rooms = await this.deps.store.listRooms();
      const roomIds = new Set(rooms.map((room) => room.id));
      const [partiesBeforeUnlock, currentIndexedCleanupIds] = await Promise.all([
        this.deps.store.listParties(),
        this.deps.store.listPendingBackupCleanupMatchIds(),
      ]);
      const orphanedMatchIdsToDiscard = new Set([
        ...orphanedMatchIds,
        ...currentIndexedCleanupIds,
        ...this.pendingPartyMatchIdsWithoutRoom(partiesBeforeUnlock, roomIds),
      ].filter((matchId) => !roomIds.has(matchId)));
      const activeRooms = rooms.filter(room => !isTerminalMatchPhase(room.phase) && !blockedDemos.has(room.id));
      const failedAt = this.now();
      const failedRooms: {
        failed: ReturnType<typeof asFailedRoom>;
        databaseRestored?: boolean;
      }[] = [];
      for (const room of activeRooms) {
        const shutdown = gameServerShutdown.get(room.id);
        let failureCause: "server_quit" | "other" = "other";
        let rolledBackRoom: MatchRoomRecord | undefined;
        let databaseRestored: boolean | undefined;
        if (isServerManagedPhase(room.phase) && (shutdown === "stopped" || shutdown === "not_observed")) {
          try {
            failureCause = await this.serverExitFailureCause(room.id, room.gameServerAttempt);
            if (gameServerPresenceStopped.get(room.id) !== false) {
              rolledBackRoom = await this.restoreTerminalMatchDatabase(rooms, room, { allowMissingBackup: true });
              databaseRestored = !!rolledBackRoom;
            }
          } catch (error) {
            throw new GameServerShutdownRetryError([error], "Failed to prepare shutdown failure for " + room.id);
          }
        }
        failedRooms.push({ failed: asFailedRoom(rolledBackRoom ?? room, failedAt, failureCause), databaseRestored });
      }
      const roomsWithFailures = rooms.map((room) => failedRooms.find((entry) => entry.failed.id === room.id)?.failed ?? room);
      if (failedRooms.length > 0) {
        const failedEvents = failedRooms.map(({ failed }) => this.failedMatchEventOutboxEntry(failed, "match_failed"));
        await this.deps.store.saveRoomsAndPendingMatchFailedEvents(roomsWithFailures, failedEvents);
      }

      const orphanedBackupCleanup = await this.cleanupOrphanedPendingBackups([...orphanedMatchIdsToDiscard].filter(id => !blockedDemos.has(id)), roomIds);
      const failedIds = new Set(failedRooms.map(({ failed }) => failed.id));
      if (failedIds.size > 0) {
        const indexed = await this.deps.store.listPendingBackupCleanupMatchIds();
        await this.deps.store.savePendingBackupCleanupMatchIds([...new Set([...indexed, ...failedIds])]);
      }

      const unlockedPartyIds: string[] = [];
      const pendingCleanupMatchIds = new Set([
        ...orphanedBackupCleanup.pendingMatchIds, ...blockedDemos, ...failedIds,
      ]);
      for (const { failed, databaseRestored } of failedRooms) {
        const shutdown = gameServerShutdown.get(failed.id) ?? "not_observed";
        if (databaseRestored === false || gameServerPresenceStopped.get(failed.id) === false ||
            (shutdown !== "stopped" && shutdown !== "not_observed")) continue;
        const hasBackup = await this.databaseBackupExists(failed.id);
        if (databaseRestored === undefined && hasBackup &&
            !await this.restoreTerminalMatchDatabase(roomsWithFailures, failed)) continue;

        this.applyFailedPlayerPolicy(failed);
        if (hasBackup && !await this.discardMatchDatabaseBackup(failed.id)) continue;
        try {
          await this.deleteFailedMatchArtifacts(failed.id);
        } catch {
          continue;
        }
        if (await this.unlockPartyForRoom(failed, failedAt, { playerPolicyApplied: true }) && failed.partyId) {
          unlockedPartyIds.push(failed.partyId);
        }
        pendingCleanupMatchIds.delete(failed.id);
      }
      unlockedPartyIds.push(...await this.unlockOrphanedPendingParties(failedAt,
        new Set([...orphanedBackupCleanup.protectedMatchIds, ...pendingCleanupMatchIds])));

      if (failedIds.size > 0) {
        const indexed = await this.deps.store.listPendingBackupCleanupMatchIds();
        await this.deps.store.savePendingBackupCleanupMatchIds(indexed.filter(id => !failedIds.has(id) || pendingCleanupMatchIds.has(id)));
      }
      try {
        await this.emitOccupancyUpdated();
      } catch (error) {
        process.stderr.write("Failed to publish service-stop occupancy: " + String(error) + "\n");
      }
      return {
        failedMatchIds: failedRooms.map(({ failed }) => failed.id),
        unlockedPartyIds: [...new Set(unlockedPartyIds)],
        pendingCleanupMatchIds: [...pendingCleanupMatchIds],
      };
    });
    const awaitingCleanup = new Set(summary.pendingCleanupMatchIds);
    for (const matchId of summary.failedMatchIds) {
      if (awaitingCleanup.has(matchId)) continue;
      try {
        const pending = await this.deps.store.listPendingMatchFailedEvents();
        const failedEvent = pending.find((entry) => entry.matchId === matchId);
        if (!failedEvent) throw new Error("Missing durable match_failed event for " + matchId);
        await this.deliverFailedMatchEvent(failedEvent);
      } catch (error) {
        process.stderr.write(`Failed to publish service-stop failure ${matchId}: ${error instanceof Error ? error.message : String(error)}\\n`);
      }
    }
    return summary;
  }

  private restoreUndispatchedAttemptsForShutdown(): Promise<MatchRoomRecord[]> {
    return this.enqueueMutation(async () => {
      try {
        const rooms = await this.deps.store.listRooms();
        const restored: MatchRoomRecord[] = [];
        for (const room of rooms) {
          const task = this.matchTasks.get(room.id);
          if (isServerManagedPhase(room.phase) && task?.nextAttempt &&
              (sameGameServerAttempt(room.gameServerAttempt, task.nextAttempt) || sameGameServerAttempt(room.gameServerAttempt, task.attempt))) {
            restored.push({ ...room, gameServerAttempt: task.attempt, gameServerRetryFrom: undefined, databaseWriteStarted: false });
          } else if (this.pendingTerminalRollbackCheckpoints.has(gameServerRecordKey(room.id, room.gameServerAttempt))) {
            restored.push(asRolledBackRoom(room));
          } else {
            restored.push(await this.resolveRetryReservation(room));
          }
        }
        // Reconfirm a repair that may already be visible after a directory sync error.
        if (restored.some((room, index) => room !== rooms[index])) {
          await this.deps.store.saveRooms(restored, { durable: true });
          for (const room of restored) {
            if (room.databaseWriteStarted === false) {
              this.pendingTerminalRollbackCheckpoints.delete(gameServerRecordKey(room.id, room.gameServerAttempt));
            }
          }
        }
        return restored;
      } catch (error) {
        throw new GameServerShutdownRetryError([error], "Failed to restore active game server attempt during shutdown");
      }
    });
  }

  private async hasObservedRetryAttempt(room: MatchRoomRecord): Promise<boolean> {
    const attempt = room.gameServerAttempt;
    if (!attempt) return false;
    const records = this.deps.records;
    if (room.connect || await records?.hasGameServerAttemptStarted?.(room.id, attempt)) return true;
    const observation = await records?.readServerExitObservation?.(room.id, attempt);
    return !!observation && !wasGameServerWrapperNeverCreated(observation.exitInfo);
  }

  private async resolveRetryReservation(room: MatchRoomRecord): Promise<MatchRoomRecord> {
    const previous = room.gameServerRetryFrom;
    const candidate = room.gameServerAttempt;
    if (!previous || !candidate || !isServerManagedPhase(room.phase) || this.matchTasks.has(room.id)) return room;
    if (room.databaseWriteStarted !== false && (
      !this.deps.records?.hasGameServerAttemptStarted || await this.hasObservedRetryAttempt(room) ||
      !await this.deps.executor?.confirmGameServerExit?.(room.id, candidate)
    )) return room;
    if (await this.deps.executor?.discardUnlaunchedDemos?.(room.id, candidate) === false) return room;
    // The previous attempt's rollback finished before the reservation was written.
    return { ...room, gameServerAttempt: previous, gameServerRetryFrom: undefined, databaseWriteStarted: false };
  }

  private recoverRetryReservations(onlyMatchIds?: ReadonlySet<string>, expectedAttempt?: GameServerAttempt): Promise<MatchRoomRecord[]> {
    return this.enqueueMutation(async () => {
      const rooms = await this.deps.store.listRooms();
      const recovered: MatchRoomRecord[] = [];
      for (const room of rooms) {
        if ((onlyMatchIds && !onlyMatchIds.has(room.id)) ||
            (expectedAttempt && !sameGameServerAttempt(room.gameServerRetryFrom, expectedAttempt))) {
          recovered.push(room);
        } else {
          recovered.push(await this.resolveRetryReservation(room));
        }
      }
      if (recovered.some((room, index) => room !== rooms[index])) {
        await this.deps.store.saveRooms(recovered, { durable: true });
      }
      return recovered;
    });
  }

  async recoverInterruptedMatches(
    onlyMatchIds?: ReadonlySet<string>, expectedAttempt?: GameServerAttempt,
  ): Promise<ServiceShutdownSummary> {
    const pendingExits = new Set<string>();
    const recoveredRooms = await this.recoverRetryReservations(onlyMatchIds, expectedAttempt);
    const recoveryAttempts = new Map<string, GameServerAttempt | undefined>();
    const scope = await this.enqueueMutation(async () => {
      const [rooms, parties, indexed] = await Promise.all([
        this.deps.store.listRooms(),
        this.deps.store.listParties(),
        this.deps.store.listPendingBackupCleanupMatchIds(),
      ]);
      const candidates = new Set(onlyMatchIds ?? indexed);
      for (const room of onlyMatchIds ? [] : rooms) {
        if (!isTerminalMatchPhase(room.phase)
          || (room.phase === "failed" && (parties.some((party) => party.lockedMatchId === room.id)
            || await this.databaseBackupExists(room.id)
            || (this.requiresRoomPolicyReceipt(room) && !this.deps.playerPolicies.hasReceipt(room.id))))) candidates.add(room.id);
      }
      const roomIds = new Set(rooms.map((room) => room.id));
      if (!onlyMatchIds) {
        for (const id of this.pendingPartyMatchIdsWithoutRoom(parties, roomIds)) candidates.add(id);
        for (const id of this.matchTasks.keys()) if (!roomIds.has(id)) candidates.add(id);
      }
      if (expectedAttempt) {
        for (const id of candidates) {
          const room = rooms.find(entry => entry.id === id);
          if (!sameGameServerAttempt(room?.gameServerAttempt, expectedAttempt)) candidates.delete(id);
        }
      }
      for (const room of rooms) {
        const task = this.matchTasks.get(room.id);
        const reservationPending = task?.nextAttempt && this.canLaunchMatchTask(task);
        if (isServerManagedPhase(room.phase) && (reservationPending ||
            this.serverExitTasks.has(gameServerRecordKey(room.id, room.gameServerAttempt)))) {
          pendingExits.add(room.id);
        }
        if (candidates.has(room.id)) recoveryAttempts.set(room.id, room.gameServerAttempt);
      }
      for (const id of pendingExits) candidates.delete(id);
      await this.deps.store.savePendingBackupCleanupMatchIds([...new Set([...indexed, ...candidates])]);
      return candidates;
    });
    await Promise.all([...scope].map(matchId => {
      const task = this.matchTasks.get(matchId);
      const attempt = recoveryAttempts.get(matchId);
      if (task?.attempt && !sameGameServerAttempt(task.attempt, attempt) &&
          !(task.nextAttempt && sameGameServerAttempt(task.nextAttempt, attempt))) {
        scope.delete(matchId);
        return undefined;
      }
      return this.stopMatchTask(matchId, { discardBackup: false });
    }));

    const gameServerShutdown = new Map<string, GameServerShutdownResult>();
    const gameServerPresenceStopped = new Map<string, boolean>();
    for (const room of await this.deps.store.listRooms()) {
      if (!scope.has(room.id) || room.phase === "completed") continue;
      if (!sameGameServerAttempt(room.gameServerAttempt, recoveryAttempts.get(room.id))) {
        gameServerShutdown.set(room.id, "not_owned");
        continue;
      }
      let result: GameServerShutdownResult = "not_observed";
      try {
        if (isServerManagedPhase(room.phase)
          || (room.phase === "failed" && room.databaseWriteStarted !== false && await this.databaseBackupExists(room.id))) {
          result = await this.deps.executor?.requestGameServerShutdown?.(room.id, room.gameServerAttempt) ?? "not_observed";
        }
      } catch {
        result = "timeout";
      }
      gameServerShutdown.set(room.id, result);
      try {
        await this.deps.executor?.stopGameServerPresence?.(room.id, room.gameServerAttempt);
        gameServerPresenceStopped.set(room.id, true);
      } catch {
        gameServerPresenceStopped.set(room.id, false);
      }
    }

    const blockedDemos = new Set<string>();
    let recoveryError: unknown;
    for (const matchId of scope) {
      const shutdown = gameServerShutdown.get(matchId);
      if (shutdown && shutdown !== "stopped" && shutdown !== "not_observed") { blockedDemos.add(matchId); continue; }
      try {
        const room = recoveredRooms.find(entry => entry.id === matchId);
        const attempt = recoveryAttempts.get(matchId);
        if (room && attempt && isServerManagedPhase(room.phase) &&
            !await this.deps.executor?.confirmGameServerExit?.(matchId, attempt)) {
          blockedDemos.add(matchId);
          continue;
        }
        let completed: boolean;
        try {
          completed = room?.phase === "completed" ||
            (!this.interruptedMatchIds.has(matchId) && !!await this.deps.records?.readCompletedMatch?.(matchId));
        } catch (error) {
          recoveryError ??= error;
          blockedDemos.add(matchId);
          continue;
        }
        await this.settleDemosOutsideMutation(matchId, attempt, completed ? "normal" : "abnormal");
      } catch { blockedDemos.add(matchId); }
    }
    const summary = await this.enqueueMutation(async () => {
      const failedMatchIds: string[] = [];
      const unlockedPartyIds: string[] = [];
      const pendingCleanupMatchIds = new Set(scope);
      for (const matchId of scope) {
        if (blockedDemos.has(matchId)) continue;
        try {
          const rooms = await this.deps.store.listRooms();
          const room = rooms.find((candidate) => candidate.id === matchId);
          if (room) {
            if (!sameGameServerAttempt(room.gameServerAttempt, recoveryAttempts.get(matchId))) continue;
            const previous = await this.resolveRetryReservation(room);
            if (previous !== room) {
              await this.deps.store.saveRooms(rooms.map(entry => entry.id === matchId ? previous : entry), { durable: true });
              recoveryAttempts.set(matchId, previous.gameServerAttempt);
              continue;
            }
            const committed = this.interruptedMatchIds.has(matchId) ? undefined
              : await this.reconcileCommittedMatchIfPresent(rooms, room);
            if (committed) {
              if (committed.retryRequired) continue;
            } else {
              const shutdown = gameServerShutdown.get(matchId) ?? "not_observed";
              if (gameServerPresenceStopped.get(matchId) === false
                || (shutdown !== "stopped" && shutdown !== "not_observed")) continue;
              const managed = isServerManagedPhase(room.phase);
              const failureCause = managed ? await this.serverExitFailureCause(matchId, room.gameServerAttempt) : "other";
              const rolledBackRoom = await this.restoreTerminalMatchDatabase(rooms, room, { allowMissingBackup: true });
              if (!rolledBackRoom) continue;
              const failed = asFailedRoom(rolledBackRoom, this.now(), failureCause);
              const outbox = await this.deps.store.listPendingMatchFailedEvents();
              const event = this.failedMatchEventOutboxEntry(failed, "match_failed");
              const locked = (await this.deps.store.listParties()).some((party) => party.lockedMatchId === matchId);
              const events = (room.phase !== "failed" || locked) && !outbox.some((entry) => entry.eventId === event.eventId)
                ? [event] : [];
              await this.deps.store.saveRoomsAndPendingMatchFailedEvents(
                rooms.map((candidate) => candidate.id === matchId ? failed : candidate), events,
              );
              if (room.phase !== "failed") failedMatchIds.push(matchId);
              if (room.gameServerAttempt && this.deps.executor?.settleMatchDemos &&
                  !this.settledDemoMatchIds.has(gameServerRecordKey(room.id, room.gameServerAttempt))) continue;
              this.applyFailedPlayerPolicy(failed);
              if (!await this.discardMatchDatabaseBackup(matchId)) continue;
              await this.deleteFailedMatchArtifacts(matchId);
              if (await this.unlockPartyForRoom(failed, failed.terminalStateAt) && failed.partyId) {
                unlockedPartyIds.push(failed.partyId);
              }
            }
          } else {
            const parties = await this.deps.store.listParties();
            const pendingParty = parties.find((party) => party.lockedMatchId === matchId && getPendingPreparation(party));
            const hasBackup = await this.databaseBackupExists(matchId);
            if (hasBackup && !pendingParty) {
              process.stderr.write(`Interrupted recovery requires preload evidence for orphan ${matchId}\\n`);
              continue;
            }
            if (await this.deps.records?.readCompletedMatch?.(matchId)) {
              if (hasBackup || parties.some(party => party.lockedMatchId === matchId)) continue;
            } else {
              if (hasBackup && !await this.discardMatchDatabaseBackup(matchId)) continue;
              await this.deleteFailedMatchArtifacts(matchId);
              const protectedIds = new Set([
                ...await this.deps.store.listPendingBackupCleanupMatchIds(),
                ...parties.flatMap((party) => party.lockedMatchId ? [party.lockedMatchId] : []),
              ]);
              protectedIds.delete(matchId);
              unlockedPartyIds.push(...await this.unlockOrphanedPendingParties(this.now(), protectedIds));
            }
          }
          const indexed = await this.deps.store.listPendingBackupCleanupMatchIds();
          await this.deps.store.savePendingBackupCleanupMatchIds(indexed.filter((id) => id !== matchId));
          pendingCleanupMatchIds.delete(matchId);
        } catch (error) {
          recoveryError ??= error;
          process.stderr.write(`Interrupted recovery remains pending for ${matchId}: ${error instanceof Error ? error.message : String(error)}\n`);
        }
      }
      try {
        await this.emitOccupancyUpdated();
      } catch (error) {
        process.stderr.write(`Failed to publish interrupted recovery occupancy: ${error instanceof Error ? error.message : String(error)}\n`);
      }
      return { failedMatchIds, unlockedPartyIds: [...new Set(unlockedPartyIds)], pendingCleanupMatchIds: [...new Set([...pendingCleanupMatchIds, ...pendingExits])] };
    });
    for (const matchId of scope) {
      const attempt = recoveryAttempts.get(matchId);
      const key = interruptedRecoveryKey(matchId, attempt);
      if (!summary.pendingCleanupMatchIds.includes(matchId)) {
        const timer = this.staleCompensationRetryTimers.get(key);
        if (timer) this.clearTimeoutFn(timer);
        this.staleCompensationRetryTimers.delete(key);
        this.staleCompensationAttempts.delete(key);
        continue;
      }
      this.scheduleInterruptedMatchRecovery(matchId, attempt, "Interrupted match recovery");
    }
    if (recoveryError && !onlyMatchIds) throw recoveryError;
    await this.deliverPendingFailedMatchEvents();
    for (const id of scope) if (!summary.pendingCleanupMatchIds.includes(id)) this.retentionScheduler?.request(id);
    return summary;
  }

  async resumePendingTimeouts(): Promise<void> {
    const pending = new Set(await this.deps.store.listPendingBackupCleanupMatchIds());
    await this.enqueueMutation(async () => {
      for (const candidate of await this.deps.store.listRooms()) {
        if (pending.has(candidate.id)) continue;
        if (candidate.phase === "ready" && (!candidate.mapSelection
          || !Number.isFinite(Date.parse(candidate.readyStartsAt ?? ""))
          || !Number.isFinite(Date.parse(candidate.readyDeadlineAt ?? ""))
          || Date.parse(candidate.readyDeadlineAt!) <= Date.parse(candidate.readyStartsAt!))) {
          await this.failMatchRoom(await this.deps.store.listRooms(), candidate, "match_failed");
        }
      }
    });
    const { rooms, resumedParties } = await this.enqueueMutation(async () => {
      const [rooms, parties] = await Promise.all([
        this.deps.store.listRooms(),
        this.deps.store.listParties(),
      ]);
      const resumedParties = parties.map((party) => {
        if (party.lockedMatchId && pending.has(party.lockedMatchId)) return party;
        const room = rooms.find((entry) => entry.id === party.lockedMatchId && entry.partyId === party.id && !isTerminalMatchPhase(entry.phase));
        if (room && (getPendingPreparation(party) || party.draft || party.matchmakingPendingAt)) {
          return { ...party, status: "matchmaking" as const, pendingPreparation: undefined, preload: undefined, draft: undefined, matchmakingPendingAt: undefined, matchmakingDev: undefined, matchmakingForcedBalance: undefined };
        }
        if (!party.matchmakingPendingAt || (getPendingPreparation(party) && party.lockedMatchId)) return party;
        return { ...party, matchmakingPendingAt: undefined, matchmakingDev: undefined, matchmakingForcedBalance: undefined, lockedMatchId: undefined, updatedAt: this.now() };
      });
      if (resumedParties.some((party, index) => party !== parties[index])) {
        await this.deps.store.saveParties(resumedParties);
      }
      return { rooms, resumedParties };
    });

    for (const party of resumedParties) {
      if (party.lockedMatchId && pending.has(party.lockedMatchId)) continue;
      if (getPendingPreparation(party) && !getPendingPreparation(party)?.cancelled && party.lockedMatchId) {
        await this.cancelScheduledPartyMatchmaking(party.id, getPendingPreparation(party)!.deadlineAt, "match_failed");
        continue;
      }
      if (getPendingPreparation(party)?.cancelled) {
        await this.cancelScheduledPartyMatchmaking(party.id, getPendingPreparation(party)!.deadlineAt);
      } else {
        if (party.lockedMatchId && (getPendingPreparation(party) || rooms.some((room) => room.id === party.lockedMatchId && ["ready", "map_randomizing"].includes(room.phase)))) {
          this.ensureMatchTask(party.lockedMatchId);
        }
        const matchId = party.lockedMatchId;
        for (const accountId of party.memberAccountIds) {
          if (!matchId) continue;
          const current = (await this.deps.store.listParties()).find((entry) => entry.id === party.id);
          if (current?.lockedMatchId !== matchId) break;
          if (this.isConfirmedOffline(accountId)) {
            await this.handleAccountOffline(accountId, matchId);
          } else {
            this.scheduleRecoveredOfflineCheck(accountId, matchId);
          }
        }
      }
    }
    // Reconciliation may have advanced or cancelled a persisted stage.
    for (const room of await this.deps.store.listRooms()) {
      if (pending.has(room.id)) continue;
      if (room.phase === "ready" && room.ready?.length && room.ready.every((entry) => entry.ready)) {
        await this.acceptReady(room.ready[0]!.accountId, room.id, undefined, "automatic");
      } else {
        this.scheduleMapReveal(room);
        this.scheduleReadyTimeout(room);
      }
    }
    for (const party of await this.deps.store.listParties()) {
      if (party.lockedMatchId && pending.has(party.lockedMatchId)) continue;
      this.schedulePartyMatchmakingStart(party);
    }
  }
  createParty(ownerAccountId: string): Promise<PublicPartyRecord> {
    return this.enqueueMutation(async () => {
      await this.requireAccount(ownerAccountId);
      const parties = await this.deps.store.listParties();
      const existing = parties.find((candidate) => candidate.memberAccountIds.includes(ownerAccountId));
      if (existing) return this.toPlayerPublicParty(existing);
      const now = this.now();
      const party: PartyRecord = {
        id: this.idFactory(),
        ownerAccountId,
        memberAccountIds: [ownerAccountId],
        createdAt: now,
        updatedAt: now,
        status: "open",
      };

      await this.deps.store.saveParties([...parties, party]);
      await this.expirePendingInvitationsForAccount(ownerAccountId);
      const publicParty = await this.toPlayerPublicParty(party);
      await this.emitPartyUpdated(publicParty);
      return publicParty;
    });
  }

  async getPartyForAccount(accountId: string): Promise<PublicPartyRecord | undefined> {
    await this.requireAccount(accountId);
    const parties = await this.deps.store.listParties();
    const party = parties.find((candidate) => candidate.memberAccountIds.includes(accountId) && !isSoloOpenParty(candidate));
    return party ? this.toPlayerPublicParty(party) : undefined;
  }

  joinParty(partyId: string, accountId: string): Promise<PublicPartyRecord> {
    return this.enqueueMutation(async () => {
      await this.requireAccount(accountId);
      const parties = await this.deps.store.listParties();
      const party = parties.find((candidate) => candidate.id === partyId);
      if (!party) throw new Error(`party not found: ${partyId}`);
      this.requireOpenParty(party);
      if (party.memberAccountIds.includes(accountId)) return this.toPlayerPublicParty(party);
      if (parties.some((candidate) => candidate.id !== party.id && candidate.memberAccountIds.includes(accountId) && !isSoloOpenParty(candidate))) {
        throw new Error("account is already in another party");
      }
      const invitations = await this.deps.store.listInvitations();
      const invitation = invitations.find(
        (candidate) => candidate.partyId === partyId && candidate.toAccountId === accountId && candidate.status === "pending",
      );
      if (!invitation) throw new Error("party invitation required");
      if (party.memberAccountIds.length >= MAX_PARTY_HUMANS) throw new Error("party is full");

      const resolvedAt = this.now();
      const updated = { ...party, memberAccountIds: [...party.memberAccountIds, accountId], updatedAt: resolvedAt };
      const resolvedInvitations = this.resolveAcceptedInvitationAndExpireOthers(invitations, invitation, resolvedAt);
      await this.deps.store.saveParties(
        parties
          .filter((candidate) => candidate.id === partyId || !candidate.memberAccountIds.includes(accountId) || !isSoloOpenParty(candidate))
          .map((candidate) => (candidate.id === partyId ? updated : candidate)),
      );
      await this.deps.store.saveInvitations(resolvedInvitations);
      await this.emitResolvedInvitations(invitations, resolvedInvitations);
      const publicParty = await this.toPlayerPublicParty(updated);
      await this.emitPartyUpdated(publicParty);
      return publicParty;
    });
  }

  async leaveParty(accountId: string): Promise<void> {
    const snapshot = (await this.deps.store.listParties()).find((entry) => entry.memberAccountIds.includes(accountId));
    if (snapshot && getPendingPreparation(snapshot)) await this.cancelScheduledPartyMatchmaking(snapshot.id, getPendingPreparation(snapshot)!.deadlineAt);
    return this.enqueueMutation(async () => {
      const parties = await this.deps.store.listParties();
      const party = parties.find((candidate) => candidate.memberAccountIds.includes(accountId));
      if (!party) return;
      this.requireOpenParty(party);

      const remainingMemberIds = party.memberAccountIds.filter((memberId) => memberId !== accountId);
      const ownerLeft = party.ownerAccountId === accountId;
      const nextParty: PartyRecord | undefined = remainingMemberIds.length > 0
        ? {
            ...party,
            ownerAccountId: ownerLeft ? remainingMemberIds[0]! : party.ownerAccountId,
            memberAccountIds: remainingMemberIds,
            matchmakingPendingAt: undefined,
            lockedMatchId: undefined,
            pendingPreparation: undefined, preload: undefined,
            matchmakingDev: undefined, matchmakingForcedBalance: undefined,
            updatedAt: this.now(),
          }
        : undefined;
      const updated = nextParty
        ? parties.map((candidate) => (candidate.id === party.id ? nextParty : candidate))
        : parties.filter((candidate) => candidate.id !== party.id);

      await this.deps.store.saveParties(updated);
      this.clearPartyMatchmakingTimeout(party.id);
      if (ownerLeft) await this.expirePendingInvitationsForParty(party.id);
      await this.emit({ type: "party_updated", accountIds: [accountId, ...remainingMemberIds], party: nextParty ?? null });
      if (party.matchmakingPendingAt) await this.emitOccupancyUpdated();
    });
  }

  async handleAccountOffline(
    accountId: string,
    expectedMatchId?: string,
    shouldContinue: () => boolean = () => true,
  ): Promise<void> {
    const action = await this.enqueueMutation(async () => {
      if (!shouldContinue()) return;
      const activeParties = await this.deps.store.listParties();
      if (!shouldContinue()) return;
      const activeParty = activeParties.find((p) => p.memberAccountIds.includes(accountId) && p.lockedMatchId);
      if (expectedMatchId && activeParty?.lockedMatchId !== expectedMatchId) return;
      if (activeParty) {
        const rooms = await this.deps.store.listRooms();
        if (!shouldContinue()) return;
        const room = rooms.find((r) => r.id === activeParty.lockedMatchId);
        if (activeParty.matchmakingPendingAt) {
          if (activeParty.memberAccountIds.every((id) => this.isConfirmedOffline(id))) return { cancel: activeParty.id, deadline: getPendingPreparation(activeParty)?.deadlineAt };
          return;
        }
        if (room && ["ready", "map_randomizing"].includes(room.phase)) {
          if (this.roomAudience(room).every((id) => this.isConfirmedOffline(id))) {
            await this.failMatchRoom(rooms, room, "match_failed", undefined, shouldContinue);
          } else if (room.phase === "ready" && this.isConfirmedOffline(accountId)) {
            if (room.readyDeadlineAt) return { ready: accountId, matchId: room.id };
          }
        }
        return;
      }
      await this.expirePendingInvitationsForAccount(accountId);
      if (!shouldContinue()) return;
      const parties = await this.deps.store.listParties();
      if (!shouldContinue()) return;
      const party = parties.find((candidate) => (
        candidate.memberAccountIds.includes(accountId)
        && (candidate.status ?? "open") === "open"
      ));
      if (!party) return;

      const remainingMemberIds = party.memberAccountIds.filter((memberId) => memberId !== accountId);
      const ownerLeft = party.ownerAccountId === accountId;
      const nextParty: PartyRecord | undefined = remainingMemberIds.length > 0
        ? {
            ...party,
            ownerAccountId: ownerLeft ? remainingMemberIds[0]! : party.ownerAccountId,
            memberAccountIds: remainingMemberIds,
            matchmakingPendingAt: undefined,
            lockedMatchId: undefined,
            pendingPreparation: undefined, preload: undefined,
            matchmakingDev: undefined, matchmakingForcedBalance: undefined,
            updatedAt: this.now(),
          }
        : undefined;
      const updated = nextParty
        ? parties.map((candidate) => (candidate.id === party.id ? nextParty : candidate))
        : parties.filter((candidate) => candidate.id !== party.id);

      if (!shouldContinue()) return;
      await this.deps.store.saveParties(updated);
      if (!shouldContinue()) {
        const restoreOpenParty = async (): Promise<void> => {
          if (this.shutdownRequested || this.backgroundTasksStopping) return;
          const persistedParties = await this.deps.store.listParties();
          const persistedParty = persistedParties.find((candidate) => candidate.id === party.id);
          const removalStillCurrent = nextParty
            ? persistedParty !== undefined && JSON.stringify(persistedParty) === JSON.stringify(nextParty)
            : persistedParty === undefined;
          const accountHasAnotherParty = persistedParties.some((candidate) => (
            candidate.id !== party.id && candidate.memberAccountIds.includes(accountId)
          ));
          if (!removalStillCurrent || accountHasAnotherParty) return;
          const restoredParties = persistedParty
            ? persistedParties.map((candidate) => (candidate.id === party.id ? party : candidate))
            : [...persistedParties, party];
          await this.deps.store.saveParties(restoredParties);
        };
        try {
          await restoreOpenParty();
        } catch (error) {
          process.stderr.write("Open-party reconnect compensation failed for " + party.id + ": " + String(error) + "\n");
          this.scheduleStaleCompensationRetry(
            "open-party:" + party.id + ":" + accountId + ":" + party.updatedAt,
            "Open-party reconnect compensation",
            async () => { await this.enqueueMutation(restoreOpenParty); },
          );
        }
        return;
      }
      this.clearPartyMatchmakingTimeout(party.id);
      if (ownerLeft) await this.expirePendingInvitationsForParty(party.id);
      await this.emit({ type: "party_updated", accountIds: [accountId, ...remainingMemberIds], party: nextParty ?? null });
      if (party.matchmakingPendingAt) await this.emitOccupancyUpdated();
    });
    if (!shouldContinue()) return;
    if (action?.cancel) await this.cancelScheduledPartyMatchmaking(action.cancel, action.deadline, undefined, shouldContinue);
    if (action?.ready) await this.acceptReady(action.ready, action.matchId, shouldContinue, "automatic");
  }

  private clearRecoveredOfflineTimers(matchId?: string): void {
    for (const [accountId, entry] of this.recoveredOfflineTimers) {
      if (matchId && entry.matchId !== matchId) continue;
      this.clearTimeoutFn(entry.timeout);
      this.recoveredOfflineTimers.delete(accountId);
    }
  }

  private scheduleRecoveredOfflineCheck(accountId: string, matchId: string, retryDelayMs?: number): void {
    if (this.shutdownRequested) return;
    const existing = this.recoveredOfflineTimers.get(accountId);
    if (existing) {
      this.clearTimeoutFn(existing.timeout);
      this.recoveredOfflineTimers.delete(accountId);
    }
    const state = this.deps.presence?.get(accountId);
    if (!state || state.online) return;
    const lastSeenAt = state.lastSeenAt;
    const remainingMs = retryDelayMs ?? (lastSeenAt ? Date.parse(lastSeenAt) + 8000 - Date.parse(this.now()) : 0);
    if (!Number.isFinite(remainingMs)) return;
    const timeout = this.setTimeoutFn(() => {
      if (this.recoveredOfflineTimers.get(accountId)?.timeout !== timeout) return;
      this.recoveredOfflineTimers.delete(accountId);
      if (this.shutdownRequested) return;
      const currentState = this.deps.presence?.get(accountId);
      if (!currentState || currentState.online) return;
      if (currentState.lastSeenAt !== lastSeenAt || !this.isConfirmedOffline(accountId)) {
        this.scheduleRecoveredOfflineCheck(accountId, matchId);
        return;
      }
      const task = this.retryRecoveredOfflineHandling(accountId, matchId, lastSeenAt);
      this.cleanupTasks.add(task);
      void task.finally(() => this.cleanupTasks.delete(task));
    }, Math.max(0, remainingMs));
    if (this.unrefReadyTimeouts) timeout.unref?.();
    this.recoveredOfflineTimers.set(accountId, { matchId, timeout });
  }

  private async retryRecoveredOfflineHandling(
    accountId: string,
    matchId: string,
    expectedLastSeenAt: string | undefined,
  ): Promise<void> {
    try {
      await this.handleAccountOffline(accountId, matchId);
      return;
    } catch (error) {
      process.stderr.write("Recovered offline handling failed for " + accountId + " in " + matchId + ": " + String(error) + "\n");
    }

    if (this.shutdownRequested) return;
    let state = this.deps.presence?.get(accountId);
    if (!state || state.online) return;
    if (state.lastSeenAt !== expectedLastSeenAt) {
      this.scheduleRecoveredOfflineCheck(accountId, matchId);
      return;
    }

    try {
      const parties = await this.deps.store.listParties();
      const party = parties.find((entry) => (
        entry.lockedMatchId === matchId && entry.memberAccountIds.includes(accountId)
      ));
      if (!party) return;
      if (!party.matchmakingPendingAt) {
        const rooms = await this.deps.store.listRooms();
        if (!rooms.some((room) => (
          room.id === matchId && ["ready", "map_randomizing"].includes(room.phase)
        ))) return;
      }
    } catch (error) {
      process.stderr.write("Could not verify recovered offline work for " + accountId + " in " + matchId + ": " + String(error) + "\n");
    }

    if (this.shutdownRequested) return;
    state = this.deps.presence?.get(accountId);
    if (!state || state.online) return;
    if (state.lastSeenAt !== expectedLastSeenAt || !this.isConfirmedOffline(accountId)) {
      this.scheduleRecoveredOfflineCheck(accountId, matchId);
      return;
    }
    if (this.recoveredOfflineTimers.has(accountId)) return;
    this.scheduleRecoveredOfflineCheck(accountId, matchId, 1000);
  }

  private isConfirmedOffline(accountId: string): boolean {
    const state = this.deps.presence?.get(accountId);
    return Boolean(state && !state.online && (!state.lastSeenAt || Date.parse(this.now()) - Date.parse(state.lastSeenAt) >= 8000));
  }

  async isMatchmakingParticipant(accountId: string): Promise<boolean> {
    const parties = await this.deps.store.listParties();
    const party = parties.find((entry) => entry.memberAccountIds.includes(accountId) && entry.lockedMatchId);
    if (!party || getPendingPreparation(party)?.cancelled) return false;
    if (getPendingPreparation(party)) return true;
    return (await this.deps.store.listRooms()).some((room) => room.id === party.lockedMatchId && !isTerminalMatchPhase(room.phase));
  }

  updateGameServerPresence(matchId: string, steam64s: readonly string[], attempt?: GameServerAttempt): Promise<void> {
    return this.enqueueMutation(async () => {
      const room = (await this.deps.store.listRooms()).find((candidate) => (
        candidate.id === matchId && !isTerminalMatchPhase(candidate.phase)
      ));
      if (!room || !this.deps.presence || !sameGameServerAttempt(room.gameServerAttempt, attempt)) return;

      const activeSteam64s = new Set(steam64s.filter((steam64) => steam64.trim().length > 0));
      const inGameAccountIds = this.humanParticipantsForRoom(room)
        .filter((participant) => participant.steam64 && activeSteam64s.has(participant.steam64))
        .map((participant) => participant.accountId as string);
      await this.publishGamePresenceChanges(this.deps.presence.replaceInGameAccounts(inGameAccountIds));
    });
  }

  inviteToParty(ownerAccountId: string, toAccountId: string): Promise<PartyInvitationDto> {
    return this.enqueueMutation(async () => {
      await this.requireAccount(toAccountId);
      const parties = await this.deps.store.listParties();
      const party = parties.find((candidate) => candidate.memberAccountIds.includes(ownerAccountId));
      if (!party) throw new Error(`party not found for owner: ${ownerAccountId}`);
      if (party.ownerAccountId !== ownerAccountId) throw new Error("party owner required");
      this.requireOpenParty(party);
      if (party.memberAccountIds.length >= MAX_PARTY_HUMANS) throw new Error("party is full");
      if (party.memberAccountIds.includes(toAccountId)) throw new Error("account is already a party member");
      if (parties.some((candidate) => candidate.id !== party.id && candidate.memberAccountIds.includes(toAccountId) && !isSoloOpenParty(candidate))) {
        throw new Error("account is already in another party");
      }
      const invitations = await this.timeoutOverduePartyInvites(await this.deps.store.listInvitations());
      if (invitations.some((candidate) => candidate.partyId === party.id && candidate.toAccountId === toAccountId && candidate.status === "pending")) {
        throw new Error("party invitation already pending");
      }

      const friendList = await this.deps.friends?.listFriends(ownerAccountId);
      const friend = friendList?.friends.find((candidate) => candidate.accountId === toAccountId);
      if (!friend) throw new Error("party invite target is not a friend");
      if (this.deps.presence?.get(toAccountId).inGame) throw new Error("party invitation target is in game");

      const invitation: PartyInvitationRecord = {
        id: this.idFactory(),
        partyId: party.id,
        fromAccountId: ownerAccountId,
        toAccountId,
        status: "pending",
        createdAt: this.now(),
      };
      await this.deps.store.saveInvitations([...invitations, invitation]);
      this.schedulePartyInviteTimeout(invitation);
      const publicInvitation = await this.toPartyInvitationDto(invitation);
      await this.emit({ type: "party_invite_received", accountIds: [ownerAccountId, toAccountId], invitation: publicInvitation });
      return publicInvitation;
    });
  }

  acceptPartyInvite(accountId: string, invitationId: string): Promise<PublicPartyRecord> {
    return this.enqueueMutation(async () => {
      await this.requireAccount(accountId);
      const invitations = await this.timeoutOverduePartyInvites(await this.deps.store.listInvitations());
      const invitation = this.findInvitation(invitations, invitationId);
      if (invitation.toAccountId !== accountId) throw new Error("party invitation does not belong to account");
      if (invitation.status !== "pending") throw new Error("party invitation is not pending");

      const parties = await this.deps.store.listParties();
      const party = parties.find((candidate) => candidate.id === invitation.partyId);
      if (!party) throw new Error(`party not found: ${invitation.partyId}`);
      this.requireOpenParty(party);
      if (parties.some((candidate) => candidate.id !== party.id && candidate.memberAccountIds.includes(accountId) && !isSoloOpenParty(candidate))) {
        throw new Error("account is already in another party");
      }
      if (!party.memberAccountIds.includes(accountId) && party.memberAccountIds.length >= MAX_PARTY_HUMANS) throw new Error("party is full");

      const resolvedAt = this.now();
      const updated = party.memberAccountIds.includes(accountId)
        ? { ...party, updatedAt: resolvedAt }
        : { ...party, memberAccountIds: [...party.memberAccountIds, accountId], updatedAt: resolvedAt };
      const resolvedInvitations = this.resolveAcceptedInvitationAndExpireOthers(invitations, invitation, resolvedAt);
      await this.deps.store.saveParties(
        parties
          .filter((candidate) => candidate.id === party.id || !candidate.memberAccountIds.includes(accountId) || !isSoloOpenParty(candidate))
          .map((candidate) => (candidate.id === party.id ? updated : candidate)),
      );
      await this.deps.store.saveInvitations(resolvedInvitations);
      await this.emitResolvedInvitations(invitations, resolvedInvitations);
      const publicParty = await this.toPlayerPublicParty(updated);
      await this.emitPartyUpdated(publicParty);
      return publicParty;
    });
  }

  declinePartyInvite(accountId: string, invitationId: string): Promise<void> {
    return this.enqueueMutation(async () => {
      await this.requireAccount(accountId);
      const invitations = await this.timeoutOverduePartyInvites(await this.deps.store.listInvitations());
      const invitation = this.findInvitation(invitations, invitationId);
      if (invitation.toAccountId !== accountId) throw new Error("party invitation does not belong to account");
      if (invitation.status !== "pending") throw new Error("party invitation is not pending");

      const resolvedInvitation: PartyInvitationRecord = { ...invitation, status: "declined", resolvedAt: this.now() };
      const resolvedInvitations = invitations.map((candidate) => (candidate.id === invitation.id ? resolvedInvitation : candidate));
      await this.deps.store.saveInvitations(resolvedInvitations);
      await this.emitResolvedInvitations(invitations, resolvedInvitations);
    });
  }

  ignorePartyInvite(accountId: string, invitationId: string): Promise<void> {
    return this.enqueueMutation(async () => {
      await this.requireAccount(accountId);
      const invitations = await this.timeoutOverduePartyInvites(await this.deps.store.listInvitations());
      const invitation = this.findInvitation(invitations, invitationId);
      if (invitation.toAccountId !== accountId) throw new Error("party invitation does not belong to account");
      if (invitation.status !== "pending") throw new Error("party invitation is not pending");

      const resolvedInvitation: PartyInvitationRecord = { ...invitation, status: "timed_out", resolvedAt: this.now() };
      const resolvedInvitations = invitations.map((candidate) => (candidate.id === invitation.id ? resolvedInvitation : candidate));
      await this.deps.store.saveInvitations(resolvedInvitations);
      await this.emitResolvedInvitations(invitations, resolvedInvitations);
    });
  }

  listPlayerMarks(): Promise<PlayerMarkView[]> {
    return this.enqueueMutation(async () => {
      await this.applyTerminalPlayerPoliciesInQueue();
      return (await this.deps.accounts.listAccounts())
        .filter((account) => account.role === "player").map((account) => this.playerMarkView(account));
    });
  }

  setPlayerMarked(accountId: string, marked: boolean): Promise<PlayerMarkView> {
    return this.enqueueMutation(async () => {
      await this.applyTerminalPlayerPoliciesInQueue();
      const account = await this.deps.accounts.getById(accountId);
      if (!account || account.role !== "player") throw new Error(`account not found: ${accountId}`);
      this.deps.playerPolicies.setMarked(accountId, marked, this.now());
      return this.playerMarkView(account);
    });
  }

  private playerMarkView(account: AccountRecord): PlayerMarkView {
    const policy = this.deps.playerPolicies.get(account.id);
    return { accountId: account.id, username: account.username, displayName: account.displayName,
      steam64: account.steam64, abnormalStreak: policy.abnormalStreak, marked: policy.marked, markedAt: policy.markedAt };
  }

  private applyCompletedPlayerPolicy(
    matchId: string,
    committed: Pick<CompletedMatchRecord, "plan" | "result">,
  ): void {
    if (committed.plan.dev === true || !committed.plan.matchPolicy) return;
    this.deps.playerPolicies.applyOutcome(this.completedPolicyOutcome(matchId, committed), this.now());
  }

  private completedPolicyOutcome(
    matchId: string, committed: Pick<CompletedMatchRecord, "plan" | "result">,
  ): PlayerMatchPolicyOutcome {
    return {
      matchId, outcome: "completed", occurredAt: committed.result.completedAt, dev: committed.plan.dev === true,
      humanAccountIds: [...committed.plan.teamA.participants, ...committed.plan.teamB.participants]
        .filter((participant) => participant.kind === "human").map((participant) => participant.accountId ?? participant.id),
      context: committed.plan.matchPolicy,
    };
  }

  private requiresRoomPolicyReceipt(room: MatchRoomRecord): boolean {
    return (room.phase === "failed" || room.phase === "completed")
      && requiresPolicyReceipt(room.phase, room.dev === true, !!room.matchPolicy, room.failureCause);
  }

  private applyFailedPlayerPolicy(room: MatchRoomRecord): void {
    if (room.dev === true || !room.matchPolicy) return;
    if (!room.terminalStateAt) {
      if (!this.requiresRoomPolicyReceipt(room) && !this.deps.playerPolicies.hasReceipt(room.id)) return;
      throw new Error("Missing failed player policy terminal time");
    }
    this.deps.playerPolicies.applyOutcome(this.failedPolicyOutcome(room), this.now());
  }

  private failedPolicyOutcome(room: MatchRoomRecord): PlayerMatchPolicyOutcome {
    return {
      matchId: room.id, outcome: "failed", occurredAt: room.terminalStateAt ?? "", dev: room.dev === true,
      failureCause: room.failureCause ?? "other",
      humanAccountIds: this.humanParticipantsForRoom(room).map((participant) => participant.accountId ?? participant.id),
      context: room.matchPolicy,
    };
  }

  private async applyTerminalPlayerPolicyForRoom(room: MatchRoomRecord): Promise<void> {
    if (!isTerminalMatchPhase(room.phase)) return;
    const committed = this.interruptedMatchIds.has(room.id) ? undefined
      : await this.deps.records?.readCompletedMatch?.(room.id);
    if (committed) this.applyCompletedPlayerPolicy(room.id, committed);
    else if (room.phase === "failed" && (this.requiresRoomPolicyReceipt(room)
      || (room.dev !== true && room.matchPolicy && this.deps.playerPolicies.hasReceipt(room.id)))) {
      this.applyFailedPlayerPolicy(room);
    } else if (room.phase === "completed" && this.requiresRoomPolicyReceipt(room)
      && !this.deps.playerPolicies.hasReceipt(room.id)) throw new Error("Completed player policy authority unavailable");
  }

  private async applyTerminalPlayerPoliciesInQueue(): Promise<void> {
    for (const room of await this.deps.store.listRooms()) await this.applyTerminalPlayerPolicyForRoom(room);
  }

  async beginPartyMatchmaking(ownerAccountId: string, options: { dev?: boolean } = {}): Promise<PublicPartyRecord> {
    this.assertServiceAcceptingMatchmaking();
    const accepted = await this.enqueueMutation(async () => {
      this.assertServiceAcceptingMatchmaking();
      await this.applyTerminalPlayerPoliciesInQueue();
      const ownerAccount = await this.requireMatchmakingAccount(ownerAccountId);
      const parties = await this.deps.store.listParties();
      const party = parties.find((candidate) => candidate.memberAccountIds.includes(ownerAccountId));
      if (!party) throw new Error(`party not found for owner: ${ownerAccountId}`);
      if (party.ownerAccountId !== ownerAccountId) throw new Error("party owner required");
      if (getPendingPreparation(party)?.cancelled) throw new Error("match cancellation is in progress");
      const existingPendingCleanup = new Set(await this.deps.store.listPendingBackupCleanupMatchIds());
      if (party.lockedMatchId && existingPendingCleanup.has(party.lockedMatchId)) throw new Error("matchmaking is already active");
      if (party.lockedMatchId && (await this.deps.store.listRooms()).some((room) => room.id === party.lockedMatchId && !isTerminalMatchPhase(room.phase))) return this.toPlayerPublicParty(party);
      this.requireOpenParty(party, true);
      if (getPendingPreparation(party)?.cancelled) throw new Error("match cancellation is in progress");
      if (party.matchmakingPendingAt && getPendingPreparation(party) && party.lockedMatchId) return this.toPlayerPublicParty(party);
      await Promise.all(party.memberAccountIds.map((accountId) => this.requireMatchmakingAccount(accountId)));
      const pendingCleanupMatchIds = new Set(await this.deps.store.listPendingBackupCleanupMatchIds());
      if (await this.hasActiveMatchmaking(await this.deps.store.listRooms(), parties, { pendingCleanupMatchIds })) {
        throw new Error("matchmaking is already active");
      }

      this.assertServiceAcceptingMatchmaking();
      const now = this.now();
      const updatedParty: PartyRecord = {
        ...party,
        matchmakingPendingAt: now,
        lockedMatchId: this.idFactory(),
        pendingPreparation: { deadlineAt: new Date(Date.parse(now) + PREPARATION_TIMEOUT_MS).toISOString() },
        preload: undefined,
        matchmakingDev: options.dev === true && ownerAccount.dev === true ? true : undefined,
        matchmakingForcedBalance: !(options.dev === true && ownerAccount.dev === true) && this.deps.playerPolicies.get(party.ownerAccountId).marked,
        updatedAt: now,
      };
      await this.deps.store.saveParties(parties.map((candidate) => (candidate.id === party.id ? updatedParty : candidate)));
      this.ensureMatchTask(updatedParty.lockedMatchId!);
      this.schedulePartyMatchmakingStart(updatedParty);
      const publicParty = await this.toPlayerPublicParty(updatedParty);
      await this.emitPartyUpdated(publicParty);
      await this.emitOccupancyUpdated();
      return publicParty;
    });
    this.assertServiceAcceptingMatchmaking();
    try { await this.ensurePendingDraft(accepted.id, accepted.lockedMatchId!); }
    catch (error) {
      await this.cancelScheduledPartyMatchmaking(accepted.id, undefined, "match_failed", undefined, accepted.lockedMatchId);
      throw error;
    }
    const current = (await this.deps.store.listParties()).find((party) => party.id === accepted.id);
    if (!current || current.lockedMatchId !== accepted.lockedMatchId || getPendingPreparation(current)?.cancelled) throw new Error("match preparation is not active");
    try {
      await this.startPartyMatchmaking(ownerAccountId, {}, accepted.lockedMatchId);
    } catch (error) {
      const rooms = await this.deps.store.listRooms();
      const room = rooms.find((entry) => entry.id === accepted.lockedMatchId);
      if (room && !isTerminalMatchPhase(room.phase)) {
        await this.enqueueMutation(async () => {
          const currentRooms = await this.deps.store.listRooms();
          const currentRoom = currentRooms.find((entry) => entry.id === accepted.lockedMatchId);
          if (currentRoom && !isTerminalMatchPhase(currentRoom.phase)) await this.failMatchRoom(currentRooms, currentRoom, "match_failed");
        });
      } else if (!room) await this.cancelScheduledPartyMatchmaking(accepted.id, undefined, "match_failed", undefined, accepted.lockedMatchId);
      throw error;
    }
    return this.toPlayerPublicParty((await this.deps.store.listParties()).find((party) => party.id === accepted.id)!);
  }

  async cancelPartyMatchmaking(ownerAccountId: string): Promise<PublicPartyRecord | undefined> {
    const party = await this.enqueueMutation(async () => {
      const found = (await this.deps.store.listParties()).find((entry) => entry.memberAccountIds.includes(ownerAccountId));
      if (found && found.ownerAccountId !== ownerAccountId) throw new Error("party owner required");
      const pending = getPendingPreparation(found);
      if (found && pending) {
        const updated = { ...found, pendingPreparation: { deadlineAt: pending.deadlineAt, cancelled: true }, preload: undefined };
        const parties = await this.deps.store.listParties();
        await this.deps.store.saveParties(parties.map((entry) => entry.id === found.id ? updated : entry));
        return updated;
      }
      return found;
    });
    if (!party) return undefined;
    if (getPendingPreparation(party)) await this.cancelScheduledPartyMatchmaking(party.id, getPendingPreparation(party)!.deadlineAt);
    const current = (await this.deps.store.listParties()).find((entry) => entry.id === party.id);
    return current ? this.toPlayerPublicParty(current) : undefined;
  }

  startPartyMatchmaking(ownerAccountId: string, _options: { dev?: boolean } = {}, expectedMatchId?: string): Promise<PublicMatchRoomRecord> {
    this.assertServiceAcceptingMatchmaking();
    return this.enqueueMutation(async () => {
      this.assertServiceAcceptingMatchmaking();
      await this.requireMatchmakingAccount(ownerAccountId);
      const parties = await this.deps.store.listParties();
      const party = parties.find((candidate) => candidate.memberAccountIds.includes(ownerAccountId));
      if (!party) throw new Error(`party not found for owner: ${ownerAccountId}`);
      if (party.ownerAccountId !== ownerAccountId) throw new Error("party owner required");
      if (expectedMatchId && party.lockedMatchId !== expectedMatchId) throw new Error("match preparation is not active");
      const pendingCleanupMatchIds = new Set(await this.deps.store.listPendingBackupCleanupMatchIds());
      const existingRooms = await this.deps.store.listRooms();
      const lockedRoom = party.lockedMatchId
        ? existingRooms.find((candidate) => (
            candidate.id === party.lockedMatchId
            && candidate.partyId === party.id
            && !isTerminalMatchPhase(candidate.phase)
          ))
        : undefined;
      if (lockedRoom) {
        if (getPendingPreparation(party) || party.draft || party.matchmakingPendingAt) {
          this.assertServiceAcceptingMatchmaking();
          const updated = { ...party, status: "matchmaking" as const, pendingPreparation: undefined, preload: undefined, draft: undefined, matchmakingPendingAt: undefined, matchmakingDev: undefined, matchmakingForcedBalance: undefined };
          await this.deps.store.saveParties(parties.map((entry) => entry.id === party.id ? updated : entry));
          this.clearPartyMatchmakingTimeout(party.id);
        }
        return this.toPlayerPublicRoom(lockedRoom, ownerAccountId);
      }
      this.requireOpenParty(party, true);
      if (!party.draft || !getPendingPreparation(party) || getPendingPreparation(party)?.cancelled || !party.lockedMatchId || !party.memberAccountIds.some((id) => !this.isConfirmedOffline(id))) throw new Error("match preparation is incomplete");
      if (Date.parse(getPendingPreparation(party)!.deadlineAt) <= Date.parse(this.now())) throw new Error("match preparation expired");
      const useDev = party.matchmakingDev === true;
      if (party.memberAccountIds.length > MAX_PARTY_HUMANS) throw new Error("party is full");
      await Promise.all(party.memberAccountIds.map((accountId) => this.requireMatchmakingAccount(accountId)));
      if (await this.hasActiveMatchmaking(existingRooms, parties, { allowedPendingPartyId: party.id, pendingCleanupMatchIds })) {
        throw new Error("matchmaking is already active");
      }

      const { mapSelection } = party.draft;
      const [teamA, teamB] = await Promise.all([
        this.withRankmeStandings(party.draft.teamA),
        this.withRankmeStandings(party.draft.teamB),
      ]);
      const startedAt = this.now();
      const participants = [...teamA.participants, ...teamB.participants];
      const humans = participants.filter((participant) => participant.kind === "human");
      const humanAccountIds = humans.map((participant) => participant.accountId ?? participant.id);
      const room: MatchRoomRecord = {
        matchPolicy: { forcedBalance: !useDev && party.matchmakingForcedBalance === true, manualReadyAccountIds: [] },
        id: party.lockedMatchId,
        mapSelection,
        phase: "ready",
        databaseWriteStarted: false,
        ...(useDev ? { dev: true as const } : {}),
        teamA,
        teamB,
        humanAccountIds,
        botParticipantIds: participants.filter((participant) => participant.kind === "bot").map((participant) => participant.id),
        ready: this.buildReadyStates(humans).map((entry) => this.isConfirmedOffline(entry.accountId) ? { ...entry, ready: true, respondedAt: startedAt } : entry),
        readyStartsAt: new Date(Date.parse(startedAt) + FLOW_START_LEAD_MS).toISOString(),
        readyDeadlineAt: new Date(Date.parse(startedAt) + FLOW_START_LEAD_MS + READY_TIMEOUT_MS).toISOString(),
        partyId: party.id,
        createdAt: startedAt,
      };
      const updatedParty: PartyRecord = {
        ...party,
        status: "matchmaking",
        lockedMatchId: room.id,
        matchmakingPendingAt: undefined,
        pendingPreparation: undefined, preload: undefined,
        draft: undefined,
        matchmakingDev: undefined, matchmakingForcedBalance: undefined,
        updatedAt: startedAt,
      };
      const rooms = [...existingRooms, room];

      this.assertServiceAcceptingMatchmaking();
      await this.deps.store.saveRooms(rooms);
      this.assertServiceAcceptingMatchmaking();
      await this.deps.store.saveParties(parties.map((candidate) => (candidate.id === party.id ? updatedParty : candidate)));
      this.clearPartyMatchmakingTimeout(party.id);
      await this.expirePendingInvitationsForParty(party.id);
      this.scheduleReadyTimeout(room);
      const publicParty = await this.toPlayerPublicParty(updatedParty);
      await this.emitReadyRoomCreatedPerAccount(room);
      await this.emit(this.toReadyEvent("ready_check_started", room));
      await this.emitPartyUpdated(publicParty);
      await this.emitOccupancyUpdated();
      return this.toPlayerPublicRoom(room, ownerAccountId);
    });
  }

  enqueue(input: { accountId: string; partyId?: string }): Promise<QueueEntry[]> {
    return this.enqueueMutation(async () => {
      this.assertServiceAcceptingMatchmaking();
      await this.requireMatchmakingAccount(input.accountId);
      if (input.partyId) throw new Error("party matchmaking must be started by owner");
      const parties = await this.deps.store.listParties();
      if (parties.some((party) => party.memberAccountIds.includes(input.accountId))) {
        throw new Error("party matchmaking must be started by owner");
      }

      const queue = await this.deps.store.listQueue();
      const queuedAccountIds = new Set(queue.map((entry) => entry.accountId));
      const added = queuedAccountIds.has(input.accountId) ? [] : [{ accountId: input.accountId, queuedAt: this.now() }];
      const updated = [...queue, ...added];

      await this.deps.store.saveQueue(updated);
      await this.emit({
        type: "queue_updated",
        accountIds: [input.accountId],
        queue: updated.filter((entry) => entry.accountId === input.accountId),
      });
      return updated;
    });
  }
  cancelQueue(accountId: string): Promise<QueueEntry[]> {
    return this.enqueueMutation(async () => {
      const updated = (await this.deps.store.listQueue()).filter((entry) => entry.accountId !== accountId);
      await this.deps.store.saveQueue(updated);
      await this.emit({ type: "queue_updated", accountIds: [accountId], queue: [] });
      return updated;
    });
  }





  private async requireReadyResponseWindow(rooms: MatchRoomRecord[], room: MatchRoomRecord, accountId: string): Promise<void> {
    if (!room.readyStartsAt || !room.readyDeadlineAt) throw new Error("ready check has not started");
    const now = Date.parse(this.now());
    const startsAt = Date.parse(room.readyStartsAt);
    const deadlineAt = Date.parse(room.readyDeadlineAt);
    if (!Number.isFinite(startsAt) || !Number.isFinite(deadlineAt) || deadlineAt <= startsAt || now >= deadlineAt) {
      await this.failMatchRoom(rooms, room, "match_failed");
      throw new Error("ready check expired");
    }
    if (now < startsAt && !this.isConfirmedOffline(accountId)) throw new Error("ready check has not started");
  }

  acceptReady(accountId: string, matchId: string, shouldContinue?: () => boolean, source: "manual" | "automatic" = "manual"): Promise<PublicMatchRoomRecord | undefined> {
    return this.enqueueMutation(async () => {
      if (this.startupRecoveryPending && source === "manual") throw new Error("matchmaking is already active");
      const stillCurrent = () => !shouldContinue || shouldContinue();
      if (!stillCurrent()) return undefined;
      await this.requireAccount(accountId);
      if (!stillCurrent()) return undefined;
      const rooms = await this.deps.store.listRooms();
      if (!stillCurrent()) return undefined;
      const room = rooms.find((candidate) => candidate.id === matchId && this.roomAudience(candidate).includes(accountId));
      if (!room) throw new Error(`ready room not found for account: ${accountId}`);
      const alreadyAccepted = room.ready?.some((entry) => entry.accountId === accountId && entry.ready) === true;
      if (alreadyAccepted && (room.phase !== "ready" || room.ready?.some((entry) => !entry.ready))) return this.toPlayerPublicRoom(room, accountId);
      if (!alreadyAccepted) {
        if (room.phase !== "ready") throw new Error("match room is closed");
        await this.requireReadyResponseWindow(rooms, room, accountId);
      }
      if (!stillCurrent()) return undefined;

      const acceptedAt = this.now();
      const ready = (room.ready ?? []).map((entry) => {
        if (entry.accountId !== accountId) return entry;
        if (entry.ready) return entry;
        return { ...entry, ready: true, respondedAt: acceptedAt };
      });
      const updatedReadyRoom: MatchRoomRecord = {
        ...room, ready,
        ...(!alreadyAccepted && source === "manual" && room.matchPolicy ? { matchPolicy: { ...room.matchPolicy,
          manualReadyAccountIds: [...new Set([...room.matchPolicy.manualReadyAccountIds, accountId])] } } : {}),
      };
      const updatedRooms = rooms.map((candidate) => (candidate.id === room.id ? updatedReadyRoom : candidate));
      if (!stillCurrent()) return undefined;
      if (!alreadyAccepted) await this.deps.store.saveRooms(updatedRooms);
      if (!stillCurrent()) {
        const rollbackReadyAcceptance = async (): Promise<void> => {
          if (this.shutdownRequested || this.backgroundTasksStopping) return;
          const persistedRooms = await this.deps.store.listRooms();
          const persistedRoom = persistedRooms.find((candidate) => candidate.id === room.id);
          if (persistedRoom && JSON.stringify(persistedRoom) === JSON.stringify(updatedReadyRoom)) {
            await this.deps.store.saveRooms(persistedRooms.map((candidate) => (candidate.id === room.id ? room : candidate)));
          }
        };
        try {
          await rollbackReadyAcceptance();
        } catch (error) {
          process.stderr.write("Stale ready acceptance compensation failed for " + room.id + ": " + String(error) + "\n");
          this.scheduleStaleCompensationRetry(
            "ready-accept:" + room.id + ":" + accountId + ":" + acceptedAt,
            "Ready acceptance compensation",
            async () => { await this.enqueueMutation(rollbackReadyAcceptance); },
          );
        }
        return undefined;
      }
      if (ready.some((entry) => !entry.ready)) {
        await this.emit(this.toReadyEvent("ready_check_updated", updatedReadyRoom));
        return this.toPlayerPublicRoom(updatedReadyRoom, accountId);
      }

      try {
        await this.emit(this.toReadyEvent("ready_check_updated", updatedReadyRoom));
        if (!room.mapSelection) return this.toPublicRoom(await this.failMatchRoom(updatedRooms, updatedReadyRoom, "match_failed"));
        const mapSelection: MatchMapSelectionState = { ...room.mapSelection, startedAt: new Date(Date.parse(acceptedAt) + FLOW_START_LEAD_MS).toISOString(), revealAt: new Date(Date.parse(acceptedAt) + FLOW_START_LEAD_MS + MAP_RANDOMIZATION_MS).toISOString() };
        const randomizingRoom: MatchRoomRecord = {
          ...updatedReadyRoom,
          phase: "map_randomizing",
          readyDeadlineAt: undefined,
          mapSelection,
        };
        const finalizedRooms = updatedRooms.map((candidate) => (candidate.id === room.id ? randomizingRoom : candidate));

        try { await this.deps.records?.saveMatchPlan(await this.buildMatchPlan(randomizingRoom, mapSelection.finalMap)); }
        catch (error) {
          this.schedulePreparationFailureRecovery(room.id, "room_transition", error);
          return this.toPublicRoom(await this.failMatchRoom(updatedRooms, updatedReadyRoom, "match_failed"));
        }
        await this.deps.store.saveRooms(finalizedRooms);
        this.clearReadyTimeout(room.id);
        await this.emitRoomUpdated(randomizingRoom);
        if (this.deps.executor) {
          const preparing = await this.saveRoomAfterMapSelected(finalizedRooms, randomizingRoom, mapSelection.finalMap);
          this.scheduleMapReveal(preparing);
          return this.toPublicRoom(preparing);
        }
        this.scheduleMapReveal(randomizingRoom);
        return this.toPublicRoom(randomizingRoom);
      } catch (error) {
        this.schedulePreparationFailureRecovery(room.id, "room_transition", error);
        throw error;
      }
    });
  }

  declineReady(accountId: string, matchId: string): Promise<PublicMatchRoomRecord> {
    return this.enqueueMutation(async () => {
      await this.requireAccount(accountId);
      const rooms = await this.deps.store.listRooms();
      const room = rooms.find((candidate) => candidate.id === matchId && this.roomAudience(candidate).includes(accountId));
      if (!room) throw new Error(`ready room not found for account: ${accountId}`);
      if (room.phase === "failed") return this.toPlayerPublicRoom(room, accountId);
      if (room.phase !== "ready") throw new Error("match room is closed");
      await this.requireReadyResponseWindow(rooms, room, accountId);
      const readyEntry = room.ready?.find((entry) => entry.accountId === accountId);
      if (!readyEntry) throw new Error("ready state not found for account");
      if (readyEntry.ready) throw new Error("ready response is already accepted");
      const declinedParticipant = this.humanParticipantsForRoom(room).find(
        (participant) => participant.accountId === accountId,
      );
      if (!declinedParticipant) throw new Error("ready participant not found for account");
      const readyDeclinedByDisplayName = this.displayNameForSteam64(declinedParticipant.steam64 ?? "");
      return this.toPublicRoom(await this.failMatchRoom(rooms, room, "match_failed", readyDeclinedByDisplayName));
    });
  }

  expireReady(roomId: string, expectedDeadline?: string): Promise<PublicMatchRoomRecord> {
    return this.enqueueMutation(async () => {
      const rooms = await this.deps.store.listRooms();
      const room = rooms.find((candidate) => candidate.id === roomId && candidate.phase === "ready");
      if (!room) throw new Error(`ready room not found: ${roomId}`);
      if (expectedDeadline && ((room.readyDeadlineAt) !== expectedDeadline || Date.parse(this.now()) < Date.parse(expectedDeadline))) return this.toPublicRoom(room);
      return this.toPublicRoom(await this.failMatchRoom(rooms, room, "match_failed"));
    });
  }

  async getState(accountId: string): Promise<{
    queue: QueueEntry[];
    rooms: PublicMatchRoomRecord[];
    party: PublicPartyRecord | null;
    partyInvitations: PartyInvitationDto[];
    room: PublicMatchRoomRecord | null;
    occupancy: MatchmakingOccupancySummary;
  }> {
    const readSnapshot = async () => {
      const queue = (await this.deps.store.listQueue()).filter((entry) => entry.accountId === accountId);
      const parties = await this.deps.store.listParties();
      const pendingCleanupMatchIds = new Set(await this.deps.store.listPendingBackupCleanupMatchIds());
      const allRooms = this.pruneTerminalRooms(await this.deps.store.listRooms(), parties, pendingCleanupMatchIds);
      const rooms = allRooms
        .filter((room) => this.roomHasAccount(room, accountId))
        .map((room) => this.toPlayerPublicRoom(room, accountId));
      const partyRecord = parties.find((candidate) => candidate.memberAccountIds.includes(accountId) && !isSoloOpenParty(candidate)) ?? null;
      const pendingInvitations = (await this.deps.store.listInvitations()).filter(
        (invitation) => invitation.toAccountId === accountId && invitation.status === "pending" && !this.isPartyInviteOverdue(invitation),
      );
      return {
        queue,
        rooms,
        partyRecord,
        pendingInvitations,
        occupancy: await this.occupancySummary(allRooms, parties, pendingCleanupMatchIds),
        readDuringRollback: this.activeRetryRollback !== undefined,
      };
    };

    const snapshot = await this.readMatchmakingSnapshot(readSnapshot);
    const cachedRankme = snapshot.readDuringRollback || this.activeRetryRollback !== undefined;
    const party = snapshot.partyRecord ? await this.toPlayerPublicParty(snapshot.partyRecord, cachedRankme) : null;
    const partyInvitations = await Promise.all(
      snapshot.pendingInvitations.map((invitation) => this.toPartyInvitationDto(invitation)),
    );
    return {
      queue: snapshot.queue,
      rooms: snapshot.rooms,
      party,
      partyInvitations,
      room: this.findCurrentRoom(snapshot.rooms),
      occupancy: snapshot.occupancy,
    };
  }

  async prepareMaintenance(): Promise<void> {
    return this.enqueueMutation(async () => {
      const [rooms, parties, queue, cleanup] = await Promise.all([
        this.deps.store.listRooms(), this.deps.store.listParties(),
        this.deps.store.listQueue(), this.deps.store.listPendingBackupCleanupMatchIds(),
      ]);
      if (queue.length || await this.hasActiveMatchmaking(rooms, parties, { pendingCleanupMatchIds: new Set(cleanup) }) ||
          this.cleanupTasks.size || this.matchTasks.size || this.failedMatchCleanups.size ||
          this.staleCompensationAttempts.size) {
        throw Object.assign(new Error("maintenance_matchmaking_busy"), { code: "maintenance_matchmaking_busy" });
      }
      this.maintenanceRequested = true;
    });
  }

  private async readAdminSnapshot() {
    const [rooms, parties, queue, cleanup] = await Promise.all([
      this.deps.store.listRooms(), this.deps.store.listParties(),
      this.deps.store.listQueue(), this.deps.store.listPendingBackupCleanupMatchIds(),
    ]);
    const pending = new Set(cleanup);
    return { rooms, queue, pendingCleanupCount: pending.size,
      occupancy: await this.occupancySummary(this.pruneTerminalRooms(rooms, parties, pending), parties, pending) };
  }

  async getMaintenanceStatus(): Promise<import("../server/adminStatus.js").MaintenanceStatus> {
    return this.enqueueMutation(async () => {
      const snapshot = await this.readAdminSnapshot();
      return { requested: this.maintenanceRequested, occupancy: snapshot.occupancy, pendingCleanupCount: snapshot.pendingCleanupCount };
    });
  }

  async leaveMaintenance(): Promise<void> {
    return this.enqueueMutation(async () => {
      let blocked = true;
      try { blocked = await this.deps.isServerUpdateBlocked?.() ?? true; } catch { /* Unknown update ownership remains blocked. */ }
      if (blocked) throw Object.assign(new Error("maintenance_update_in_progress"), { code: "maintenance_update_in_progress" });
      this.maintenanceRequested = false;
    });
  }

  async getAdminServerStatus(): Promise<import("../server/adminStatus.js").AdminServerStatus> {
    const snapshot = await this.enqueueMutation(async () => ({ ...await this.readAdminSnapshot(), maintenanceRequested: this.maintenanceRequested }));
    const game = await this.deps.executor?.getGameServerStatus?.() ?? { state: "unknown" as const };
    return {
      maintenanceRequested: snapshot.maintenanceRequested, occupancy: snapshot.occupancy,
      queue: { count: snapshot.queue.length, entries: snapshot.queue.map(entry => ({ accountId: entry.accountId,
        ...(entry.partyId ? { partyId: entry.partyId } : {}), queuedAt: entry.queuedAt })) },
      matches: snapshot.rooms.map(room => ({ id: room.id, phase: room.phase, createdAt: room.createdAt,
        ...(room.partyId ? { partyId: room.partyId } : {}), ...(room.mapSelection ? { map: room.mapSelection.finalMap } : {}),
        humanCount: room.humanAccountIds?.length ?? [room.teamA, room.teamB].reduce((count, team) =>
          count + (team?.participants.filter(player => player.kind === "human").length ?? 0), 0) })), game,
    };
  }

  async getOccupancy(): Promise<MatchmakingOccupancySummary> {
    const [rooms, parties] = await Promise.all([
      this.deps.store.listRooms(),
      this.deps.store.listParties(),
    ]);
    const pendingCleanupMatchIds = new Set(await this.deps.store.listPendingBackupCleanupMatchIds());
    return this.occupancySummary(this.pruneTerminalRooms(rooms, parties, pendingCleanupMatchIds), parties, pendingCleanupMatchIds);
  }

  private async occupancySummary(
    rooms: MatchRoomRecord[], parties: PartyRecord[], pendingCleanupMatchIds: ReadonlySet<string>,
  ): Promise<MatchmakingOccupancySummary> {
    return { activeCount: await this.hasActiveMatchmaking(rooms, parties, { pendingCleanupMatchIds }) ? 1 : 0 };
  }

  private async hasActiveMatchmaking(
    rooms: MatchRoomRecord[],
    parties: PartyRecord[],
    options: { allowedPendingPartyId?: string; pendingCleanupMatchIds?: ReadonlySet<string> } = {},
  ): Promise<boolean> {
    if (this.startupRecoveryPending || options.pendingCleanupMatchIds?.size) return true;
    try { if (await this.deps.hasPendingDemoJobs?.()) return true; }
    catch { return true; }
    if (rooms.some((room) => !isTerminalMatchPhase(room.phase))) return true;
    return parties.some((party) => (
      (party.id !== options.allowedPendingPartyId && Boolean(party.lockedMatchId))
      || (party.id !== options.allowedPendingPartyId
        && (party.status ?? "open") === "open"
        && Boolean(party.matchmakingPendingAt))
    ));
  }

  private startupRecoveryPending = false;
  private readonly interruptedMatchIds = new Set<string>();

  acceptsServerExitResults(matchId?: string): boolean {
    return !this.shutdownRequested && !this.startupRecoveryPending &&
      (matchId === undefined || !this.interruptedMatchIds.has(matchId));
  }

  private discardInterruptedMatchResults(): Promise<void> {
    return this.enqueueMutation(async () => {
      const active = (await this.deps.store.listRooms()).filter(room => !isTerminalMatchPhase(room.phase));
      const matchIds = active.map(room => room.id);
      for (const matchId of matchIds) this.interruptedMatchIds.add(matchId);
      if (matchIds.length) this.deps.records?.discardInterruptedMatchResults(matchIds);
    });
  }

  recoverForStartup(recoverDemos: () => Promise<void>): Promise<void> {
    this.startupRecoveryPending = true;
    this.retentionStartupRecovered = false;
    const stages = [() => this.discardInterruptedMatchResults(), recoverDemos, () => this.recoverCompletedMatches(),
      () => this.recoverInterruptedMatches(), () => this.resumePendingTimeouts()];
    let nextStage = 0;
    const run = () => this.trackCleanup((async () => {
      // Let createRuntime return so HTTP and shutdown control can become available.
      await new Promise<void>(resolve => setImmediate(resolve));
      while (nextStage < stages.length) {
        if (this.backgroundTasksStopping || this.shutdownRequested) return;
        await stages[nextStage]!();
        nextStage++;
      }
      if (this.backgroundTasksStopping || this.shutdownRequested) return;
      this.startupRecoveryPending = false;
      try { await this.emitOccupancyUpdated(); }
      catch (error) { this.startupRecoveryPending = true; throw error; }
      this.retentionStartupRecovered = true;
      this.retentionScheduler?.request();
    })());
    return run().catch(error => {
      this.scheduleStaleCompensationRetry("startup-recovery", "Startup recovery", run);
      throw error;
    });
  }

  async recoverCompletedMatches(): Promise<void> {
    const deferred = new Set<string>();
    for (const room of await this.deps.store.listRooms()) {
      if (this.interruptedMatchIds.has(room.id)) continue;
      if (room.phase === "failed") await this.stopMatchTask(room.id, { discardBackup: false });
      try {
        const completed = room.phase === "completed" || await this.deps.records?.readCompletedMatch?.(room.id);
        if (isTerminalMatchPhase(room.phase) || completed) {
          await this.settleDemosOutsideMutation(room.id, room.gameServerAttempt, completed ? "normal" : "abnormal");
        }
      } catch { deferred.add(room.id); this.scheduleCommittedMatchRecoveryRetry(room.id); }
    }
    return this.enqueueMutation(async () => {
      const records = this.deps.records;
      let rooms = await this.deps.store.listRooms();
      let recoveryFailed = false;
      if (records?.readCompletedMatch) {
        for (const room of rooms) {
          if (this.interruptedMatchIds.has(room.id)) continue;
          if (deferred.has(room.id)) { recoveryFailed = true; continue; }
          let completedRecord: CompletedMatchRecord | null | undefined;
          try {
            completedRecord = await records.readCompletedMatch(room.id);
          } catch (error) {
            recoveryFailed = true;
            process.stderr.write(`Failed to read completed match ${room.id}: ${error instanceof Error ? error.message : String(error)}\\n`);
            this.scheduleCommittedMatchRecoveryRetry(room.id);
            continue;
          }
          if (!completedRecord) continue;
          const completed = await this.reconcileCommittedMatch(rooms, room, completedRecord);
          rooms = await this.deps.store.listRooms();
          if (!completed || completed.retryRequired) {
            recoveryFailed = true;
            this.scheduleCommittedMatchRecoveryRetry(room.id);
          }
        }
      }
      const parties = await this.deps.store.listParties();
      for (const room of rooms) {
        if (room.phase !== "completed") continue;
        const party = parties.find((candidate) => candidate.lockedMatchId === room.id);
        if (!party) continue;
        try {
          this.assertDemosSettled(room.id, room.gameServerAttempt);
          await this.unlockPartyForRoom(room, room.terminalStateAt ?? this.now());
        } catch (error) {
          recoveryFailed = true;
          process.stderr.write(`Failed to recover terminal match party ${room.id}: ${error instanceof Error ? error.message : String(error)}\\n`);
          this.scheduleCommittedMatchRecoveryRetry(room.id);
        }
      }
      const pendingCleanup = new Set(await this.deps.store.listPendingBackupCleanupMatchIds());
      for (const room of rooms) {
        if (room.phase !== "failed" || pendingCleanup.has(room.id)) continue;
        if (await this.databaseBackupExists(room.id)) continue;
        try {
          await this.applyTerminalPlayerPolicyForRoom(room);
          await this.deleteFailedMatchArtifacts(room.id);
          await this.unlockPartyForRoom(room, room.terminalStateAt ?? this.now());
        } catch (error) {
          recoveryFailed = true;
          process.stderr.write(`Failed to recover failed match artifacts ${room.id}: ${error instanceof Error ? error.message : String(error)}\\n`);
          this.scheduleInterruptedMatchRecovery(room.id, room.gameServerAttempt, "Failed match artifacts recovery");
        }
      }
      if (recoveryFailed) process.stderr.write("Some match state requires another recovery attempt\\n");
    });
  }

  private recoverCommittedMatch(matchId: string): Promise<void> {
    const pending = this.committedMatchRecoveries.get(matchId);
    if (pending) return pending;
    const recovery = this.performCommittedMatchRecovery(matchId).finally(() => {
      this.committedMatchRecoveries.delete(matchId);
    });
    this.committedMatchRecoveries.set(matchId, recovery);
    return recovery;
  }

  private async performCommittedMatchRecovery(matchId: string): Promise<void> {
    const records = this.deps.records;
    if (!records?.readCompletedMatch || this.interruptedMatchIds.has(matchId)) return;
    const previous = (await this.deps.store.listRooms()).find(entry => entry.id === matchId);
    if (!previous || !await records.readCompletedMatch(matchId)) return;
    const reconcile = () => this.enqueueMutation(async () => {
      const rooms = await this.deps.store.listRooms();
      const room = rooms.find(candidate => candidate.id === matchId);
      if (!room) return;
      const latest = await records.readCompletedMatch(matchId);
      if (!latest) return;
      return await this.reconcileCommittedMatch(rooms, room, latest) ?? { room, retryRequired: true };
    });
    const incomplete = () => new Error(`Committed match recovery is incomplete: ${matchId}`);
    if (previous.phase !== "completed") {
      if (!this.acceptsServerExitResults(matchId)) return;
      if (this.deps.executor?.prepareMatchDemoSettlement) {
        await this.prepareDemosOutsideMutation(matchId, previous.gameServerAttempt);
        const prepared = await reconcile();
        if (prepared?.room.phase !== "completed") throw incomplete();
        if (!prepared.retryRequired) return;
      }
    }
    await this.settleDemosOutsideMutation(matchId, previous?.gameServerAttempt, "normal");
    const completed = await reconcile();
    if (completed?.retryRequired) throw incomplete();
  }

  private scheduleCommittedMatchRecovery(matchId: string): void {
    if (this.shutdownRequested || this.interruptedMatchIds.has(matchId)) return;
    void this.trackCleanup(this.recoverCommittedMatch(matchId)).catch((error) => {
      process.stderr.write(
        `Failed to retry completed match recovery ${matchId}: ${error instanceof Error ? error.message : String(error)}\\n`,
      );
      this.scheduleCommittedMatchRecoveryRetry(matchId);
    });
  }

  private scheduleCommittedMatchRecoveryRetry(matchId: string): void {
    this.scheduleStaleCompensationRetry(
      "committed-match:" + matchId,
      "Completed match recovery",
      async () => { await this.trackCleanup(this.recoverCommittedMatch(matchId)); },
    );
  }

  private readonly preparedDemoMatchIds = new Set<string>();
  private readonly settledDemoMatchIds = new Set<string>();

  private async prepareDemosOutsideMutation(matchId: string, attempt?: GameServerAttempt): Promise<void> {
    const executor = this.deps.executor;
    if (!executor?.prepareMatchDemoSettlement) return this.settleDemosOutsideMutation(matchId, attempt);
    const gameKey = gameServerRecordKey(matchId, attempt);
    if (this.preparedDemoMatchIds.has(gameKey) || this.settledDemoMatchIds.has(gameKey)) return;
    if (await executor.prepareMatchDemoSettlement(matchId, attempt)) this.preparedDemoMatchIds.add(gameKey);
    else this.settledDemoMatchIds.add(gameKey);
  }

  private async settleDemosOutsideMutation(
    matchId: string, attempt?: GameServerAttempt, intent?: "normal" | "abnormal",
  ): Promise<void> {
    const gameKey = gameServerRecordKey(matchId, attempt);
    if (this.settledDemoMatchIds.has(gameKey)) return;
    await this.deps.executor?.settleMatchDemos?.(matchId, attempt, intent);
    this.preparedDemoMatchIds.delete(gameKey);
    this.settledDemoMatchIds.add(gameKey);
  }

  private assertDemosPrepared(matchId: string, attempt?: GameServerAttempt): void {
    if (!this.preparedDemoMatchIds.has(gameServerRecordKey(matchId, attempt))) this.assertDemosSettled(matchId, attempt);
  }

  private assertDemosSettled(matchId: string, attempt?: GameServerAttempt): void {
    if (this.deps.executor?.settleMatchDemos && !this.settledDemoMatchIds.has(gameServerRecordKey(matchId, attempt))) {
      throw Object.assign(new Error("demo_settle_blocked"), { code: "demo_settle_blocked" });
    }
  }

  scheduleServerExitReportAssemblyRetry(matchId: string, retry: () => Promise<void>, attempt?: GameServerAttempt): void {
    this.scheduleStaleCompensationRetry(
      "server-exit-report:" + gameServerRecordKey(matchId, attempt),
      "Server exit report assembly",
      async () => {
        if (attempt) {
          const room = (await this.deps.store.listRooms()).find(entry => entry.id === matchId);
          if (!room || !this.roomMatchesServerExit(room, attempt)) return;
        }
        await this.trackCleanup(retry());
      },
    );
  }

  completeMatchFromServerExit(
    matchId: string, report: MatchServerExitReport | undefined, attempt?: GameServerAttempt,
  ): Promise<PublicMatchRoomRecord | undefined> {
    const gameKey = gameServerRecordKey(matchId, attempt);
    if (!this.acceptsServerExitResults(matchId)) return Promise.resolve(undefined);
    if (report && !this.serverExitFailures.has(gameKey)) {
      this.queueServerExitReport(gameKey, matchId, report, attempt);
    }
    const active = this.serverExitTasks.get(gameKey);
    if (active) return active.work;
    const task = this.trackCleanup(this.processServerExit(matchId, this.pendingServerExitReports.get(gameKey)?.value, attempt));
    this.serverExitTasks.set(gameKey, { matchId, work: task });
    const clear = () => { this.serverExitTasks.delete(gameKey); };
    void task.then(clear, clear);
    return task;
  }

  private async processServerExit(
    matchId: string, report: MatchServerExitReport | undefined, attempt?: GameServerAttempt,
  ): Promise<PublicMatchRoomRecord | undefined> {
    const gameKey = gameServerRecordKey(matchId, attempt);
    const task = this.matchTasks.get(matchId);
    if (task && sameGameServerAttempt(task.attempt, attempt)) await task.prepare;
    const failure = this.serverExitFailures.get(gameKey);
    const readObservationRevision = () => this.deps.records?.serverExitObservationRevision?.(matchId, attempt);
    const hasPendingObservation = () => this.deps.executor?.hasPendingServerExitObservation?.(matchId, attempt) === true;
    let observationRevision: ReturnType<typeof readObservationRevision>;
    const readExitReport = () => {
      observationRevision = readObservationRevision();
      return this.readServerExitForSettlement(matchId, attempt);
    };
    let registeredRetry = false;
    let retrySettlement = false;
    try {
      const roomAtExit = await this.enqueueMutation(async () => {
        const rooms = await this.deps.store.listRooms();
        const room = rooms.find(candidate => candidate.id === matchId);
        if (!room || !this.roomMatchesServerExit(room, attempt)) {
          this.clearServerExitRecovery(gameKey);
          return undefined;
        }
        if (!this.acceptsServerExitResults()) return undefined;
        report = failure ? failure.report : await readExitReport() ?? report;
        return room;
      });
      if (!roomAtExit) return undefined;

      const committedAtExit = await this.deps.records?.readCompletedMatch?.(matchId);
      if (!report && !failure && !committedAtExit) {
        if (!attempt || !isServerManagedPhase(roomAtExit.phase) ||
            this.backgroundTasksStopping || !this.acceptsServerExitResults()) return undefined;
        // The persisted attempt still identifies the exit to probe after its launch task is removed.
        const prepared = await this.deps.executor?.prepareFailedGameServerExit?.(matchId, attempt);
        report = await readExitReport();
        if (!report && prepared !== "confirmed") throw new Error("Game server preparation exit remains pending: " + matchId);
      }

      const activeExit = !committedAtExit && isServerManagedPhase(roomAtExit.phase);
      let abnormal: boolean;
      let failureCause: "server_quit" | "other";
      let retryCandidate: boolean;
      for (;;) {
        abnormal = activeExit && (!!failure || report?.get5Result.status !== "normal");
        const mayRetry = attempt && abnormal && !failure?.terminal &&
          this.shouldRetryGameServerExit(roomAtExit, attempt, report, "other");
        const needWrapperProof = attempt && report?.exitInfo.wrapperExitUnconfirmed;
        const exitConfirmed = !attempt || (!mayRetry && !needWrapperProof) ||
          await this.deps.executor?.confirmGameServerExit?.(matchId, attempt) === true;
        if (needWrapperProof && !exitConfirmed) throw new Error("Game server exit remains unconfirmed: " + matchId);

        if (abnormal && !attempt) await this.prepareDemosOutsideMutation(matchId, attempt);
        failureCause = failure?.cause ?? (abnormal ? await this.serverExitFailureCause(matchId, attempt, exitConfirmed) : "other");
        if (!this.acceptsServerExitResults()) return undefined;

        retryCandidate = !!mayRetry && failureCause === "other";
        if (abnormal && !failure && !report && !retryCandidate) {
          const evidenceAvailable = await this.hasServerExitToSettle(matchId, attempt, { includeRunningTask: false });
          if (!this.acceptsServerExitResults()) return undefined;
          if (evidenceAvailable) {
            report = await readExitReport();
            if (!report) throw new Error("Game server exit evidence remains pending: " + matchId);
            continue;
          }
        }

        if (!failure && this.pendingServerExitReports.has(gameKey)) {
          report = await this.enqueueMutation(async () => this.acceptsServerExitResults()
            ? readExitReport()
            : undefined);
          if (!report) return undefined;
          continue;
        }

        if (retryCandidate && !exitConfirmed) throw new Error("Game server exit remains unconfirmed: " + matchId);
        if (abnormal && !failure) this.rememberServerExitFailure(gameKey, { report, cause: failureCause });
        break;
      }
      const retry = retryCandidate && attempt && await this.withdrawRetryConnection(matchId, attempt, report);
      if (abnormal) {
        await this.settleDemosOutsideMutation(matchId, attempt, "abnormal");
        if (retry) await this.deps.executor?.deleteMatchArtifacts?.(matchId, attempt, "attempt");
      } else {
        await this.prepareDemosOutsideMutation(matchId, attempt);
      }
      const completed = await this.enqueueMutation(async () => {
        const rooms = await this.deps.store.listRooms();
        const current = rooms.find(candidate => candidate.id === matchId);
        if (!current || !this.roomMatchesServerExit(current, attempt)) return undefined;
        const room = sameGameServerAttempt(current.gameServerAttempt, attempt)
          ? current : { ...current, gameServerAttempt: attempt, gameServerRetryFrom: undefined };

        const committed = await this.deps.records?.readCompletedMatch?.(matchId);
        if (committed) return this.finalizeCommittedMatch(rooms, room, committed);
        if (!this.acceptsServerExitResults() || !isServerManagedPhase(room.phase)) return this.toPublicRoom(room);
        this.assertDemosPrepared(matchId, attempt);
        if (abnormal || report?.get5Result.status !== "normal") {
          let retryTask: MatchTask | undefined;
          if (attempt && !failure?.terminal && this.shouldRetryGameServerExit(room, attempt, report, failureCause)) {
            const task = this.matchTasks.get(matchId);
            if (!retry || !task?.plan || !sameGameServerAttempt(task.attempt, attempt) || !this.deps.databaseBackup) {
              throw new Error("Game server retry preparation remains pending: " + matchId);
            }
            if (!await this.databaseBackupExists(matchId)) throw new Error("Required startup retry backup is unavailable: " + matchId);
            retryTask = task;
          }
          if (!retryTask || this.pendingTerminalRollbackCheckpoints.has(gameKey)) {
            if (!await this.restoreTerminalMatchDatabase(rooms, room)) return this.toPublicRoom(room);
          } else if (!this.retryRollbackCompleted(matchId, attempt) &&
              !await this.restoreMatchDatabase(matchId, { allowSnapshotReads: true })) {
            return this.toPublicRoom(room);
          }
          if (retryTask && attempt) {
            retryTask.nextAttempt ??= { id: randomUUID(), number: attempt.number === 1 ? 2 : 3 };
            if (this.canLaunchMatchTask(retryTask) && this.matchTasks.get(matchId) === retryTask) {
              const reserved = await this.reserveGameServerRetry(rooms, room, attempt, retryTask);
              if (reserved) {
                const activated = { ...reserved, databaseWriteStarted: true };
                await this.deps.store.saveRooms(rooms.map(entry => entry.id === matchId ? activated : entry), { durable: true });
                if (this.dispatchRegisteredGameServer(retryTask, activated.gameServerAttempt!)) {
                  registeredRetry = true;
                  return this.toPublicRoom(activated);
                }
              }
            }
          }
          return this.toPublicRoom(await this.failMatchRoom(
            rooms, asRolledBackRoom(room), "match_failed", undefined, undefined, failureCause));
        }

        if (hasPendingObservation()) throw new Error("Server exit observation remains pending: " + matchId);
        // MatchRecordStore calls this again after its last await, immediately before SQLite.
        const shouldCommit = () => {
          if (!this.acceptsServerExitResults(matchId)) return false;
          if (this.pendingServerExitReports.has(gameKey) || observationRevision !== readObservationRevision() || hasPendingObservation()) {
            retrySettlement = true;
            return false;
          }
          return true;
        };
        if (!shouldCommit()) return this.toPublicRoom(room);
        const failResult = () => {
          if (shouldCommit()) {
            this.rememberServerExitFailure(gameKey, { report, cause: "other", terminal: true });
            retrySettlement = true;
          }
          return this.toPublicRoom(room);
        };
        const savedPlan = await this.readSavedMatchPlan(matchId);

        let result: MatchSeriesResult;
        try {
          const alignedGet5Result = alignGet5ResultToRoom(room, report.get5Result.result);
          const { team1StartingSide: _team1StartingSide, team2StartingSide: _team2StartingSide, ...publicGet5Result } = alignedGet5Result;
          result = {
            ...publicGet5Result,
            team1Name: room.teamA.name,
            ...(room.teamA.logoImage ? { team1LogoImage: room.teamA.logoImage } : {}),
            team2Name: room.teamB.name,
            ...(room.teamB.logoImage ? { team2LogoImage: room.teamB.logoImage } : {}),
            ...matchHalfScoresForRoom(report.competHalfScores, alignedGet5Result),
            players: await this.applyRankmeScores(
              mergeMatchResultPlayers(room, report.competStats), savedPlan?.rankmeScoresBefore, savedPlan?.dev === true,
            ),
          } as MatchSeriesResult;
        } catch (error) {
          if (!shouldCommit()) return this.toPublicRoom(room);
          process.stderr.write(`Match result processing failed for ${matchId}: ${error instanceof Error ? error.message : String(error)}\n`);
          return failResult();
        }
        if (!shouldCommit()) return this.toPublicRoom(room);
        const completedStatus = { phase: "completed", completedAt: result.completedAt, result, serverExit: report.exitInfo };
        try {
          if (!this.deps.records?.completeMatch) throw new Error("match records unavailable");
          if (await this.deps.records.completeMatch(matchId, result, completedStatus, attempt, shouldCommit) === false) {
            return this.toPublicRoom(room);
          }
        } catch (error) {
          let committedAfterFailure;
          try {
            committedAfterFailure = await this.deps.records?.readCompletedMatch?.(matchId);
          } catch (readError) {
            process.stderr.write(`Failed to verify completed match ${matchId}: ${readError instanceof Error ? readError.message : String(readError)}\n`);
            if (attempt) throw readError;
            return this.toPublicRoom(room);
          }
          if (committedAfterFailure) {
            return this.finalizeCommittedMatch(rooms, room, committedAfterFailure);
          }
          if (!shouldCommit()) return this.toPublicRoom(room);
          if (attempt && (error as NodeJS.ErrnoException)?.code === "EIO") throw error;
          process.stderr.write(`Match result persistence failed for ${matchId}: ${error instanceof Error ? error.message : String(error)}\n`);
          return failResult();
        }
        let committedRecord: Pick<CompletedMatchRecord, "plan" | "result" | "completionEventPublished"> | undefined;
        try {
          const stored = await this.deps.records?.readCompletedMatch?.(matchId);
          if (stored) committedRecord = stored;
        } catch (error) {
          process.stderr.write(
            `Failed to read completed match event state ${matchId}: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        }
        if (!committedRecord && savedPlan) {
          committedRecord = { plan: savedPlan, result };
        }
        if (!committedRecord) return failResult();
        return this.finalizeCommittedMatch(rooms, room, committedRecord);
      });
      // Recheck new exit evidence or finish a result failure outside the mutation queue.
      if (retrySettlement) return this.processServerExit(matchId, undefined, attempt);
      if (!registeredRetry && completed && isServerManagedPhase(completed.phase) && abnormal) {
        this.scheduleServerExitRecovery(matchId, report, attempt);
        return completed;
      }
      this.clearServerExitRecovery(gameKey);
      return completed;
    } catch (error) {
      this.scheduleServerExitRecovery(matchId, report, attempt);
      throw error;
    }
  }

  private rememberServerExitFailure(gameKey: string, failure: ServerExitFailure): void {
    this.serverExitFailures.set(gameKey, failure);
    this.pendingServerExitReports.delete(gameKey);
  }

  private clearServerExitRecovery(gameKey: string): void {
    this.serverExitFailures.delete(gameKey);
    this.pendingServerExitReports.delete(gameKey);
    const key = "server-exit:" + gameKey;
    const timer = this.staleCompensationRetryTimers.get(key);
    if (timer) this.clearTimeoutFn(timer);
    this.staleCompensationRetryTimers.delete(key);
    this.staleCompensationAttempts.delete(key);
  }

  private roomMatchesServerExit(room: MatchRoomRecord, attempt?: GameServerAttempt): boolean {
    const task = this.matchTasks.get(room.id);
    // A visible reservation is not an active attempt until its durable write allows dispatch.
    if (task?.nextAttempt && sameGameServerAttempt(room.gameServerAttempt, task.nextAttempt)) {
      return attempt !== undefined && sameGameServerAttempt(task.attempt, attempt);
    }
    return sameGameServerAttempt(room.gameServerAttempt, attempt);
  }

  private withdrawRetryConnection(
    matchId: string, attempt: GameServerAttempt, report: MatchServerExitReport | undefined,
  ): Promise<boolean> {
    return this.enqueueMutation(async () => {
      const rooms = await this.deps.store.listRooms();
      const room = rooms.find(candidate => candidate.id === matchId);
      const task = this.matchTasks.get(matchId);
      if (!room || !task || !isServerManagedPhase(room.phase) || !this.roomMatchesServerExit(room, attempt) ||
          await this.deps.records?.readCompletedMatch?.(matchId) ||
          !this.shouldRetryGameServerExit(room, attempt, report, "other")) return false;
      if (!room.connect && !task.retryConnectionWithdrawalPending) return true;

      task.retryConnectionWithdrawalPending = true;
      const preparing = { ...room, connect: undefined };
      await this.deps.store.saveRooms(rooms.map(candidate => candidate.id === matchId ? preparing : candidate), { durable: true });
      await this.emitRoomUpdated(preparing);
      delete task.retryConnectionWithdrawalPending;
      return true;
    });
  }

  private shouldRetryGameServerExit(
    room: MatchRoomRecord, attempt: GameServerAttempt, report: MatchServerExitReport | undefined, failureCause: "server_quit" | "other",
  ): boolean {
    const task = this.matchTasks.get(room.id);
    return failureCause === "other" && report?.exitInfo.get5TakeoverLogged !== true &&
      report?.exitInfo.startupFailure !== "invalid_configuration" && room.phase !== "live" &&
      attempt.number !== 3 && Boolean(task && this.canLaunchMatchTask(task)) &&
      !this.failedMatchCleanups.has(room.id) && !this.serverFailureCleanupReveals.has(room.id);
  }

  private async reserveGameServerRetry(
    rooms: MatchRoomRecord[], room: MatchRoomRecord, previous: GameServerAttempt, task: MatchTask,
  ): Promise<MatchRoomRecord | undefined> {
    const next = task.nextAttempt;
    if (!next) throw new Error("Game server retry reservation is missing: " + room.id);
    if (!await this.deps.executor?.confirmGameServerExit?.(room.id, previous)) {
      throw new Error("Game server exit changed during rollback: " + room.id);
    }
    if (!this.canLaunchMatchTask(task)) return undefined;
    return this.registerGameServerAttempt(rooms, room, next, previous);
  }

  private async serverExitFailureCause(
    matchId: string, attempt?: GameServerAttempt, checkpointAbsence = true,
  ): Promise<"server_quit" | "other"> {
    const evidence = await this.checkpointShutdownEvidence(matchId, attempt, checkpointAbsence);
    return evidence?.quit?.matchId === gameServerRecordKey(matchId, attempt) ? "server_quit" : "other";
  }

  private async checkpointShutdownEvidence(
    matchId: string, attempt: GameServerAttempt | undefined, checkpointAbsence: boolean,
  ): Promise<ShutdownEvidence | undefined> {
    const records = this.deps.records;
    if (!records?.readShutdownEvidence || !records.saveShutdownEvidence) return undefined;
    const gameKey = gameServerRecordKey(matchId, attempt);
    const pending = this.pendingShutdownEvidence.get(gameKey);
    if (pending) await this.persistShutdownEvidence(pending);
    const saved = pending?.value ?? await records.readShutdownEvidence(matchId, attempt);
    if (saved && (saved.quit || (!saved.get5LogPending && !saved.unverifiedObservationFiles))) return saved;
    const evidence = await this.deps.executor?.collectShutdownEvidence?.(matchId, attempt);
    if (evidence) {
      if (evidence.quit || checkpointAbsence) await this.persistShutdownEvidence({ matchId, attempt, value: evidence });
    } else if (saved) throw new Error("Shutdown evidence cannot be completed: " + matchId);
    return evidence;
  }

  private async persistShutdownEvidence(checkpoint: AttemptExitCheckpoint<ShutdownEvidence>): Promise<void> {
    const records = this.deps.records;
    if (!records?.saveShutdownEvidence) throw new Error("Shutdown evidence persistence is unavailable");
    const { matchId, attempt, value } = checkpoint;
    const gameKey = gameServerRecordKey(matchId, attempt);
    this.pendingShutdownEvidence.set(gameKey, checkpoint);
    await records.saveShutdownEvidence(matchId, value, attempt);
    if (this.pendingShutdownEvidence.get(gameKey) === checkpoint) this.pendingShutdownEvidence.delete(gameKey);
  }

  private async flushPendingShutdownEvidence(): Promise<void> {
    const outcomes = await Promise.allSettled([...this.pendingShutdownEvidence.values()].map(
      checkpoint => this.persistShutdownEvidence(checkpoint),
    ));
    const errors = outcomes.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new GameServerShutdownRetryError(errors, "Failed to save pending shutdown evidence");
  }

  private async hasPendingServerExit(
    matchId: string, attempt: GameServerAttempt | undefined, includeRunningTask: boolean,
  ): Promise<boolean> {
    const records = this.deps.records;
    const gameKey = gameServerRecordKey(matchId, attempt);
    return Boolean(await records?.readServerExitReport?.(matchId, attempt) ||
      await records?.readServerExitObservation?.(matchId, attempt)) ||
      this.pendingServerExitReports.has(gameKey) || (includeRunningTask && this.serverExitTasks.has(gameKey));
  }

  private async hasServerExitToSettle(
    matchId: string, attempt?: GameServerAttempt, { includeRunningTask = true }: { includeRunningTask?: boolean } = {},
  ): Promise<boolean> {
    if (await this.hasPendingServerExit(matchId, attempt, includeRunningTask)) return true;
    const records = this.deps.records;
    if (!records?.saveServerExitReport || !records.readServerExitReport || !this.deps.executor?.readUnreportedNormalServerExitReport) return false;
    const report = await this.deps.executor.readUnreportedNormalServerExitReport(matchId, this.now(), attempt);
    if (report?.get5Result.status !== "normal") return this.hasPendingServerExit(matchId, attempt, includeRunningTask);
    const gameKey = gameServerRecordKey(matchId, attempt);
    if (!this.acceptsServerExitResults(matchId) || this.serverExitFailures.has(gameKey)) return false;
    this.queueServerExitReport(gameKey, matchId, report, attempt, { resultOnly: true });
    return Boolean(await this.persistServerExitReport(matchId, attempt));
  }

  private async readServerExitForSettlement(
    matchId: string, attempt?: GameServerAttempt,
  ): Promise<MatchServerExitReport | undefined> {
    const records = this.deps.records;
    const gameKey = gameServerRecordKey(matchId, attempt);
    if (this.pendingServerExitReports.has(gameKey)) return this.persistServerExitReport(matchId, attempt);
    const saved = await records?.readServerExitReport?.(matchId, attempt);
    if (saved) return saved;

    const observation = await records?.readServerExitObservation?.(matchId, attempt);
    const incoming = this.pendingServerExitReports.get(gameKey);
    if (!observation || incoming?.value.get5Result.status === "normal") {
      return incoming && this.persistServerExitReport(matchId, attempt);
    }
    if (!this.deps.executor?.readObservedServerExitReport) throw new Error("Cannot assemble observed server exit: " + matchId);
    const report = await this.deps.executor.readObservedServerExitReport(observation);
    this.queueServerExitReport(gameKey, matchId, report, attempt);
    return this.persistServerExitReport(matchId, attempt);
  }

  private queueServerExitReport(
    gameKey: string, matchId: string, report: MatchServerExitReport, attempt?: GameServerAttempt,
    { resultOnly = false }: { resultOnly?: boolean } = {},
  ): void {
    const queued = this.pendingServerExitReports.get(gameKey);
    const improveResult = improvesServerExitReport(report, queued?.value);
    const observeExit = !resultOnly && !queued?.exitInfoObserved;
    if (queued && !improveResult && !observeExit) return;

    const value = structuredClone(queued && !improveResult ? queued.value : report);
    if (observeExit) value.exitInfo = structuredClone(report.exitInfo);
    else if (queued?.exitInfoObserved) value.exitInfo = queued.value.exitInfo;
    this.pendingServerExitReports.set(gameKey, {
      matchId, attempt, value,
      exitInfoObserved: observeExit || queued?.exitInfoObserved === true,
      resultNeedsObservationTime: improveResult ? resultOnly : queued?.resultNeedsObservationTime === true,
    });
  }

  private async persistServerExitReport(
    matchId: string, attempt?: GameServerAttempt,
  ): Promise<MatchServerExitReport | undefined> {
    const gameKey = gameServerRecordKey(matchId, attempt);
    const records = this.deps.records;
    for (;;) {
      const pending = this.pendingServerExitReports.get(gameKey);
      if (!pending) return records?.readServerExitReport?.(matchId, attempt);
      const recoveredGet5 = pending.resultNeedsObservationTime ? { exitInfoObserved: pending.exitInfoObserved } : undefined;
      if (recoveredGet5) {
        if (!recoveredGet5.exitInfoObserved && attempt) {
          const observation = await records?.readServerExitObservation?.(matchId, attempt);
          if (this.pendingServerExitReports.get(gameKey) !== pending) continue;
          if (!this.acceptsServerExitResults(matchId) || this.serverExitFailures.has(gameKey)) return undefined;
          // A Get5 result can precede every process exit checkpoint.
          if (!observation) {
            const confirmed = await this.deps.executor?.confirmGameServerExit?.(matchId, attempt);
            if (this.pendingServerExitReports.get(gameKey) !== pending) continue;
            if (!confirmed) throw new Error("Game server exit remains unconfirmed: " + matchId);
          }
        }
        if (!this.acceptsServerExitResults(matchId) || this.serverExitFailures.has(gameKey)) return undefined;
      }
      const saved = await records?.saveServerExitReport?.(matchId, pending.value, attempt, recoveredGet5)
        ?? await records?.readServerExitReport?.(matchId, attempt);
      if (this.pendingServerExitReports.get(gameKey) !== pending) continue;
      this.pendingServerExitReports.delete(gameKey);
      return saved ?? pending.value;
    }
  }

  private async flushPendingServerExitReports(): Promise<void> {
    const results = await Promise.allSettled([...this.pendingServerExitReports.values()].map(
      ({ matchId, attempt }) => this.persistServerExitReport(matchId, attempt),
    ));
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Failed to save pending server exit reports");
  }

  private scheduleServerExitRecovery(
    matchId: string, report: MatchServerExitReport | undefined, attempt?: GameServerAttempt,
  ): void {
    const gameKey = gameServerRecordKey(matchId, attempt);
    const key = "server-exit:" + gameKey;
    if (this.staleCompensationAttempts.has(key)) return;
    this.scheduleStaleCompensationRetry(key, "Server exit completion", async () => {
      const pending = this.pendingServerExitReports.has(gameKey);
      const settled = await this.completeMatchFromServerExit(matchId, pending ? undefined : report, attempt);
      if (settled && !isServerManagedPhase(settled.phase)) return;
      const current = (await this.deps.store.listRooms()).find(entry => entry.id === matchId);
      if (current && isServerManagedPhase(current.phase) && this.roomMatchesServerExit(current, attempt)) {
        throw new Error("Server exit settlement remains pending: " + matchId);
      }
    }, report ? 60000 : 1000);
  }

  private async repairCommittedMatchRoom(
    rooms: MatchRoomRecord[],
    room: MatchRoomRecord,
    committed: Pick<CompletedMatchRecord, "plan" | "result">,
    options: { discardDatabaseBackup: boolean },
  ): Promise<CommittedMatchRepair | undefined> {
    const completedAt = committed.result.completedAt;
    const { failureCause: _failureCause, ...committedRoom } = room;
    const completed: MatchRoomRecord = {
      ...committedRoom,
      phase: "completed",
      terminalStateAt: completedAt,
    };
    const stopped = Symbol("service shutdown before match completion");
    try {
      await this.deps.store.saveRooms(rooms.map(candidate => candidate.id === room.id ? completed : candidate), {
        durable: true,
        beforeReplace: () => {
          if (room.phase !== "completed" && !this.acceptsServerExitResults()) throw stopped;
        },
      });
    } catch (error) {
      if (error !== stopped) process.stderr.write(`Failed to persist completed match room ${room.id}: ${String(error)}\n`);
      return undefined;
    }
    this.clearReadyTimeout(room.id);
    this.clearMapReveal(room.id);
    try { this.assertDemosSettled(room.id, room.gameServerAttempt); }
    catch { return { room: completed, cleanupComplete: false, demoPending: true }; }
    try {
      this.applyCompletedPlayerPolicy(room.id, committed);
      await this.unlockPartyForRoom(completed, completedAt, { playerPolicyApplied: true });
    } catch (error) {
      try {
        const pending = await this.deps.store.listPendingBackupCleanupMatchIds();
        await this.deps.store.savePendingBackupCleanupMatchIds([...new Set([...pending, room.id])]);
      } catch (indexError) {
        process.stderr.write(`Failed to persist completed cleanup index for ${room.id}: ${String(indexError)}\n`);
      }
      process.stderr.write(`Completed match policy or unlock remains pending for ${room.id}: ${String(error)}\n`);
      return undefined;
    }
    let cleanupComplete = options.discardDatabaseBackup
      ? await this.discardMatchDatabaseBackup(room.id)
      : true;
    try {
      if (room.gameServerAttempt) await this.deps.executor?.deleteMatchArtifacts?.(room.id, room.gameServerAttempt);
      await this.deps.records?.cleanupCompletedMatchFiles?.(room.id);
    } catch (error) {
      process.stderr.write(`Failed to clean completed match files ${room.id}: ${error instanceof Error ? error.message : String(error)}\n`);
      cleanupComplete = false;
    }
    return { room: completed, cleanupComplete };
  }

  private async finalizeCommittedMatch(
    rooms: MatchRoomRecord[],
    room: MatchRoomRecord,
    committed: Pick<CompletedMatchRecord, "plan" | "result" | "completionEventPublished">,
  ): Promise<PublicMatchRoomRecord> {
    const reconciliation = await this.reconcileCommittedMatch(rooms, room, committed);
    if (!reconciliation || reconciliation.retryRequired) {
      this.scheduleCommittedMatchRecovery(room.id);
    }
    return this.toPublicRoom(reconciliation?.room ?? room);
  }

  private async reconcileCommittedMatch(
    rooms: MatchRoomRecord[],
    room: MatchRoomRecord,
    committed: Pick<CompletedMatchRecord, "plan" | "result" | "completionEventPublished">,
  ): Promise<CommittedMatchReconciliation | undefined> {
    if (room.phase !== "completed" && !this.acceptsServerExitResults(room.id)) return { room, retryRequired: true };
    try { this.assertDemosPrepared(room.id, room.gameServerAttempt); }
    catch { return { room, retryRequired: true }; }
    const dev = committed.plan.dev === true;
    let roomAfterRollback = room;
    if (committedMatchNeedsRollback(committed)) {
      try {
        const restored = await this.restoreTerminalMatchDatabase(rooms, room);
        if (!restored) return { room, retryRequired: true };
        roomAfterRollback = restored;
      } catch (error) {
        process.stderr.write(`Failed to save dev match database rollback for ${room.id}: ${String(error)}\n`);
        return { room, retryRequired: true };
      }
    }

    const repaired = await this.repairCommittedMatchRoom(
      rooms,
      { ...roomAfterRollback, matchPolicy: committed.plan.matchPolicy },
      committed,
      { discardDatabaseBackup: !dev },
    );
    if (!repaired) return undefined;
    if (repaired.demoPending) return { room: repaired.room, retryRequired: true };
    if (!committed.completionEventPublished) {
      try {
        await this.emit(
          {
            type: "match_completed",
            matchId: room.id,
            accountIds: this.roomAudience(repaired.room),
            result: committed.result,
          },
          room.id,
        );
      } catch (error) {
        process.stderr.write(
          `Failed to publish completed match ${room.id}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return { room: repaired.room, retryRequired: true };
      }
    }

    const backupDiscarded = !dev || await this.discardMatchDatabaseBackup(room.id);
    const retryRequired = !repaired.cleanupComplete || !backupDiscarded;
    if (!retryRequired) {
      const pending = await this.deps.store.listPendingBackupCleanupMatchIds();
      if (pending.includes(room.id)) {
        await this.deps.store.savePendingBackupCleanupMatchIds(pending.filter((id) => id !== room.id));
      }
    }
    if (!retryRequired) this.retentionScheduler?.request(room.id);
    return { room: repaired.room, retryRequired };
  }

  private findInvitation(invitations: PartyInvitationRecord[], invitationId: string): PartyInvitationRecord {
    const invitation = invitations.find((candidate) => candidate.id === invitationId);
    if (!invitation) throw new Error(`party invitation not found: ${invitationId}`);
    return invitation;
  }

  private requireOpenParty(party: PartyRecord, allowPending = false): void {
    if ((party.status ?? "open") !== "open") throw new Error("party is not open");
    if (!allowPending && party.matchmakingPendingAt) throw new Error("party preparation is active");
  }

  private async emitPartyUpdated(publicParty: PublicPartyRecord): Promise<void> {
    await this.emit({
      type: "party_updated",
      accountIds: publicParty.memberAccountIds,
      party: publicParty,
    });
  }

  private resolveAcceptedInvitationAndExpireOthers(
    invitations: PartyInvitationRecord[],
    accepted: PartyInvitationRecord,
    resolvedAt: string,
  ): PartyInvitationRecord[] {
    return invitations.map((invitation) => {
      if (invitation.id === accepted.id) return { ...invitation, status: "accepted", resolvedAt };
      if (invitation.toAccountId === accepted.toAccountId && invitation.status === "pending") {
        return { ...invitation, status: "expired", resolvedAt };
      }
      return invitation;
    });
  }

  private async emitResolvedInvitations(
    previous: PartyInvitationRecord[],
    next: PartyInvitationRecord[],
  ): Promise<void> {
    for (const invitation of next) {
      const previousInvitation = previous.find((candidate) => candidate.id === invitation.id);
      if (previousInvitation?.status === "pending" && invitation.status !== "pending") {
        this.clearPartyInviteTimeout(invitation.id);
        const publicInvitation = await this.toPartyInvitationDto(invitation);
        await this.emit({ type: "party_invite_resolved", accountIds: [invitation.fromAccountId, invitation.toAccountId], invitation: publicInvitation });
      }
    }
  }

  private async expirePendingInvitationsForAccount(accountId: string): Promise<void> {
    const invitations = await this.deps.store.listInvitations();
    const resolvedAt = this.now();
    const resolvedInvitations = invitations.map((invitation) =>
      invitation.toAccountId === accountId && invitation.status === "pending"
        ? { ...invitation, status: "expired" as const, resolvedAt }
        : invitation,
    );
    await this.deps.store.saveInvitations(resolvedInvitations);
    await this.emitResolvedInvitations(invitations, resolvedInvitations);
  }

  private async expirePendingInvitationsForParty(partyId: string): Promise<void> {
    const invitations = await this.deps.store.listInvitations();
    const resolvedAt = this.now();
    const resolvedInvitations = invitations.map((invitation): PartyInvitationRecord => (
      invitation.partyId === partyId && invitation.status === "pending"
        ? { ...invitation, status: "expired", resolvedAt }
        : invitation
    ));
    if (resolvedInvitations.every((invitation, index) => invitation === invitations[index])) return;

    await this.deps.store.saveInvitations(resolvedInvitations);
    await this.emitResolvedInvitations(invitations, resolvedInvitations);
  }

  private schedulePartyMatchmakingStart(party: PartyRecord): void {
    if (!party.matchmakingPendingAt || !getPendingPreparation(party)) return;
    const deadline = getPendingPreparation(party)!.deadlineAt;
    this.clearPartyMatchmakingTimeout(party.id);
    const timeout = this.setTimeoutFn(() => {
      void this.retryScheduledPartyMatchmakingStart(party.id, deadline);
    }, Math.max(0, Date.parse(deadline) - Date.parse(this.now())));
    if (this.unrefReadyTimeouts) timeout.unref?.();
    this.partyMatchmakingTimeouts.set(party.id, { startAt: deadline, timeout });
  }

  private schedulePartyMatchmakingRetry(partyId: string, deadline: string): void {
    if (this.shutdownRequested) return;
    this.clearPartyMatchmakingTimeout(partyId);
    const timeout = this.setTimeoutFn(() => {
      void this.retryScheduledPartyMatchmakingStart(partyId, deadline);
    }, 1000);
    if (this.unrefReadyTimeouts) timeout.unref?.();
    this.partyMatchmakingTimeouts.set(partyId, { startAt: deadline, timeout });
  }

  private async retryScheduledPartyMatchmakingStart(partyId: string, deadline: string): Promise<void> {
    try {
      await this.startScheduledPartyMatchmaking(partyId, deadline);
      return;
    } catch (error) {
      process.stderr.write("Scheduled party matchmaking failed for " + partyId + ": " + String(error) + "\n");
    }
    if (this.shutdownRequested) return;

    let party: PartyRecord | undefined;
    try {
      party = (await this.deps.store.listParties()).find((entry) => entry.id === partyId);
    } catch (error) {
      process.stderr.write("Scheduled party matchmaking state read failed for " + partyId + ": " + String(error) + "\n");
      this.schedulePartyMatchmakingRetry(partyId, deadline);
      return;
    }
    if (party?.lockedMatchId && getPendingPreparation(party)?.deadlineAt === deadline) {
      this.schedulePartyMatchmakingRetry(partyId, deadline);
    } else {
      this.clearPartyMatchmakingTimeout(partyId);
    }
  }

  private async startScheduledPartyMatchmaking(partyId: string, deadline: string): Promise<void> {
    const party = (await this.deps.store.listParties()).find((entry) => entry.id === partyId);
    if (!party?.lockedMatchId || getPendingPreparation(party)?.deadlineAt !== deadline) {
      this.clearPartyMatchmakingTimeout(partyId);
      return;
    }
    if (Date.parse(this.now()) < Date.parse(deadline)) {
      this.schedulePartyMatchmakingStart(party);
      return;
    }
    await this.cancelScheduledPartyMatchmaking(partyId, deadline, "match_failed");
  }

  private async cancelScheduledPartyMatchmaking(
    partyId: string,
    deadline?: string,
    reason?: string,
    shouldContinue: () => boolean = () => true,
    expectedMatchId?: string,
  ): Promise<void> {
    const isCurrent = () => !this.shutdownRequested && shouldContinue();
    const restorePartyIfUnchanged = async (
      expected: PartyRecord,
      replacement: PartyRecord,
    ): Promise<boolean> => {
      if (this.shutdownRequested || this.backgroundTasksStopping) return false;
      const parties = await this.deps.store.listParties();
      const current = parties.find((entry) => entry.id === partyId);
      if (!current || current.lockedMatchId !== expected.lockedMatchId) return false;
      if (JSON.stringify(current) === JSON.stringify(replacement)) return true;
      if (JSON.stringify(current) !== JSON.stringify(expected)) return false;
      await this.deps.store.saveParties(parties.map((entry) => (entry.id === partyId ? replacement : entry)));
      return true;
    };
    const restorePartyAndResumePreparation = async (
      expected: PartyRecord,
      replacement: PartyRecord,
    ): Promise<boolean> => {
      const restored = await this.enqueueMutation(() => restorePartyIfUnchanged(expected, replacement));
      if (!restored || !replacement.matchmakingPendingAt || !getPendingPreparation(replacement) || !replacement.lockedMatchId) return restored;
      const matchId = replacement.lockedMatchId;
      const task = this.ensureMatchTask(matchId);
      const previousDraft = task.draft;
      if (previousDraft) await previousDraft;
      let parties = await this.deps.store.listParties();
      let current = parties.find((entry) => entry.id === partyId && entry.lockedMatchId === matchId);
      if (!current?.draft) {
        if (task.draft === previousDraft) task.draft = undefined;
        await this.ensurePendingDraft(partyId, matchId);
        parties = await this.deps.store.listParties();
        current = parties.find((entry) => entry.id === partyId && entry.lockedMatchId === matchId);
      }
      if (!current || !getPendingPreparation(current)
        || getPendingPreparation(current)!.cancelled
        || getPendingPreparation(current)!.deadlineAt !== getPendingPreparation(replacement)!.deadlineAt
        || !current.draft) {
        throw new Error(`Preload party ${partyId} could not be resumed with a persisted draft`);
      }
      this.schedulePartyMatchmakingStart(current);
      await this.startPartyMatchmaking(current.ownerAccountId, {}, matchId);
      return true;
    };
    const schedulePartyRestoreRetry = (key: string, expected: PartyRecord, replacement: PartyRecord): void => {
      this.scheduleStaleCompensationRetry(key, "Preload cancellation compensation", async () => {
        await restorePartyAndResumePreparation(expected, replacement);
      });
    };

    const cancellation = await this.enqueueMutation(async () => {
      if (!isCurrent()) return undefined;
      const parties = await this.deps.store.listParties();
      if (!isCurrent()) return undefined;
      const party = parties.find((entry) => entry.id === partyId);
      if (!party || !getPendingPreparation(party) || !party.lockedMatchId
        || (expectedMatchId && party.lockedMatchId !== expectedMatchId)
        || (deadline && getPendingPreparation(party)!.deadlineAt !== deadline)) return undefined;
      const cancelledParty = { ...party, pendingPreparation: { deadlineAt: getPendingPreparation(party)!.deadlineAt, cancelled: true }, preload: undefined };
      if (!isCurrent()) return undefined;
      await this.deps.store.saveParties(parties.map((entry) => (entry.id === partyId ? cancelledParty : entry)));
      if (!isCurrent()) {
        return { resumePreload: true, cancelledParty, party };
      }
      this.clearPartyMatchmakingTimeout(partyId);
      return { matchId: party.lockedMatchId, party, cancelledParty };
    });

    if (!cancellation) {
      if (isCurrent() && (!expectedMatchId || this.preparationCancellationFailureEvents.get(partyId) === expectedMatchId)) {
        this.preparationCancellationFailureEvents.delete(partyId);
      }
      return;
    }
    if ("resumePreload" in cancellation) {
      try {
        await restorePartyAndResumePreparation(cancellation.cancelledParty, cancellation.party);
      } catch (error) {
        process.stderr.write("Stale preload cancellation compensation failed for " + partyId + ": " + String(error) + "\n");
        schedulePartyRestoreRetry("preload-cancel:" + partyId + ":" + cancellation.party.lockedMatchId, cancellation.cancelledParty, cancellation.party);
      }
      return;
    }
    if (!isCurrent()) return;

    await this.stopMatchTask(cancellation.matchId);
    if (!isCurrent()) {
      try {
        await restorePartyAndResumePreparation(cancellation.cancelledParty, cancellation.party);
      } catch (error) {
        process.stderr.write("Stale preload stop compensation failed for " + partyId + ": " + String(error) + "\n");
        schedulePartyRestoreRetry("preload-stop:" + partyId + ":" + cancellation.matchId, cancellation.cancelledParty, cancellation.party);
      }
      return;
    }

    const unlockCompensation = await this.enqueueMutation(async () => {
      if (!isCurrent()) return;
      const parties = await this.deps.store.listParties();
      if (!isCurrent()) return;
      const party = parties.find((entry) => entry.id === partyId);
      if (party?.lockedMatchId !== cancellation.matchId || !getPendingPreparation(party)?.cancelled) {
        if (isCurrent() && this.preparationCancellationFailureEvents.get(partyId) === cancellation.matchId) {
          this.preparationCancellationFailureEvents.delete(partyId);
        }
        return;
      }
      if (reason && this.preparationCancellationFailureEvents.get(partyId) !== cancellation.matchId) {
        await this.emit({ type: "match_failed", matchId: cancellation.matchId, accountIds: party.memberAccountIds, error: reason });
        this.preparationCancellationFailureEvents.set(partyId, cancellation.matchId);
      }
      if (!isCurrent()) return;
      const updated = {
        ...party,
        lockedMatchId: undefined,
        matchmakingPendingAt: undefined,
        matchmakingDev: undefined, matchmakingForcedBalance: undefined,
        pendingPreparation: undefined, preload: undefined,
        draft: undefined,
        updatedAt: this.now(),
      };
      await this.deps.store.saveParties(parties.map((entry) => (entry.id === partyId ? updated : entry)));
      if (!isCurrent()) return updated;
      this.preparationCancellationFailureEvents.delete(partyId);
      const publicParty = await this.toPlayerPublicParty(updated);
      if (!isCurrent()) return;
      await this.emitPartyUpdated(publicParty);
      if (!isCurrent()) return;
      await this.emitOccupancyUpdated();
    });
    if (unlockCompensation) {
      try {
        await restorePartyAndResumePreparation(unlockCompensation, cancellation.party);
      } catch (error) {
        process.stderr.write("Stale preload unlock compensation failed for " + partyId + ": " + String(error) + "\n");
        schedulePartyRestoreRetry(
          "preload-unlock:" + partyId + ":" + cancellation.matchId,
          unlockCompensation,
          cancellation.party,
        );
      }
    }
  }

  private clearPartyMatchmakingTimeout(partyId: string): void {
    const entry = this.partyMatchmakingTimeouts.get(partyId);
    if (!entry) return;
    this.clearTimeoutFn(entry.timeout);
    this.partyMatchmakingTimeouts.delete(partyId);
  }

  private schedulePartyInviteTimeout(invitation: PartyInvitationRecord): void {
    if (invitation.status !== "pending") return;
    this.clearPartyInviteTimeout(invitation.id);
    const deadlineAt = new Date(Date.parse(invitation.createdAt) + PARTY_INVITE_TIMEOUT_MS).toISOString();
    const timeout = this.setTimeoutFn(() => {
      void this.retryPartyInviteTimeout(invitation.id, deadlineAt);
    }, Math.max(0, Date.parse(deadlineAt) - Date.parse(this.now())));
    if (this.unrefReadyTimeouts) timeout.unref?.();
    this.partyInviteTimeouts.set(invitation.id, timeout);
  }

  private isPartyInviteOverdue(invitation: PartyInvitationRecord): boolean {
    if (invitation.status !== "pending") return false;
    const createdAtMs = Date.parse(invitation.createdAt);
    const nowMs = Date.parse(this.now());
    return Number.isFinite(createdAtMs) && Number.isFinite(nowMs) && nowMs - createdAtMs >= PARTY_INVITE_TIMEOUT_MS;
  }

  private async timeoutOverduePartyInvites(invitations: PartyInvitationRecord[]): Promise<PartyInvitationRecord[]> {
    if (!invitations.some((invitation) => this.isPartyInviteOverdue(invitation))) return invitations;
    const resolvedAt = this.now();
    const resolvedInvitations = invitations.map((invitation) => (
      this.isPartyInviteOverdue(invitation)
        ? { ...invitation, status: "timed_out" as const, resolvedAt }
        : invitation
    ));
    await this.deps.store.saveInvitations(resolvedInvitations);
    await this.emitResolvedInvitations(invitations, resolvedInvitations);
    return resolvedInvitations;
  }

  private clearPartyInviteTimeout(invitationId: string): void {
    const timeout = this.partyInviteTimeouts.get(invitationId);
    if (!timeout) return;
    this.clearTimeoutFn(timeout);
    this.partyInviteTimeouts.delete(invitationId);
  }

  private schedulePartyInviteRetry(invitationId: string, deadlineAt: string): void {
    if (this.shutdownRequested) return;
    this.clearPartyInviteTimeout(invitationId);
    const timeout = this.setTimeoutFn(() => {
      void this.retryPartyInviteTimeout(invitationId, deadlineAt);
    }, 1000);
    if (this.unrefReadyTimeouts) timeout.unref?.();
    this.partyInviteTimeouts.set(invitationId, timeout);
  }

  private async retryPartyInviteTimeout(invitationId: string, deadlineAt: string): Promise<void> {
    try {
      await this.timeoutPartyInvite(invitationId, deadlineAt);
      return;
    } catch (error) {
      process.stderr.write("Party invitation expiry failed for " + invitationId + ": " + String(error) + "\n");
    }
    if (this.shutdownRequested) return;

    let invitation: PartyInvitationRecord | undefined;
    try {
      invitation = (await this.deps.store.listInvitations()).find((entry) => entry.id === invitationId);
    } catch (error) {
      process.stderr.write("Party invitation expiry state read failed for " + invitationId + ": " + String(error) + "\n");
      this.schedulePartyInviteRetry(invitationId, deadlineAt);
      return;
    }
    const currentDeadlineAt = invitation
      ? new Date(Date.parse(invitation.createdAt) + PARTY_INVITE_TIMEOUT_MS).toISOString()
      : undefined;
    if (invitation?.status === "pending" && currentDeadlineAt === deadlineAt) {
      this.schedulePartyInviteRetry(invitationId, deadlineAt);
    } else {
      this.clearPartyInviteTimeout(invitationId);
    }
  }

  private timeoutPartyInvite(invitationId: string, expectedDeadlineAt: string): Promise<void> {
    return this.enqueueMutation(async () => {
      const invitations = await this.deps.store.listInvitations();
      const invitation = invitations.find((candidate) => candidate.id === invitationId);
      const deadlineAt = invitation
        ? new Date(Date.parse(invitation.createdAt) + PARTY_INVITE_TIMEOUT_MS).toISOString()
        : undefined;
      if (!invitation || invitation.status !== "pending" || deadlineAt !== expectedDeadlineAt) {
        this.clearPartyInviteTimeout(invitationId);
        return;
      }
      if (Date.parse(this.now()) < Date.parse(expectedDeadlineAt)) {
        this.schedulePartyInviteTimeout(invitation);
        return;
      }
      const resolvedInvitation: PartyInvitationRecord = { ...invitation, status: "timed_out", resolvedAt: this.now() };
      const resolvedInvitations = invitations.map((candidate) => (candidate.id === invitationId ? resolvedInvitation : candidate));
      await this.deps.store.saveInvitations(resolvedInvitations);
      this.clearPartyInviteTimeout(invitationId);
      await this.emitResolvedInvitations(invitations, resolvedInvitations);
    });
  }

  private async readMatchmakingSnapshot<T extends object>(read: () => Promise<T>): Promise<T> {
    const window = this.activeRetryRollback;
    if (window) {
      const snapshot = await this.readDuringRetryRollback(window, read);
      if (snapshot !== undefined && this.activeRetryRollback === window) return snapshot;
    }

    let pending: { read: () => Promise<T>; resolve: (snapshot: T) => void; reject: (error: unknown) => void } | undefined;
    const result = new Promise<T>((resolve, reject) => { pending = { read, resolve, reject }; });
    const takePending = () => {
      const operation = pending;
      // A reader served during rollback leaves only an empty slot in the write queue.
      pending = undefined;
      this.retryRollbackReaders.delete(onRollback);
      return operation;
    };
    const onRollback = (window: symbol) => {
      const rollbackRead = pending?.read;
      if (!rollbackRead) return;
      void this.readDuringRetryRollback(window, rollbackRead).then(snapshot => {
        if (snapshot !== undefined && this.activeRetryRollback === window) takePending()?.resolve(snapshot);
      }, error => {
        if (this.activeRetryRollback === window) takePending()?.reject(error);
      });
    };
    this.retryRollbackReaders.add(onRollback);
    void this.enqueueMutation(async () => {
      const operation = takePending();
      if (!operation) return;
      try { operation.resolve(await operation.read()); }
      catch (error) { operation.reject(error); }
    });
    if (this.activeRetryRollback) onRollback(this.activeRetryRollback);
    return result;
  }

  private async readDuringRetryRollback<T extends object>(window: symbol, read: () => Promise<T>): Promise<T | undefined> {
    // Restore holds the write queue without changing the persisted matchmaking state.
    try {
      const snapshot = await read();
      if (this.activeRetryRollback === window) return snapshot;
    } catch (error) {
      if (this.activeRetryRollback === window) throw error;
    }
    return undefined;
  }

  private enqueueMutation<T>(run: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(run, run);
    this.mutationQueue = next.catch(() => undefined);
    return next;
  }

  private assertServiceAcceptingMatchmaking(): void {
    if (this.startupRecoveryPending) throw new Error("matchmaking is already active");
    if (this.maintenanceRequested) throw Object.assign(new Error("maintenance_in_progress"), { code: "maintenance_in_progress" });
    if (this.shutdownRequested) throw new Error("matchmaking service is shutting down");
  }



  private async emit(event: RealtimeEvent, matchId?: string): Promise<void> {
    const emittedEvent: RealtimeEvent = event.type === "match_completed"
      ? { ...event, eventId: `match_completed:${event.matchId}` }
      : event;
    // A persisted completion event is the restart-recovery proof, so publish it first.
    if (emittedEvent.type === "match_completed") {
      this.deps.events?.publish(emittedEvent);
    }
    if (matchId && emittedEvent.type !== "match_failed") {
      try {
        await this.deps.records?.appendEvent(matchId, { ...emittedEvent, at: this.now() });
      } catch (error) {
        process.stderr.write(
          `Failed to append match event for ${matchId}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        if (emittedEvent.type === "match_completed") throw error;
      }
    }
    if (emittedEvent.type !== "match_completed") {
      this.deps.events?.publish(emittedEvent);
    }
  }


  private async emitOccupancyUpdated(): Promise<void> {
    await this.emit({ type: "matchmaking_occupancy_updated", occupancy: await this.getOccupancy() });
  }

  private async emitReadyRoomCreatedPerAccount(room: MatchRoomRecord): Promise<void> {
    for (const accountId of this.roomAudience(room)) {
      await this.emit(
        { type: "match_room_created", matchId: room.id, accountIds: [accountId], room: this.toPlayerPublicRoom(room, accountId) },
        room.id,
      );
    }
  }

  private async emitRoomUpdated(room: MatchRoomRecord): Promise<void> {
    const audience = this.roomAudience(room);
    if (room.phase === "ready") {
      for (const accountId of audience) {
        await this.emit(
          { type: "match_room_updated", matchId: room.id, accountIds: [accountId], room: this.toPlayerPublicRoom(room, accountId) },
          room.id,
        );
      }
      return;
    }
    await this.emit(
      { type: "match_room_updated", matchId: room.id, accountIds: audience, room: this.toPublicRoom(room) },
      room.id,
    );
  }





  private schedulePreparationFailureRecovery(
    matchId: string,
    stage: "room_transition" | "server_preparation",
    error: unknown,
    attempt?: GameServerAttempt,
  ): void {
    const details: Record<string, string> = { matchId, stage };
    if (attempt) details.attemptId = attempt.id;
    if (typeof error === "string") details.message = error;
    if (error && typeof error === "object") {
      const fields = error as Record<string, unknown>;
      for (const field of ["message", "code", "syscall", "path", "dest"]) {
        if (typeof fields[field] === "string") details[field] = fields[field];
      }
    }
    process.stderr.write("Match preparation failed: " + JSON.stringify(details) + "\n");
    this.clearReadyTimeout(matchId);
    const task = this.matchTasks.get(matchId);
    if (stage === "server_preparation" && attempt && task && this.mapRevealTimers.has(matchId)) {
      task.resumeMapReveal = true;
    }
    this.clearMapReveal(matchId);
    if (stage === "server_preparation" && attempt && task) {
      if (attempt.number === 1 && sameGameServerAttempt(task.nextAttempt, attempt)) {
        this.scheduleStaleCompensationRetry("server-reservation:" + attempt.id, "First game server reservation", async () => {
          await task.prepare;
          await this.trackCleanup(this.reserveFirstGameServerAttempt(matchId, task));
        });
        return;
      }
      if (sameGameServerAttempt(task.attempt, attempt)) {
        this.scheduleServerExitRecovery(matchId, undefined, attempt);
        return;
      }
    }
    this.scheduleInterruptedMatchRecovery(matchId, attempt, "Match preparation recovery");
  }

  private scheduleInterruptedMatchRecovery(matchId: string, attempt: GameServerAttempt | undefined, description: string): void {
    const key = interruptedRecoveryKey(matchId, attempt);
    if (this.staleCompensationAttempts.has(key)) return;
    this.scheduleStaleCompensationRetry(key, description, async () => {
      const pending = this.recoverInterruptedMatches(new Set([matchId]), attempt).then(result => {
        if (result.pendingCleanupMatchIds.includes(matchId)) throw new Error("interrupted recovery remains pending");
      });
      await this.trackCleanup(pending);
    });
  }

  private async saveRoomAfterMapSelected(rooms: MatchRoomRecord[], room: MatchRoomRecord, finalMap: string): Promise<MatchRoomRecord> {
    if (rooms.some((candidate) => candidate.id !== room.id && isServerManagedPhase(candidate.phase))) {
      return this.failMatchRoom(rooms, room, "match_failed");
    }
    const preparing: MatchRoomRecord = { ...room, phase: "server_prepare", connect: undefined, databaseWriteStarted: false };
    await this.deps.store.saveRooms(rooms.map((candidate) => candidate.id === room.id ? preparing : candidate));
    this.clearMapReveal(room.id);
    await this.emit({ type: "server_preparing", matchId: room.id, accountIds: this.roomAudience(preparing) }, room.id);
    if (!this.deps.executor || this.shutdownRequested || this.backgroundTasksStopping) return preparing;
    const task = this.ensureMatchTask(room.id);
    if (!task.prepare) {
      task.prepare = Promise.resolve().then(async () => {
        try {
          await task.backup;
          const saved = await this.readSavedMatchPlan(room.id);
          const plan = saved?.map === finalMap ? saved : await this.buildMatchPlan(preparing, finalMap);
          if (plan !== saved) await this.deps.records?.saveMatchPlan(plan);
          task.plan = plan;
          await this.reserveFirstGameServerAttempt(room.id, task);
        } catch (error) {
          this.handleGameServerPreparationFailure(room.id, error, task.nextAttempt);
        }
      });
      void task.prepare.catch((error: unknown) => process.stderr.write(`Match task failed: ${String(error)}\n`));
    }
    return preparing;
  }

  private canLaunchMatchTask(task: MatchTask): boolean {
    return !task.cancelled && !this.shutdownRequested && !this.backgroundTasksStopping && !this.startupRecoveryPending;
  }

  private handleGameServerPreparationFailure(matchId: string, error: unknown, attempt?: GameServerAttempt): void {
    if (error instanceof GameServerStartupExitError) {
      // The executor is already handing the observed exit off or scheduling its durable checkpoint.
      process.stderr.write("Game server exited during preparation for " + matchId + "\n");
      return;
    }
    this.schedulePreparationFailureRecovery(matchId, "server_preparation", error, attempt);
  }

  private reserveFirstGameServerAttempt(matchId: string, task: MatchTask): Promise<void> {
    return this.enqueueMutation(async () => {
      const rooms = await this.deps.store.listRooms();
      const room = rooms.find(entry => entry.id === matchId);
      if (!this.canLaunchMatchTask(task) || this.matchTasks.get(matchId) !== task || task.attempt ||
          room?.phase !== "server_prepare") return;
      if ((room.databaseWriteStarted || room.gameServerAttempt) &&
          (!task.nextAttempt || !sameGameServerAttempt(room.gameServerAttempt, task.nextAttempt))) return;
      if (await this.deps.records?.readCompletedMatch?.(matchId)) {
        this.scheduleCommittedMatchRecovery(matchId);
        return;
      }
      await this.assertNoUnresolvedFailedDatabaseBackups(rooms, matchId);
      if (!this.canLaunchMatchTask(task)) return;
      const first = task.nextAttempt ??= { id: randomUUID(), number: 1 };
      await this.registerGameServerAttempt(rooms, room, first);
      if (await this.deps.records?.readCompletedMatch?.(matchId)) {
        this.scheduleCommittedMatchRecovery(matchId);
        return;
      }
      this.dispatchRegisteredGameServer(task, first);
    });
  }

  private async registerGameServerAttempt(
    rooms: MatchRoomRecord[], room: MatchRoomRecord, attempt: GameServerAttempt, previous?: GameServerAttempt,
  ): Promise<MatchRoomRecord> {
    const databaseWriteStarted = previous === undefined;
    const reserved: MatchRoomRecord = { ...room, gameServerAttempt: attempt, gameServerRetryFrom: previous, databaseWriteStarted };
    try {
      await this.deps.store.saveRooms(rooms.map(entry => entry.id === room.id ? reserved : entry), { durable: true });
    } catch (error) {
      const persisted = await this.deps.store.listRooms();
      const current = persisted.find(entry => entry.id === room.id);
      if (!current || !sameGameServerAttempt(current.gameServerAttempt, attempt) ||
          !sameGameServerAttempt(current.gameServerRetryFrom, previous) || current.databaseWriteStarted !== databaseWriteStarted) throw error;
      // A failed directory sync may leave the candidate visible before it is durable.
      await this.deps.store.saveRooms(persisted, { durable: true });
      return current;
    }
    return reserved;
  }

  private dispatchRegisteredGameServer(task: MatchTask, attempt: GameServerAttempt): boolean {
    const plan = task.plan;
    if (!plan || !this.canLaunchMatchTask(task) || this.matchTasks.get(plan.id) !== task ||
        !sameGameServerAttempt(task.nextAttempt, attempt)) return false;
    task.attempt = attempt;
    task.nextAttempt = undefined;
    task.prepare = Promise.resolve().then(() => this.prepareRegisteredGameServer(task, plan, attempt))
      .catch(error => this.handleGameServerPreparationFailure(plan.id, error, attempt));
    return true;
  }

  private async prepareRegisteredGameServer(task: MatchTask, plan: MatchPlan, attempt: GameServerAttempt): Promise<void> {
    if (!this.canLaunchMatchTask(task) || this.matchTasks.get(plan.id) !== task ||
        !sameGameServerAttempt(task.attempt, attempt)) return;
    const connect = await this.deps.executor!.prepare(plan, task.controller.signal, attempt);
    await this.enqueueMutation(async () => {
      const rooms = await this.deps.store.listRooms();
      const room = rooms.find(entry => entry.id === plan.id);
      if (!this.canLaunchMatchTask(task) || !room || (room.phase !== "server_prepare" && room.phase !== "connect") ||
          room.gameServerAttempt?.id !== attempt.id) return;
      if (this.deps.records?.readCompletedMatch && await this.deps.records.readCompletedMatch(room.id)) return;
      if (!this.canLaunchMatchTask(task)) return;
      const connected: MatchRoomRecord = { ...room, phase: "connect", connect };
      await this.deps.store.saveRooms(rooms.map(entry => entry.id === room.id ? connected : entry));
      await this.deps.records?.saveStatus(room.id, { phase: "connect", connect });
      if (!this.canLaunchMatchTask(task)) return;
      if (task.resumeMapReveal) {
        this.scheduleMapReveal(connected);
        delete task.resumeMapReveal;
      }
      await this.emit({ type: "connect_ready", matchId: room.id, accountIds: this.roomAudience(connected), connect }, room.id);
    });
  }

  private async buildMatchPlan(room: MatchRoomRecord, map: string): Promise<MatchPlan> {
    const rankmeScoresBefore = await this.rankmeScoresBefore(room);
    return {
      id: room.id,
      phase: "server_prepare",
      ...(room.matchPolicy ? { matchPolicy: room.matchPolicy } : {}),
      ...(room.dev === true ? { dev: true as const } : {}),
      map,
      teamA: room.teamA,
      teamB: room.teamB,
      connectPassword: `match_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      createdAt: this.now(),
      ...(rankmeScoresBefore ? { rankmeScoresBefore } : {}),
    };
  }

  private async rankmeScoresBefore(room: MatchRoomRecord): Promise<Record<string, number> | undefined> {
    const rankme = this.deps.rankme;
    if (!rankme) return undefined;
    const entries = await Promise.all(
      [...room.teamA.participants, ...room.teamB.participants]
        .filter((participant) => participant.kind === "human" && participant.steam64)
        .map(async (participant) => {
          const steam64 = participant.steam64!;
          const lookup = await lookupRankmeScore(rankme, steam64);
          if (lookup.status === "found") return [steam64, lookup.score] as const;
          if (lookup.status === "missing") {
            return [steam64, DEFAULT_RANKME_SCORE] as const;
          }
          throw new Error("rankme starting score unavailable");
        }),
    );
    const rankmeScoresBefore = Object.fromEntries(entries);
    return Object.keys(rankmeScoresBefore).length > 0 ? rankmeScoresBefore : undefined;
  }

  private async applyRankmeScores(
    players: MatchPlayerResult[],
    rankmeScoresBefore: Record<string, number> | undefined,
    dev: boolean,
  ): Promise<MatchPlayerResult[]> {
    if (!rankmeScoresBefore) return players;
    if (dev) {
      return players.map((player) => {
        const before = rankmeScoresBefore[player.steam64];
        return player.kind === "human" && typeof before === "number" && Number.isFinite(before)
          ? { ...player, rankmeScore: before, rankmeScoreDelta: 0 }
          : player;
      });
    }
    if (!this.deps.rankme) return players;
    return Promise.all(players.map(async (player) => {
      const before = rankmeScoresBefore[player.steam64];
      if (player.kind !== "human" || typeof before !== "number" || !Number.isFinite(before)) return player;
      const after = await lookupRankmeScore(this.deps.rankme!, player.steam64);
      if (after.status !== "found") throw new Error("rankme final score unavailable");
      return { ...player, rankmeScore: after.score, rankmeScoreDelta: after.score - before };
    }));
  }

  private async readSavedMatchPlan(matchId: string): Promise<MatchPlan | undefined> {
    try {
      return await this.deps.records?.readMatchPlan(matchId);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("JSON file does not exist:")) {
        return undefined;
      }
      throw error;
    }
  }

  private retryRollbackCompleted(matchId: string, attempt?: GameServerAttempt): boolean {
    const task = this.matchTasks.get(matchId);
    return Boolean(attempt && task?.nextAttempt && sameGameServerAttempt(task.attempt, attempt));
  }

  private async assertMatchDatabaseRestoreSafe(matchId: string, rooms: MatchRoomRecord[], attempt?: GameServerAttempt): Promise<void> {
    const backupTime = Date.parse(await this.deps.databaseBackup?.createdAt?.(matchId) ?? "");
    for (const candidate of rooms) {
      if (candidate.id === matchId) continue;
      // The committed record remains authoritative when room reconciliation fails.
      // Read failures must retain the backup instead of allowing an older restore.
      const committed = await this.deps.records?.readCompletedMatch(candidate.id);
      const completedAt = committed?.result.completedAt
        ?? (candidate.phase === "completed" ? candidate.terminalStateAt : undefined);
      const completed = !!committed || candidate.phase === "completed";
      if ((completed && !matchCompletedBeforeBackup(completedAt, backupTime))
        || (!completed && candidate.databaseWriteStarted !== false && isServerManagedPhase(candidate.phase))) {
        throw new Error(`Database restore blocked by conflicting match ${candidate.id}`);
      }
    }
    if (attempt && !await this.deps.executor?.confirmGameServerExit?.(matchId, attempt)) {
      throw new Error("Game server exit remains unconfirmed before database restore: " + matchId);
    }
  }

  private async restoreTerminalMatchDatabase(
    rooms: MatchRoomRecord[],
    room: MatchRoomRecord,
    { allowMissingBackup = false, beforeImport }: {
      allowMissingBackup?: boolean;
      beforeImport?: () => Promise<boolean>;
    } = {},
  ): Promise<MatchRoomRecord | undefined> {
    const gameKey = gameServerRecordKey(room.id, room.gameServerAttempt);
    if (!this.pendingTerminalRollbackCheckpoints.has(gameKey)) {
      if (room.databaseWriteStarted === false || !this.deps.databaseBackup ||
          (allowMissingBackup && !await this.databaseBackupExists(room.id))) return room;
      if (!this.retryRollbackCompleted(room.id, room.gameServerAttempt) &&
          !await this.restoreMatchDatabase(room.id, { beforeImport })) return undefined;
      // Keep the successful import if saving the checkpoint has to be retried.
      this.pendingTerminalRollbackCheckpoints.add(gameKey);
    }
    const checkpoint = asRolledBackRoom(room);
    const roomIndex = rooms.findIndex(entry => entry.id === room.id);
    const updatedRooms = rooms.slice();
    updatedRooms[roomIndex] = checkpoint;
    await this.deps.store.saveRooms(updatedRooms, { durable: true });
    rooms[roomIndex] = checkpoint;
    this.pendingTerminalRollbackCheckpoints.delete(gameKey);
    return checkpoint;
  }

  private async restoreMatchDatabase(
    matchId: string,
    { beforeImport, allowSnapshotReads = false }: {
      beforeImport?: () => Promise<boolean>;
      allowSnapshotReads?: boolean;
    } = {},
  ): Promise<boolean> {
    if (!this.deps.databaseBackup) return true;
    const window = allowSnapshotReads ? Symbol() : undefined;
    if (window) {
      this.activeRetryRollback = window;
      for (const notify of this.retryRollbackReaders) notify(window);
    }
    try {
      const rooms = await this.deps.store.listRooms();
      const room = rooms.find((candidate) => candidate.id === matchId);
      const attempt = room?.gameServerAttempt;
      this.assertDemosPrepared(matchId, attempt);
      if (room?.databaseWriteStarted === false || this.retryRollbackCompleted(matchId, attempt)) return true;
      await this.assertMatchDatabaseRestoreSafe(matchId, rooms, attempt);
      const outcome = await this.deps.databaseBackup.restore(matchId, { preserveBackup: true }, beforeImport);
      return outcome !== "deferred";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Failed to restore mysql backup for ${matchId}: ${message}\n`);
      return false;
    } finally {
      if (window) this.activeRetryRollback = undefined;
    }
  }

  private async databaseBackupExists(matchId: string): Promise<boolean> {
    if (!this.deps.databaseBackup) return false;
    if (this.deps.databaseBackup.exists) {
      try {
        return await this.deps.databaseBackup.exists(matchId);
      } catch (error) {
        process.stderr.write(`Failed to inspect mysql backup for ${matchId}: ${error instanceof Error ? error.message : String(error)}\n`);
        return true;
      }
    }
    return true;
  }

  private async assertNoUnresolvedFailedDatabaseBackups(rooms: MatchRoomRecord[], successorMatchId: string): Promise<void> {
    const pending = await this.deps.store.listPendingBackupCleanupMatchIds();
    if (pending.some((id) => id !== successorMatchId)) throw new Error("interrupted match recovery is pending");
    for (const room of rooms) {
      if (room.id === successorMatchId || room.phase !== "failed" || room.databaseWriteStarted === false) continue;
      if (!await this.databaseBackupExists(room.id)) continue;
      throw new Error(`cannot begin database write for ${successorMatchId}: unresolved mysql backup for failed match ${room.id}`);
    }
  }

  private async discardMatchDatabaseBackup(matchId: string): Promise<boolean> {
    try {
      await this.deps.databaseBackup?.discard(matchId);
      this.matchTasks.delete(matchId);
      return true;
    } catch (error) {
      process.stderr.write(`Failed to discard mysql backup for ${matchId}: ${error instanceof Error ? error.message : String(error)}\n`);
      return false;
    }
  }

  private async deleteFailedMatchArtifacts(matchId: string): Promise<void> {
    const room = (await this.deps.store.listRooms()).find((candidate) => candidate.id === matchId);
    const attempt = room?.gameServerAttempt;
    this.assertDemosSettled(matchId, attempt);
    if (room) {
      if (!this.interruptedMatchIds.has(matchId) && await this.deps.records?.readCompletedMatch?.(matchId)) {
        throw new Error("Cannot delete authoritative completed match");
      }
      this.applyFailedPlayerPolicy(room);
    }
    // Keep the attempt directory index until its game-side artifacts have been removed.
    if (attempt) await this.deps.executor?.deleteMatchArtifacts?.(matchId, attempt);
    let cleanupError: unknown;
    try {
      await this.deps.records?.deleteMatch(matchId);
    } catch (error) {
      cleanupError = error;
      process.stderr.write(`Failed to delete failed match record for ${matchId}: ${error instanceof Error ? error.message : String(error)}\n`);
    }

    try {
      if (!attempt) await this.deps.executor?.deleteMatchArtifacts?.(matchId);
    } catch (error) {
      cleanupError ??= error;
      process.stderr.write(`Failed to delete failed match artifacts for ${matchId}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    if (cleanupError) throw cleanupError;
  }

  private async requireAccount(accountId: string): Promise<void> {
    if (!(await this.deps.accounts.getById(accountId))) throw new Error(`account not found: ${accountId}`);
  }

  private displayNameForSteam64(steam64: string): string {
    const normalized = steam64.trim();
    const resolved = normalized ? this.deps.steamPersonas?.displayName(normalized)?.trim() : "";
    return resolved || normalized || "";
  }

  private displayNameForInvitationAccount(account: AccountRecord | null | undefined): string {
    return this.displayNameForSteam64(account?.steam64 ?? "");
  }

  private async toPartyInvitationDto(invitation: PartyInvitationRecord): Promise<PartyInvitationDto> {
    const [fromAccount, toAccount] = await Promise.all([
      this.deps.accounts.getById(invitation.fromAccountId),
      this.deps.accounts.getById(invitation.toAccountId),
    ]);
    return {
      id: invitation.id,
      partyId: invitation.partyId,
      fromAccountId: invitation.fromAccountId,
      toAccountId: invitation.toAccountId,
      status: invitation.status,
      createdAt: invitation.createdAt,
      ...(invitation.resolvedAt ? { resolvedAt: invitation.resolvedAt } : {}),
      fromDisplayName: this.displayNameForInvitationAccount(fromAccount),
      toDisplayName: this.displayNameForInvitationAccount(toAccount),
    };
  }

  private async toPlayerPublicParty(party: PartyRecord, cachedRankme = false): Promise<PublicPartyRecord> {
    const rankmeEntries = await Promise.all(
      party.memberAccountIds.map(async (accountId) => {
        const account = await this.deps.accounts.getById(accountId);
        const standing = account ? (await this.rankmeStandingForSteam64(account.steam64, cachedRankme)) ?? null : null;
        return [accountId, standing] as const;
      }),
    );
    const { draft: _draft, preload: _legacy, pendingPreparation: _pending, matchmakingForcedBalance: _forcedBalance, ...publicParty } = party;
    return { ...publicParty, rankmeStandings: Object.fromEntries(rankmeEntries) };
  }

  private async requireMatchmakingAccount(accountId: string): Promise<AccountRecord> {
    const account = await this.deps.accounts.getById(accountId);
    if (!account) throw new Error(`account not found: ${accountId}`);
    if (!account.steam64.trim()) throw new Error("steam64 required for matchmaking");
    return account;
  }

  private async toHumanParticipant(accountId: string): Promise<MatchParticipant> {
    const account = await this.deps.accounts.getById(accountId);
    if (!account) throw new Error(`account not found: ${accountId}`);
    const steam64 = account.steam64.trim();
    if (!steam64) throw new Error("steam64 required for matchmaking");

    const displayName = this.displayNameForSteam64(steam64);

    return {
      id: account.id,
      kind: "human",
      displayName,
      steam64,
      ...(displayName !== steam64 ? { steamPersonaName: displayName } : {}),
      accountId: account.id,
    };
  }

  private buildReadyStates(humans: MatchParticipant[]): MatchRoomReadyState[] {
    return humans.map((participant) => ({ accountId: participant.accountId ?? participant.id, ready: false }));
  }



  private scheduleReadyTimeout(room: MatchRoomRecord): void {
    if (room.phase !== "ready") return;

    const expectedDeadline = room.readyDeadlineAt;
    if (!expectedDeadline) return;
    const deadlineMs = Date.parse(expectedDeadline);
    const nowMs = Date.parse(this.now());
    if (!Number.isFinite(deadlineMs) || !Number.isFinite(nowMs)) return;

    this.clearReadyTimeout(room.id);
    const timeout = this.setTimeoutFn(() => {
      void this.retryReadyExpiration(room.id, expectedDeadline);
    }, Math.max(0, deadlineMs - nowMs));
    if (this.unrefReadyTimeouts) timeout.unref?.();
    this.readyTimeouts.set(room.id, timeout);
  }

  private scheduleReadyRetry(roomId: string, expectedDeadline: string): void {
    if (this.shutdownRequested) return;
    this.clearReadyTimeout(roomId);
    const timer = this.setTimeoutFn(() => {
      void this.retryReadyExpiration(roomId, expectedDeadline);
    }, 1000);
    if (this.unrefReadyTimeouts) timer.unref?.();
    this.readyTimeouts.set(roomId, timer);
  }

  private async retryReadyExpiration(roomId: string, expectedDeadline: string): Promise<void> {
    try {
      await this.expireReady(roomId, expectedDeadline);
    } catch (error) {
      process.stderr.write("Ready expiry failed for " + roomId + ": " + String(error) + "\n");
    }
    if (this.shutdownRequested) return;

    let rooms: MatchRoomRecord[];
    try {
      rooms = await this.deps.store.listRooms();
    } catch (error) {
      process.stderr.write("Ready expiry state read failed for " + roomId + ": " + String(error) + "\n");
      this.scheduleReadyRetry(roomId, expectedDeadline);
      return;
    }

    const room = rooms.find((entry) => entry.id === roomId);
    const currentDeadline = room?.readyDeadlineAt;
    if (room?.phase === "ready" && currentDeadline === expectedDeadline) {
      this.scheduleReadyRetry(roomId, expectedDeadline);
    }
  }

  private clearReadyTimeout(roomId: string): void {
    const timeout = this.readyTimeouts.get(roomId);
    if (!timeout) return;
    this.clearTimeoutFn(timeout);
    this.readyTimeouts.delete(roomId);
  }



  private humanParticipantsForRoom(room: MatchRoomRecord): MatchParticipant[] {
    const audience = new Set(this.roomAudience(room));
    return [...room.teamA.participants, ...room.teamB.participants].filter(
      (participant): participant is MatchParticipant => participant.kind === "human" && !!participant.accountId && audience.has(participant.accountId),
    );
  }

  private roomAudience(room: MatchRoomRecord): string[] {
    if (room.humanAccountIds && room.humanAccountIds.length > 0) return room.humanAccountIds;
    if (room.ready && room.ready.length > 0) return room.ready.map((entry) => entry.accountId);
    return [...room.teamA.participants, ...room.teamB.participants]
      .filter((participant) => participant.kind === "human" && participant.accountId)
      .map((participant) => participant.accountId as string);
  }

  private getMapPool(): string[] {
    const mapPool = this.deps.mapPool ?? DEFAULT_MAP_POOL;
    const normalized = mapPool.map((map) => map.trim()).filter(Boolean);
    if (normalized.length === 0) throw new Error("map pool is empty");
    return normalized;
  }

  private chooseRandomIndex(length: number): number {
    if (length <= 0) throw new Error("cannot choose from empty list");
    const random = this.random ?? Math.random;
    return Math.min(Math.floor(random() * length), length - 1);
  }

  private async buildMapSelection(): Promise<MapSelectionContent> {
    const mapPool = this.getMapPool();
    const recentMatchMaps = await this.listRecentMatchMaps();
    const finalMapPool = this.getFinalMapPool(mapPool, recentMatchMaps);
    const finalMap = finalMapPool[this.chooseRandomIndex(finalMapPool.length)]!;
    return { mapPool: mapPool.slice(), reel: [finalMap], finalMap };
  }

  private getFinalMapPool(mapPool: string[], recentMatchMaps: string[]): string[] {
    const recentMaps = new Set(recentMatchMaps.slice(-RECENT_MAP_EXCLUSION_COUNT));
    const eligibleMaps = mapPool.filter((map) => !recentMaps.has(map));
    return eligibleMaps.length > 0 ? eligibleMaps : mapPool;
  }

  private async listRecentMatchMaps(): Promise<string[]> {
    return this.deps.records?.listRecentMatchMaps(RECENT_MAP_EXCLUSION_COUNT) ?? [];
  }

  private hasInterruptedMatchRecovery(matchId: string, attempt?: GameServerAttempt): boolean {
    return Boolean(this.matchTasks.get(matchId)?.nextAttempt) ||
      this.staleCompensationAttempts.has(interruptedRecoveryKey(matchId, attempt)) ||
      this.staleCompensationAttempts.has(interruptedRecoveryKey(matchId)) ||
      this.staleCompensationAttempts.has("server-exit:" + gameServerRecordKey(matchId, attempt));
  }

  private scheduleMapReveal(room: MatchRoomRecord): void {
    if (this.shutdownRequested || this.backgroundTasksStopping) return;
    if (this.hasInterruptedMatchRecovery(room.id, room.gameServerAttempt)) return;
    if (room.phase !== "map_randomizing" && room.phase !== "server_prepare" && room.phase !== "connect") return;
    if (!room.mapSelection?.startedAt || !room.mapSelection.revealAt || !Number.isFinite(Date.parse(room.mapSelection.startedAt)) || !Number.isFinite(Date.parse(room.mapSelection.revealAt))) return;
    this.clearMapReveal(room.id);
    const revealAt = room.mapSelection.revealAt;
    const timeout = this.setTimeoutFn(() => {
      void this.trackCleanup(this.retryMapReveal(room.id, revealAt));
    }, Math.max(0, Date.parse(revealAt) - Date.parse(this.now())));
    if (this.unrefReadyTimeouts) timeout.unref?.();
    this.mapRevealTimers.set(room.id, timeout);
  }

  private scheduleMapRevealRetry(roomId: string, revealAt: string, attempt?: GameServerAttempt): void {
    if (this.backgroundTasksStopping || this.shutdownRequested) return;
    if (this.deferMapRevealDuringRecovery(roomId, attempt ?? this.matchTasks.get(roomId)?.attempt)) return;
    this.clearMapReveal(roomId);
    const timeout = this.setTimeoutFn(() => {
      void this.trackCleanup(this.retryMapReveal(roomId, revealAt));
    }, 1000);
    if (this.unrefReadyTimeouts) timeout.unref?.();
    this.mapRevealTimers.set(roomId, timeout);
  }

  private async retryMapReveal(roomId: string, revealAt: string): Promise<void> {
    try {
      await this.revealMap(roomId, revealAt);
      return;
    } catch (error) {
      process.stderr.write("Map reveal failed for " + roomId + ": " + String(error) + "\n");
    }
    if (this.shutdownRequested) return;

    let rooms: MatchRoomRecord[];
    try {
      rooms = await this.deps.store.listRooms();
    } catch (error) {
      process.stderr.write("Map reveal state read failed for " + roomId + ": " + String(error) + "\n");
      this.scheduleMapRevealRetry(roomId, revealAt);
      return;
    }
    const room = rooms.find((entry) => entry.id === roomId);
    if (room
      && ["map_randomizing", "server_prepare", "connect"].includes(room.phase)
      && room.mapSelection?.revealAt === revealAt) {
      this.scheduleMapRevealRetry(roomId, revealAt, room.gameServerAttempt);
    } else {
      this.clearMapReveal(roomId);
    }
  }

  private clearMapReveal(roomId: string): void {
    const timeout = this.mapRevealTimers.get(roomId);
    if (!timeout) return;
    this.clearTimeoutFn(timeout);
    this.mapRevealTimers.delete(roomId);
  }

  private async waitForServerPreparation(matchId: string): Promise<void> {
    await this.matchTasks.get(matchId)?.prepare?.catch(() => undefined);
  }

  private async prepareServerManagedRoomFailure(
    room: MatchRoomRecord,
    shouldContinue: () => boolean,
  ): Promise<boolean> {
    const revealAt = room.mapSelection?.revealAt;
    const attempt = room.gameServerAttempt;
    const shutdownAlreadyConfirmed = () => revealAt !== undefined && this.serverFailureCleanupReveals.get(room.id) === revealAt;
    const mayContinueCleanup = () => shutdownAlreadyConfirmed() || shouldContinue();
    if (!mayContinueCleanup()) return false;
    if (attempt) {
      const stillCurrent = await this.enqueueMutation(async () => {
        const current = (await this.deps.store.listRooms()).find(entry => entry.id === room.id);
        if (!current || !isServerManagedPhase(current.phase) || !sameGameServerAttempt(current.gameServerAttempt, attempt) ||
            !mayContinueCleanup()) return false;
        const task = this.matchTasks.get(room.id);
        if (task) task.cancelled = true;
        return true;
      });
      if (!stillCurrent) return false;
    }
    await this.stopMatchTask(room.id, { discardBackup: false });
    if (!mayContinueCleanup()) return false;

    if (!shutdownAlreadyConfirmed()) {
      const requestShutdown = this.deps.executor?.requestGameServerShutdown;
      if (!requestShutdown) {
        throw new Error(`Cannot safely fail server-managed match ${room.id}: game server shutdown is unavailable`);
      }
      // After shutdown succeeds, retries must finish the irreversible cleanup even after reconnect.
      const shutdown = await requestShutdown.call(this.deps.executor, room.id, attempt);
      if (shutdown === "exit_report_pending") {
        this.scheduleServerExitRecovery(room.id, undefined, attempt);
        return false;
      }
      if (shutdown !== "stopped" && shutdown !== "not_observed") {
        throw new Error(`Cannot safely fail server-managed match ${room.id}: shutdown result was ${shutdown}`);
      }
      this.serverFailureCleanupReveals.set(room.id, revealAt ?? "");
    }

    await this.deps.executor?.stopGameServerPresence?.(room.id, attempt);
    await this.prepareDemosOutsideMutation(room.id, attempt);
    return !room.gameServerRetryFrom || await this.hasObservedRetryAttempt(room);
  }

  private deferMapRevealDuringRecovery(roomId: string, attempt?: GameServerAttempt): boolean {
    if (!this.hasInterruptedMatchRecovery(roomId, attempt) &&
        !this.serverExitTasks.has(gameServerRecordKey(roomId, attempt))) return false;
    const task = this.matchTasks.get(roomId);
    if (task && this.canLaunchMatchTask(task)) task.resumeMapReveal = true;
    this.clearMapReveal(roomId);
    return true;
  }

  private revealMap(roomId: string, revealAt: string): Promise<void> {
    let waitForServerPreparation = false;
    return this.enqueueMutation(async () => {
      const rooms = await this.deps.store.listRooms();
      const room = rooms.find((candidate) => candidate.id === roomId);
      if (!room
        || (room.phase !== "map_randomizing" && room.phase !== "server_prepare" && room.phase !== "connect")
        || room.mapSelection?.revealAt !== revealAt) {
        this.clearMapReveal(roomId);
        this.serverFailureCleanupReveals.delete(roomId);
        return;
      }
      if (this.deferMapRevealDuringRecovery(room.id, room.gameServerAttempt)) return;
      if (Date.parse(this.now()) < Date.parse(revealAt)) { this.scheduleMapReveal(room); return; }
      const cleanupAlreadyStarted = this.serverFailureCleanupReveals.get(roomId) === revealAt;
      if (cleanupAlreadyStarted || this.roomAudience(room).every((id) => this.isConfirmedOffline(id))) {
        if (isServerManagedPhase(room.phase)) {
          waitForServerPreparation = true;
          return;
        }
        await this.failMatchRoom(rooms, room, "match_failed");
        return;
      }
      if (room.phase === "map_randomizing") {
        await this.saveRoomAfterMapSelected(rooms, room, room.mapSelection.finalMap);
      } else {
        this.clearMapReveal(roomId);
      }
    }).then(async () => {
      if (!waitForServerPreparation) return;

      // Let prepare finish outside mutationQueue; it uses the same queue to persist connect state.
      await this.waitForServerPreparation(roomId);

      const eligibleRoom = await this.enqueueMutation(async () => {
        const rooms = await this.deps.store.listRooms();
        const room = rooms.find((candidate) => candidate.id === roomId);
        if (!room
          || !isServerManagedPhase(room.phase)
          || room.mapSelection?.revealAt !== revealAt) {
          this.clearMapReveal(roomId);
          return undefined;
        }
        if (this.deferMapRevealDuringRecovery(room.id, room.gameServerAttempt)) return undefined;
        if (await this.reconcileCommittedMatchIfPresent(rooms, room)) {
          this.serverFailureCleanupReveals.delete(roomId);
          return undefined;
        }
        const cleanupAlreadyStarted = this.serverFailureCleanupReveals.get(roomId) === revealAt;
        if (!cleanupAlreadyStarted && !this.roomAudience(room).every((id) => this.isConfirmedOffline(id))) {
          this.clearMapReveal(roomId);
          return undefined;
        }
        return room;
      });
      if (!eligibleRoom) return;

      const preparedForFailure = await this.prepareServerManagedRoomFailure(
        eligibleRoom,
        () => this.serverFailureCleanupReveals.get(roomId) === revealAt
          || this.roomAudience(eligibleRoom).every((id) => this.isConfirmedOffline(id)),
      );
      if (!preparedForFailure) {
        this.clearMapReveal(roomId);
        return;
      }

      await this.enqueueMutation(async () => {
        const rooms = await this.deps.store.listRooms();
        const room = rooms.find((candidate) => candidate.id === roomId);
        if (this.hasInterruptedMatchRecovery(roomId, room?.gameServerAttempt)) return;
        if (!room
          || !sameGameServerAttempt(room.gameServerAttempt, eligibleRoom.gameServerAttempt)
          || !isServerManagedPhase(room.phase)
          || room.mapSelection?.revealAt !== revealAt) {
          this.clearMapReveal(roomId);
          this.serverFailureCleanupReveals.delete(roomId);
          return;
        }
        if (await this.reconcileCommittedMatchIfPresent(rooms, room)) {
          this.serverFailureCleanupReveals.delete(roomId);
          return;
        }

        const attempt = room.gameServerAttempt;
        const gameKey = gameServerRecordKey(room.id, attempt);
        const deferToServerExit = () => this.scheduleServerExitRecovery(room.id, undefined, attempt);
        const failure = this.serverExitFailures.get(gameKey);
        if (!failure && await this.hasServerExitToSettle(room.id, attempt)) return deferToServerExit();
        const failureCause = failure?.cause ?? await this.serverExitFailureCause(room.id, attempt);

        if (room.databaseWriteStarted !== false && !this.pendingTerminalRollbackCheckpoints.has(gameKey) &&
            !await this.databaseBackupExists(room.id)) {
          throw new Error(`Cannot safely fail server-managed match ${room.id}: required mysql backup is unavailable`);
        }

        let exitPending = false;
        const authorizeFailure = async () => {
          if (this.serverExitFailures.has(gameKey)) return this.acceptsServerExitResults();
          try {
            exitPending = await this.hasServerExitToSettle(room.id, attempt) ||
              this.pendingServerExitReports.has(gameKey) || this.serverExitTasks.has(gameKey);
          } catch (error) {
            process.stderr.write(`Failed to check server exit before database restore for ${room.id}: ${String(error)}\n`);
            // Keep the offline cleanup responsible for retrying the evidence read.
            return false;
          }
          if (exitPending || !this.acceptsServerExitResults()) return false;
          this.rememberServerExitFailure(gameKey, { report: undefined, cause: failureCause, terminal: true });
          return true;
        };
        let restored = await this.restoreTerminalMatchDatabase(rooms, room, { beforeImport: authorizeFailure });
        // A skipped import leaves the failure to be authorized here.
        if (restored && !this.serverExitFailures.has(gameKey) && !await authorizeFailure()) restored = undefined;
        if (exitPending) return deferToServerExit();
        if (!this.acceptsServerExitResults()) return;
        if (!restored) throw new Error(`Database rollback remains pending for ${room.id}`);

        const failed = await this.failMatchRoom(rooms, asRolledBackRoom(restored), "match_failed", undefined, undefined, failureCause);
        if (isTerminalMatchPhase(failed.phase)) this.clearServerExitRecovery(gameKey);
        this.serverFailureCleanupReveals.delete(roomId);
      });
    });
  }

  private retentionPaused(): boolean {
    return this.startupRecoveryPending || this.shutdownRequested || this.backgroundTasksStopping;
  }

  private async readRetentionSnapshot(
    retention: MatchRetentionPort, observe?: ObserveRetentionBlock,
  ): Promise<RetentionSnapshot> {
    const [rooms, parties, outbox, cleanup, demos] = await Promise.all([
      this.deps.store.listRooms(),
      this.deps.store.listParties(),
      this.deps.store.listPendingMatchFailedEvents(),
      this.deps.store.listPendingBackupCleanupMatchIds(),
      retention.pendingDemoKeys(),
    ]).catch(error => { throw new MatchRetentionSnapshotError("Unable to read match retention dependencies", { cause: error }); });
    const roomsById = new Map<string, MatchRoomRecord>();
    const duplicates = new Set<string>();
    for (const room of rooms) {
      if (roomsById.has(room.id)) duplicates.add(room.id);
      else roomsById.set(room.id, room);
    }
    if (duplicates.size) {
      for (const id of duplicates) observe?.(id, "room_identity_conflict");
      throw new MatchRetentionSnapshotError("Duplicate room ID in match retention snapshot");
    }
    return {
      rooms: roomsById,
      locked: new Set(parties.flatMap(party => party.lockedMatchId ? [party.lockedMatchId] : [])),
      outbox: new Set(outbox.map(event => event.matchId)),
      cleanup: new Set(cleanup),
      demos: new Set(demos),
    };
  }

  private async retentionAttemptKeys(id: string, snapshot: RetentionSnapshot): Promise<Set<string>> {
    const room = snapshot.rooms.get(id);
    const task = this.matchTasks.get(id);
    const keys = new Set([id]);
    for (const attempt of [room?.gameServerAttempt, room?.gameServerRetryFrom, task?.attempt, task?.nextAttempt]) {
      if (attempt) keys.add(gameServerRecordKey(id, attempt));
    }
    if (snapshot.demos.size && ![...keys].some(key => snapshot.demos.has(key))) {
      for (const key of await this.deps.records?.listGameServerAttemptIds?.(id) ?? []) keys.add(key);
    }
    return keys;
  }

  private hasRetentionWork(id: string, keys: ReadonlySet<string>, room?: MatchRoomRecord): boolean {
    if (this.matchTasks.has(id) || this.failedMatchCleanups.has(id) || this.serverFailureCleanupReveals.has(id)
      || this.committedMatchRecoveries.has(id) || [...this.preparationCancellationFailureEvents.values()].includes(id)
      || [...this.serverExitTasks.values()].some(task => task.matchId === id)
      || this.staleCompensationAttempts.has("committed-match:" + id)
      || [...this.staleCompensationAttempts.keys()].some(key => key.startsWith("failed-room:" + id + ":")
        || key.startsWith("ready-accept:" + id + ":"))) return true;
    if ([...this.pendingServerExitReports.values(), ...this.pendingShutdownEvidence.values()]
      .some(checkpoint => checkpoint.matchId === id)) return true;
    const executor = this.deps.executor;
    if (executor?.hasPendingServerExitObservation?.(id, room?.gameServerAttempt)
      || (room?.gameServerRetryFrom && executor?.hasPendingServerExitObservation?.(id, room.gameServerRetryFrom))) return true;
    return [...keys].some(key => this.pendingTerminalRollbackCheckpoints.has(key)
      || this.staleCompensationAttempts.has("server-reservation:" + key)
      || this.staleCompensationAttempts.has("interrupted-recovery:" + key)
      || this.staleCompensationAttempts.has("server-exit:" + key)
      || this.staleCompensationAttempts.has("server-exit-report:" + key));
  }

  private async retentionDependency(
    id: string, snapshot: RetentionSnapshot, keys: ReadonlySet<string>,
  ): Promise<string | undefined> {
    const room = snapshot.rooms.get(id);
    const demoPending = [...keys].some(key => snapshot.demos.has(key));
    const workPending = this.hasRetentionWork(id, keys, room);
    if (snapshot.cleanup.has(id) && !demoPending && !workPending) {
      if (room?.phase === "completed") this.scheduleCommittedMatchRecoveryRetry(id);
      else this.scheduleInterruptedMatchRecovery(id, room?.gameServerAttempt, "Retention cleanup index recovery");
    }
    if (snapshot.locked.has(id)) return "party_lock";
    if (snapshot.outbox.has(id)) return "failed_event_outbox";
    if (demoPending) return "demo_job";
    if (workPending) return "match_work";
    const backup = this.deps.databaseBackup;
    if (backup && (!backup.exists || await backup.exists(id))) return "database_backup";
    if (snapshot.cleanup.has(id)) return room ? "cleanup_index" : "orphaned_cleanup_index";
    return undefined;
  }

  private async oldestRetentionBackupTime(snapshot: RetentionSnapshot): Promise<number | undefined> {
    const backup = this.deps.databaseBackup;
    if (!backup) return undefined;

    let oldest: number | undefined;
    for (const room of snapshot.rooms.values()) {
      if (room.databaseWriteStarted === false) continue;
      if (room.phase === "completed" && !this.interruptedMatchIds.has(room.id)) {
        try {
          const committed = await this.deps.records?.readCompletedMatch(room.id);
          if (committed?.plan.id === room.id && (committed.plan.dev === true) === (room.dev === true)
            && !committedMatchNeedsRollback(committed)) continue;
        } catch (error) {
          if (isRetentionSqliteError(error)) throw error;
        }
      }
      if (await backup.exists?.(room.id) === false) {
        if (this.matchTasks.has(room.id)) return NaN;
        continue;
      }
      const time = Date.parse(await backup.createdAt?.(room.id) ?? "");
      if (!Number.isFinite(time)) return NaN;
      oldest = Math.min(oldest ?? time, time);
    }
    return oldest;
  }

  private async roomSettlementBlock(
    room: MatchRoomRecord, oldestBackupTime: () => Promise<number | undefined>,
  ): Promise<string | undefined> {
    const committed = await this.deps.records?.readCompletedMatch(room.id);
    if (committed && (committed.plan.id !== room.id || (committed.plan.dev === true) !== (room.dev === true))) {
      return "completed_identity_conflict";
    }
    if (room.phase === "failed" && committed) {
      this.scheduleCommittedMatchRecoveryRetry(room.id);
      return "completed_recovery";
    }
    if (room.phase === "completed" && !committed?.completionEventPublished) {
      if (committed) this.scheduleCommittedMatchRecoveryRetry(room.id);
      return committed ? "completion_event_pending" : "completed_authority_missing";
    }

    const policies = this.deps.playerPolicies;
    const outcome = committed ? this.completedPolicyOutcome(room.id, committed) : this.failedPolicyOutcome(room);
    const hasReceipt = policies.hasReceipt(room.id);
    if (hasReceipt && !policies.hasMatchingReceipt(outcome)) return "policy_receipt_conflict";
    if (!hasReceipt && requiresPolicyReceipt(outcome.outcome, outcome.dev, !!outcome.context, outcome.failureCause)) {
      if (committed) this.scheduleCommittedMatchRecoveryRetry(room.id);
      else this.scheduleInterruptedMatchRecovery(room.id, room.gameServerAttempt, "Missing player policy receipt");
      return "policy_receipt_pending";
    }
    if (committed) {
      let backupTime: number | undefined;
      try { backupTime = await oldestBackupTime(); }
      catch (error) {
        if (isRetentionSqliteError(error)) throw error;
        return "dependency_read_failed";
      }
      if (backupTime !== undefined && !matchCompletedBeforeBackup(committed.result.completedAt, backupTime)) {
        return Number.isNaN(backupTime) ? "invalid_restore_backup_time" : "database_restore_protection";
      }
    }
    return undefined;
  }

  private async saveRetentionRooms(rooms: MatchRoomRecord[], beforeReplace?: () => void): Promise<void> {
    this.retentionRoomsNeedSync = true;
    await this.deps.store.saveRooms(rooms, { durable: true, beforeReplace: () => {
      if (this.retentionPaused()) throw new Error("Match retention paused");
      beforeReplace?.();
    } }).catch(error => {
      const reason = error instanceof Error ? error.message : String(error);
      throw new MatchRetentionSnapshotError("Unable to sync match retention rooms: " + reason, { cause: error });
    });
    this.retentionRoomsNeedSync = false;
  }

  private pruneSettledRooms(matchId?: string, observe?: ObserveRetentionBlock): Promise<void> {
    return this.enqueueMutation(async () => {
      const retention = this.deps.retention;
      if (!retention || this.retentionPaused()) return;
      const snapshot = await this.readRetentionSnapshot(retention, observe);
      const cutoff = Date.parse(this.now()) - TERMINAL_ROOM_MEMORY_TTL_MS;
      const candidates = new Map<string, ReadonlySet<string>>();
      let backupTime: Promise<number | undefined> | undefined;
      const oldestBackupTime = () => backupTime ??= this.oldestRetentionBackupTime(snapshot);
      for (const room of snapshot.rooms.values()) {
        if ((matchId !== undefined && room.id !== matchId) || !isTerminalMatchPhase(room.phase)) continue;
        const terminalTime = room.terminalStateAt ?? room.createdAt;
        const time = Date.parse(terminalTime);
        if (!Number.isFinite(time)) { observe?.(room.id, "invalid_terminal_time", terminalTime); continue; }
        if (time >= cutoff) continue;
        const keys = await this.checkRetentionDependencies(room.id, snapshot, observe);
        if (!keys) continue;
        let reason: string | undefined;
        try { reason = await this.roomSettlementBlock(room, oldestBackupTime); }
        catch (error) {
          if (isRetentionSqliteError(error)) throw error;
          reason = "settlement_read_failed";
        }
        if (reason) observe?.(room.id, reason, terminalTime);
        else candidates.set(room.id, keys);
      }
      if (this.retentionPaused()) return;
      for (const [id, keys] of candidates) {
        if (this.hasRetentionWork(id, keys, snapshot.rooms.get(id))) {
          observe?.(id, "match_work", snapshot.rooms.get(id)?.terminalStateAt);
          candidates.delete(id);
        }
      }
      if (candidates.size || this.retentionRoomsNeedSync) {
        await this.saveRetentionRooms([...snapshot.rooms.values()].filter(room => !candidates.has(room.id)), () => {
          for (const [id, keys] of candidates) {
            if (this.hasRetentionWork(id, keys, snapshot.rooms.get(id))) {
              throw new Error("Match work started before retention room replacement");
            }
          }
        });
      }
    });
  }

  private async checkRetentionDependencies(
    id: string, snapshot: RetentionSnapshot, observe?: ObserveRetentionBlock,
  ): Promise<ReadonlySet<string> | undefined> {
    let reason: string | undefined;
    try {
      const keys = await this.retentionAttemptKeys(id, snapshot);
      reason = await this.retentionDependency(id, snapshot, keys);
      if (!reason) return keys;
    } catch { reason = "dependency_read_failed"; }
    observe?.(id, reason, snapshot.rooms.get(id)?.terminalStateAt);
    return undefined;
  }

  private sweepRetentionBatch(keys: readonly RetentionKey[], observe?: ObserveRetentionBlock): Promise<RetentionCounts> {
    return this.enqueueMutation(async () => {
      const retention = this.deps.retention;
      if (!retention || this.retentionPaused()) return { receipts: 0, dev: 0 };
      const snapshot = await this.readRetentionSnapshot(retention, observe);
      const protectedIds = new Set<string>();
      const checked = new Map<string, ReadonlySet<string>>();
      for (const id of new Set(keys.map(key => key.id))) {
        const room = snapshot.rooms.get(id);
        if (room) {
          protectedIds.add(id);
          observe?.(id, "retained_room", room.terminalStateAt);
          continue;
        }
        const gameKeys = await this.checkRetentionDependencies(id, snapshot, observe);
        if (gameKeys) checked.set(id, gameKeys);
        else protectedIds.add(id);
      }
      if (this.retentionPaused()) return { receipts: 0, dev: 0 };
      if (checked.size && this.retentionRoomsNeedSync) await this.saveRetentionRooms([...snapshot.rooms.values()]);
      if (this.retentionPaused()) return { receipts: 0, dev: 0 };
      for (const [id, gameKeys] of checked) {
        if (this.hasRetentionWork(id, gameKeys)) {
          protectedIds.add(id);
          observe?.(id, "match_work");
        }
      }
      if (!keys.some(key => !protectedIds.has(key.id))) return { receipts: 0, dev: 0 };
      return retention.deleteBatch(keys, protectedIds, (key, reason) => observe?.(key.id, reason));
    });
  }

  private pruneTerminalRooms(
    rooms: MatchRoomRecord[],
    parties: PartyRecord[] = [],
    pendingCleanupMatchIds: ReadonlySet<string> = new Set(),
  ): MatchRoomRecord[] {
    const cutoff = Date.parse(this.now()) - TERMINAL_ROOM_MEMORY_TTL_MS;
    const lockedMatchIds = new Set(
      parties
        .map((party) => party.lockedMatchId)
        .filter((matchId): matchId is string => Boolean(matchId)),
    );
    return rooms.filter((room) => {
      if (!isTerminalMatchPhase(room.phase)) return true;
      if (this.requiresRoomPolicyReceipt(room) && !this.deps.playerPolicies.hasReceipt(room.id)) return true;
      if (lockedMatchIds.has(room.id) || pendingCleanupMatchIds.has(room.id)) return true;
      const roomTime = Date.parse(room.terminalStateAt ?? room.createdAt);
      return !Number.isFinite(roomTime) || roomTime >= cutoff;
    });
  }

  private toPublicRoom(room: MatchRoomRecord): PublicMatchRoomRecord {
    return {
      id: room.id,
      phase: room.phase,
      teamA: {
        ...room.teamA,
        participants: room.teamA.participants.slice(),
      },
      teamB: {
        ...room.teamB,
        participants: room.teamB.participants.slice(),
      },
      humanAccountIds: room.humanAccountIds?.slice(),
      botParticipantIds: room.botParticipantIds?.slice(),
      ready: room.ready?.map((entry) => ({ ...entry })),
      readyStartsAt: room.readyStartsAt,
      readyDeadlineAt: room.readyDeadlineAt,
      partyId: room.partyId,
      mapSelection: room.mapSelection
        ? {
            ...room.mapSelection,
            mapPool: room.mapSelection.mapPool.slice(),
            reel: room.mapSelection.reel.slice(),
            finalMap: room.mapSelection.finalMap,
          }
        : undefined,
      connect: room.connect ? { ...room.connect } : undefined,
      createdAt: room.createdAt,
    };
  }

  private async withRankmeStandings(team: MatchTeam): Promise<MatchTeam> {
    const participants = await Promise.all(team.participants.map((participant) => this.withRankmeStanding(participant)));
    return { ...team, participants };
  }

  private async withRankmeStanding(participant: MatchParticipant): Promise<MatchParticipant> {
    const standing = await this.rankmeStandingForParticipant(participant);
    return standing ? { ...participant, rankmeStanding: standing } : participant;
  }

  private async rankmeStandingForParticipant(participant: MatchParticipant): Promise<RankmeDisplay | undefined> {
    if (participant.kind === "human" && participant.steam64) {
      return this.rankmeStandingForSteam64(participant.steam64);
    }
    const rankme = this.deps.rankme;
    if (!rankme) return undefined;
    if (participant.kind === "bot" && participant.botProfileName) {
      const fallbackLevel = participant.botCategory === "pro" ? 8 : 4;
      return rankmeDisplayFromLookup(
        await rankme.lookupStandingByBotName(participant.botProfileName),
        fallbackLevel,
        null,
      ) ?? undefined;
    }
    return undefined;
  }

  private async rankmeStandingForSteam64(steam64: string, cachedOnly = false): Promise<RankmeDisplay | undefined> {
    const rankme = this.deps.rankme;
    const normalizedSteam64 = steam64.trim();
    if (!rankme || !normalizedSteam64) return undefined;
    if (cachedOnly) return rankme.getCachedStandingBySteam64?.(normalizedSteam64) ?? undefined;
    return (
      rankmeDisplayFromLookup(await rankme.lookupStandingBySteam64(normalizedSteam64), 6, null) ?? undefined
    );
  }

  private maskReadyParticipant(participant: MatchParticipant): MatchParticipant {
    return {
      id: participant.id,
      kind: participant.kind,
      displayName: "",
      steam64: undefined,
      steamPersonaName: undefined,
      steamAvatarUrl: undefined,
      isCaptain: false,
      botCategory: undefined,
      botProfileName: undefined,
      rankmeStanding: undefined,
      accountId: participant.accountId,
      identityMasked: true,
    };
  }

  private toPlayerPublicRoom(room: MatchRoomRecord, viewerAccountId: string): PublicMatchRoomRecord {
    if (room.phase !== "ready") return this.toPublicRoom(room);
    return {
      ...this.toPublicRoom(room),
      teamA: {
        ...room.teamA,
        participants: room.teamA.participants.map((p) =>
          p.accountId === viewerAccountId ? p : this.maskReadyParticipant(p),
        ),
      },
      teamB: {
        ...room.teamB,
        participants: room.teamB.participants.map((p) =>
          p.accountId === viewerAccountId ? p : this.maskReadyParticipant(p),
        ),
      },
    };
  }

  private toReadyEvent(type: "ready_check_started" | "ready_check_updated", room: MatchRoomRecord): RealtimeEvent {
    return {
      type,
      matchId: room.id,
      roomId: room.id,
      accountIds: this.roomAudience(room),
      deadlineAt: room.readyDeadlineAt ?? room.createdAt,
      startsAt: room.readyStartsAt,
      ready: room.ready ?? this.buildReadyStates(this.humanParticipantsForRoom(room)),
      humanParticipants: this.humanParticipantsForRoom(room).map((p) => ({
        id: p.id,
        kind: p.kind,
        displayName: "",
        accountId: p.accountId,
      })),
    };
  }

  private findCurrentRoom<T extends { phase: string }>(rooms: T[]): T | null {
    return [...rooms].reverse().find((room) => !isTerminalMatchPhase(room.phase)) ?? rooms.at(-1) ?? null;
  }

  private clearFailedMatchCleanupTimer(roomId: string): void {
    const timer = this.failedMatchCleanupTimers.get(roomId);
    if (!timer) return;
    this.clearTimeoutFn(timer);
    this.failedMatchCleanupTimers.delete(roomId);
  }

  private scheduleFailedMatchCleanupRetry(roomId: string): void {
    if (this.shutdownRequested || this.backgroundTasksStopping) return;
    const progress = this.failedMatchCleanups.get(roomId);
    if (!progress || progress.running) return;
    this.clearFailedMatchCleanupTimer(roomId);
    const timeout = this.setTimeoutFn(() => {
      if (this.failedMatchCleanupTimers.get(roomId) !== timeout) return;
      this.failedMatchCleanupTimers.delete(roomId);
      this.runFailedMatchCleanup(roomId);
    }, 1000);
    if (this.unrefReadyTimeouts) timeout.unref?.();
    this.failedMatchCleanupTimers.set(roomId, timeout);
  }

  private failedMatchEventOutboxEntry(
    room: MatchRoomRecord,
    error: unknown,
    readyDeclinedByDisplayName?: string,
  ): MatchFailedEventOutboxEntry {
    return {
      eventId: "match_failed:" + room.id,
      matchId: room.id,
      accountIds: this.roomAudience(room),
      error,
      ...(readyDeclinedByDisplayName ? { readyDeclinedByDisplayName } : {}),
    };
  }

  private async reconcileCommittedMatchIfPresent(
    rooms: MatchRoomRecord[],
    room: MatchRoomRecord,
  ): Promise<CommittedMatchReconciliation | undefined> {
    const committed = await this.deps.records?.readCompletedMatch?.(room.id);
    if (!committed) return undefined;

    const reconciliation = await this.reconcileCommittedMatch(rooms, room, committed);
    this.clearReadyTimeout(room.id);
    this.clearMapReveal(room.id);
    if (!reconciliation || reconciliation.retryRequired) this.scheduleCommittedMatchRecovery(room.id);
    return reconciliation ?? { room, retryRequired: true };
  }

  private async acknowledgePendingFailedMatchEvent(eventId: string, matchId: string): Promise<void> {
    try {
      await this.deps.store.acknowledgeMatchFailedEvent(eventId);
      this.failedMatchCleanups.get(matchId)?.completed.add("event");
      this.retentionScheduler?.request(matchId);
    } catch (error) {
      this.schedulePendingFailedEventRetry();
      throw error;
    }
  }

  private async deliverFailedMatchEvent(entry: MatchFailedEventOutboxEntry): Promise<void> {
    const room = (await this.deps.store.listRooms()).find(candidate => candidate.id === entry.matchId);
    const completedResult = room?.gameServerAttempt && !this.interruptedMatchIds.has(entry.matchId) &&
      await this.deps.records?.readCompletedMatch?.(entry.matchId);
    await this.settleDemosOutsideMutation(entry.matchId, room?.gameServerAttempt, completedResult ? "normal" : "abnormal");
    await this.enqueueMutation(async () => {
      const pendingEvents = await this.deps.store.listPendingMatchFailedEvents();
      const currentEntry = pendingEvents.find((pending) => pending.eventId === entry.eventId);
      if (!currentEntry) return;

      const committed = this.interruptedMatchIds.has(currentEntry.matchId) ? undefined
        : await this.deps.records?.readCompletedMatch?.(currentEntry.matchId);
      if (committed) {
        const rooms = await this.deps.store.listRooms();
        const room = rooms.find((candidate) => candidate.id === currentEntry.matchId);
        if (room) {
          const reconciliation = await this.reconcileCommittedMatch(rooms, room, committed);
          if (!reconciliation || reconciliation.retryRequired) this.scheduleCommittedMatchRecovery(currentEntry.matchId);
        }
        await this.acknowledgePendingFailedMatchEvent(currentEntry.eventId, currentEntry.matchId);
        return;
      }

      await this.emit({ type: "match_failed", ...currentEntry, error: currentEntry.error });
      await this.acknowledgePendingFailedMatchEvent(currentEntry.eventId, currentEntry.matchId);
    });
  }

  private schedulePendingFailedEventRetry(): void {
    if (this.shutdownRequested || this.backgroundTasksStopping || this.pendingFailedEventRetryTimer) return;
    const timeout = this.setTimeoutFn(() => {
      this.pendingFailedEventRetryTimer = undefined;
      void this.trackCleanup(this.deliverPendingFailedMatchEvents());
    }, 1000);
    if (this.unrefReadyTimeouts) timeout.unref?.();
    this.pendingFailedEventRetryTimer = timeout;
  }

  private async deliverPendingFailedMatchEvents(): Promise<void> {
    if (this.shutdownRequested || this.backgroundTasksStopping) return;
    let pending: MatchFailedEventOutboxEntry[];
    try {
      pending = await this.deps.store.listPendingMatchFailedEvents();
    } catch (error) {
      process.stderr.write("Failed to read pending match_failed outbox: " + String(error) + "\\n");
      this.schedulePendingFailedEventRetry();
      return;
    }

    let retryRequired = false;
    for (const entry of pending) {
      try {
        // Delivery performs the authoritative completion check and all reconciliation/ack writes
        // inside the mutation queue; this scan never acknowledges or rewrites state itself.
        await this.deliverFailedMatchEvent(entry);
      } catch (error) {
        retryRequired = true;
        process.stderr.write("Failed to deliver pending match_failed event " + entry.eventId + ": " + String(error) + "\\n");
      }
    }
    if (retryRequired) this.schedulePendingFailedEventRetry();
  }

  private runFailedMatchCleanup(roomId: string): void {
    const progress = this.failedMatchCleanups.get(roomId);
    if (!progress || progress.running) return;
    progress.running = true;

    let pending!: Promise<void>;
    pending = (async () => {
      try {
        const attempt = progress.room.gameServerAttempt;
        const room = (await this.deps.store.listRooms()).find(entry => entry.id === roomId);
        const task = this.matchTasks.get(roomId);
        if ((room && !sameGameServerAttempt(room.gameServerAttempt, attempt)) ||
            (task?.attempt && !sameGameServerAttempt(task.attempt, attempt))) {
          this.clearFailedMatchCleanupTimer(roomId);
          this.failedMatchCleanups.delete(roomId);
          return;
        }
        if (!progress.completed.has("match_task")) {
          await this.stopMatchTask(progress.room.id, { discardBackup: false });
          progress.completed.add("match_task");
        }
        const completedResult = attempt && await this.deps.records?.readCompletedMatch?.(roomId);
        await this.settleDemosOutsideMutation(roomId, attempt, completedResult ? "normal" : "abnormal");
        let failedEventToDeliver: MatchFailedEventOutboxEntry | undefined;
        await this.enqueueMutation(async () => {
          const rooms = await this.deps.store.listRooms();
          let current = rooms.find((entry) => entry.id === roomId);
          if (!current || current.phase === "completed" || !sameGameServerAttempt(current.gameServerAttempt, attempt)) return;

          const completed = await this.reconcileCommittedMatchIfPresent(rooms, current);
          if (completed) {
            const pendingEvents = await this.deps.store.listPendingMatchFailedEvents();
            for (const entry of pendingEvents) {
              if (entry.matchId === roomId) await this.acknowledgePendingFailedMatchEvent(entry.eventId, entry.matchId);
            }
            return;
          }

          const indexed = await this.deps.store.listPendingBackupCleanupMatchIds();
          await this.deps.store.savePendingBackupCleanupMatchIds([...new Set([...indexed, roomId])]);
          if (current.phase !== "failed") {
            current = asFailedRoom(current, progress.failedAt, progress.failureCause);
            rooms.splice(rooms.findIndex(room => room.id === roomId), 1, current);
            await this.deps.store.saveRoomsAndPendingMatchFailedEvents(rooms, [
              this.failedMatchEventOutboxEntry(current, progress.reason, progress.readyDeclinedByDisplayName),
            ]);
          }
          this.applyFailedPlayerPolicy(current);

          if (!progress.completed.has("event")) {
            const pendingEvents = await this.deps.store.listPendingMatchFailedEvents();
            let failedEvent = pendingEvents.find((entry) => entry.matchId === roomId);
            if (!failedEvent) {
              failedEvent = this.failedMatchEventOutboxEntry(current, progress.reason, progress.readyDeclinedByDisplayName);
              await this.deps.store.saveRoomsAndPendingMatchFailedEvents(rooms, [failedEvent]);
            }
            failedEventToDeliver = failedEvent;
          }

          if (!progress.completed.has("server_presence")) {
            await this.clearGameServerPresenceForRoom(progress.room, progress);
            progress.completed.add("server_presence");
          }
          if (!progress.completed.has("backup")) {
            if (!await this.discardMatchDatabaseBackup(roomId)) throw new Error("Failed match backup cleanup remains pending");
            progress.completed.add("backup");
          }
          if (!progress.completed.has("artifacts")) {
            await this.deleteFailedMatchArtifacts(roomId);
            progress.completed.add("artifacts");
          }
          if (!progress.completed.has("party_unlock")) {
            await this.unlockPartyForRoom(current, progress.failedAt);
            progress.completed.add("party_unlock");
          }
          const remaining = await this.deps.store.listPendingBackupCleanupMatchIds();
          await this.deps.store.savePendingBackupCleanupMatchIds(remaining.filter((id) => id !== roomId));
          await this.emitOccupancyUpdated();
        });

        if (failedEventToDeliver && !progress.completed.has("event")) {
          await this.deliverFailedMatchEvent(failedEventToDeliver);
          progress.completed.add("event");
        }

        if (this.failedMatchCleanups.get(roomId) === progress) {
          this.clearFailedMatchCleanupTimer(roomId);
          this.failedMatchCleanups.delete(roomId);
          this.retentionScheduler?.request(roomId);
        }
      } catch (error) {
        process.stderr.write(`Match cleanup failed for ${roomId}: ${String(error)}\\n`);
        progress.running = false;
        this.scheduleFailedMatchCleanupRetry(roomId);
      } finally {
        progress.running = false;
        this.cleanupTasks.delete(pending);
      }
    })();
    this.cleanupTasks.add(pending);
  }

  private async failMatchRoom(
    rooms: MatchRoomRecord[],
    room: MatchRoomRecord,
    reason: "match_failed",
    readyDeclinedByDisplayName?: string,
    shouldContinue: () => boolean = () => true,
    failureCause: MatchFailureCause = "other",
  ): Promise<MatchRoomRecord> {
    if (this.shutdownRequested || !shouldContinue()) return room;

    const committed = await this.reconcileCommittedMatchIfPresent(rooms, room);
    if (committed) return committed.room;
    if (this.shutdownRequested || !shouldContinue()) return room;

    const gameKey = gameServerRecordKey(room.id, room.gameServerAttempt);
    if (isServerManagedPhase(room.phase) && this.deps.executor?.settleMatchDemos &&
        !this.settledDemoMatchIds.has(gameKey) && !this.preparedDemoMatchIds.has(gameKey)) {
      const pending = await this.deps.store.listPendingBackupCleanupMatchIds();
      await this.deps.store.savePendingBackupCleanupMatchIds([...new Set([...pending, room.id])]);
      this.clearReadyTimeout(room.id); this.clearMapReveal(room.id);
      if (!this.failedMatchCleanups.has(room.id)) this.failedMatchCleanups.set(room.id, {
        room, failedAt: this.now(), failureCause, reason, ...(readyDeclinedByDisplayName ? { readyDeclinedByDisplayName } : {}),
        completed: new Set(), publishedServerPresenceAccountIds: new Set(), running: false,
      });
      this.runFailedMatchCleanup(room.id);
      return room;
    }

    const failedAt = room.phase === "failed" && room.terminalStateAt ? room.terminalStateAt : this.now();
    const failedRoom = asFailedRoom(room, failedAt, failureCause);
    const updatedRooms = rooms.map((candidate) => (candidate.id === room.id ? failedRoom : candidate));
    if (this.shutdownRequested || !shouldContinue()) return room;
    const failedEvent = this.failedMatchEventOutboxEntry(failedRoom, reason, readyDeclinedByDisplayName);
    await this.deps.store.saveRoomsAndPendingMatchFailedEvents(updatedRooms, [failedEvent]);

    if (this.shutdownRequested || !shouldContinue()) {
      const restoreFailedRoom = async (): Promise<void> => {
        if (this.shutdownRequested || this.backgroundTasksStopping) return;
        const persistedRooms = await this.deps.store.listRooms();
        const persistedRoom = persistedRooms.find((candidate) => candidate.id === room.id);
        if (persistedRoom && JSON.stringify(persistedRoom) === JSON.stringify(failedRoom)) {
          await this.deps.store.saveRoomsAndAcknowledgeMatchFailedEvent(
            persistedRooms.map((candidate) => (candidate.id === room.id ? room : candidate)),
            failedEvent.eventId,
          );
        }
      };
      try {
        await restoreFailedRoom();
      } catch (error) {
        process.stderr.write("Stale failed-room compensation failed for " + room.id + ": " + String(error) + "\n");
        this.scheduleStaleCompensationRetry(
          "failed-room:" + room.id + ":" + failedAt,
          "Failed-room compensation",
          async () => { await this.enqueueMutation(restoreFailedRoom); },
        );
      }
      return room;
    }

    if (room.partyId) this.clearPartyMatchmakingTimeout(room.partyId);
    this.clearReadyTimeout(room.id);
    this.clearMapReveal(room.id);
    this.serverFailureCleanupReveals.delete(room.id);
    if (!this.failedMatchCleanups.has(room.id)) {
      this.failedMatchCleanups.set(room.id, {
        room,
        failedAt,
        failureCause: failedRoom.failureCause ?? "other",
        reason,
        ...(readyDeclinedByDisplayName ? { readyDeclinedByDisplayName } : {}),
        completed: new Set(),
        publishedServerPresenceAccountIds: new Set(),
        running: false,
      });
    }
    this.runFailedMatchCleanup(room.id);
    return failedRoom;
  }

  private async clearGameServerPresenceForRoom(
    room: MatchRoomRecord,
    progress: FailedMatchCleanupProgress,
  ): Promise<void> {
    if (!isServerManagedPhase(room.phase)) return;
    if (!progress.serverPresenceChanges) {
      const presence = this.deps.presence;
      progress.serverPresenceChanges = presence ? [...presence.replaceInGameAccounts([])] : [];
    }
    for (const change of progress.serverPresenceChanges) {
      if (progress.publishedServerPresenceAccountIds.has(change.accountId)) continue;
      await this.publishGamePresenceChanges([change]);
      progress.publishedServerPresenceAccountIds.add(change.accountId);
    }
    await this.deps.executor?.stopGameServerPresence?.(room.id, room.gameServerAttempt);
  }

  private async publishGamePresenceChanges(changes: readonly GamePresenceChange[]): Promise<void> {
    for (const change of changes) {
      const friendList = await this.deps.friends?.listFriends(change.accountId);
      const accountIds = [...new Set(friendList?.friends.map((friend) => friend.accountId) ?? [])];
      await this.emit({
        type: "game_presence_updated",
        accountId: change.accountId,
        accountIds,
        inGame: change.inGame,
      });
    }
  }

  private async unlockPartyForRoom(room: MatchRoomRecord, updatedAt: string, options: { playerPolicyApplied?: true } = {}): Promise<boolean> {
    if (!options.playerPolicyApplied) await this.applyTerminalPlayerPolicyForRoom(room);
    if (!room.partyId) return false;
    const parties = await this.deps.store.listParties();
    const party = parties.find((candidate) => candidate.id === room.partyId);
    if (!party) return false;
    if (party.lockedMatchId && party.lockedMatchId !== room.id) return false;
    if ((party.status ?? "open") === "open" && !party.lockedMatchId) return false;

    const updatedParty: PartyRecord = {
      ...party, status: "open", lockedMatchId: undefined, updatedAt,
      matchmakingPendingAt: undefined, matchmakingDev: undefined, matchmakingForcedBalance: undefined, pendingPreparation: undefined, preload: undefined, draft: undefined,
    };
    await this.deps.store.saveParties(parties.map((candidate) => (candidate.id === party.id ? updatedParty : candidate)));
    try {
      const publicParty = await this.toPlayerPublicParty(updatedParty);
      await this.emitPartyUpdated(publicParty);
    } catch (error) {
      process.stderr.write(`Failed to publish unlocked party ${party.id}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    try {
      await this.emitOccupancyUpdated();
    } catch (error) {
      process.stderr.write(`Failed to publish matchmaking occupancy after unlocking party ${party.id}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    return true;
  }

  private async unlockOrphanedPendingParties(updatedAt: string, pendingBackupMatchIds = new Set<string>()): Promise<string[]> {
    const [rooms, parties] = await Promise.all([
      this.deps.store.listRooms(),
      this.deps.store.listParties(),
    ]);
    const roomsById = new Map(rooms.map((room) => [room.id, room]));
    const orphanedParties = parties.filter((party) => {
      const hasPendingMatchState = party.status === "matchmaking"
        || party.lockedMatchId !== undefined
        || party.matchmakingPendingAt !== undefined
        || party.matchmakingDev !== undefined
        || getPendingPreparation(party) !== undefined
        || party.draft !== undefined;
      if (!hasPendingMatchState) return false;
      if (party.lockedMatchId && pendingBackupMatchIds.has(party.lockedMatchId)) return false;
      const room = party.lockedMatchId ? roomsById.get(party.lockedMatchId) : undefined;
      return !room || room.partyId !== party.id || isTerminalMatchPhase(room.phase);
    });
    if (orphanedParties.length === 0) return [];

    const orphanedPartyIds = new Set(orphanedParties.map((party) => party.id));
    const updatedParties = parties.map((party) => orphanedPartyIds.has(party.id)
      ? {
          ...party,
          status: "open" as const,
          lockedMatchId: undefined,
          matchmakingPendingAt: undefined,
          matchmakingDev: undefined, matchmakingForcedBalance: undefined,
          pendingPreparation: undefined, preload: undefined,
          draft: undefined,
          updatedAt,
        }
      : party);
    await this.deps.store.saveParties(updatedParties);
    for (const party of updatedParties.filter((entry) => orphanedPartyIds.has(entry.id))) {
      try {
        await this.emitPartyUpdated(await this.toPlayerPublicParty(party));
      } catch (error) {
        process.stderr.write(`Failed to publish orphaned party unlock ${party.id}: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    return [...orphanedPartyIds];
  }

  private pendingPartyMatchIdsWithoutRoom(parties: PartyRecord[], roomIds: Set<string>): string[] {
    return [...new Set(parties
      .map((party) => party.lockedMatchId)
      .filter((matchId): matchId is string => matchId !== undefined && !roomIds.has(matchId)))];
  }

  private async cleanupOrphanedPendingBackups(
    matchIds: string[],
    roomIds: Set<string>,
  ): Promise<{ pendingMatchIds: string[]; protectedMatchIds: Set<string> }> {
    const candidates = new Set(matchIds.filter((matchId) => !roomIds.has(matchId)));
    if (!this.deps.databaseBackup) {
      try {
        const indexed = await this.deps.store.listPendingBackupCleanupMatchIds();
        return { pendingMatchIds: indexed, protectedMatchIds: new Set(indexed) };
      } catch (error) {
        process.stderr.write(`Failed to read pending mysql backup cleanup index: ${error instanceof Error ? error.message : String(error)}\n`);
        return { pendingMatchIds: [...candidates], protectedMatchIds: candidates };
      }
    }

    let indexedMatchIds: string[];
    try {
      indexedMatchIds = await this.deps.store.listPendingBackupCleanupMatchIds();
    } catch (error) {
      process.stderr.write(`Failed to read pending mysql backup cleanup index: ${error instanceof Error ? error.message : String(error)}\n`);
      const backups = new Set<string>();
      for (const matchId of candidates) if (await this.databaseBackupExists(matchId)) backups.add(matchId);
      return { pendingMatchIds: [...backups], protectedMatchIds: backups };
    }

    const backups = new Set<string>();
    const absentBackups = new Set<string>();
    for (const matchId of candidates) {
      if (await this.databaseBackupExists(matchId)) backups.add(matchId);
      else absentBackups.add(matchId);
    }

    const indexed = new Set(indexedMatchIds);
    for (const matchId of backups) indexed.add(matchId);
    for (const matchId of absentBackups) indexed.delete(matchId);
    try {
      await this.deps.store.savePendingBackupCleanupMatchIds([...indexed]);
    } catch (error) {
      process.stderr.write(`Failed to persist pending mysql backup cleanup index: ${error instanceof Error ? error.message : String(error)}\n`);
      return { pendingMatchIds: [...backups], protectedMatchIds: backups };
    }

    const pending = new Set<string>();
    const remaining = new Set(indexed);
    const parties = await this.deps.store.listParties();
    for (const matchId of candidates) {
      if (absentBackups.has(matchId)) continue;
      const preload = parties.some((party) => party.lockedMatchId === matchId && getPendingPreparation(party));
      if (!preload || await this.deps.records?.readCompletedMatch?.(matchId)) {
        pending.add(matchId);
        continue;
      }
      if (!await this.discardMatchDatabaseBackup(matchId)) {
        pending.add(matchId);
        remaining.add(matchId);
      } else {
        remaining.delete(matchId);
      }
    }
    try {
      await this.deps.store.savePendingBackupCleanupMatchIds([...remaining]);
    } catch (error) {
      process.stderr.write(`Failed to update pending mysql backup cleanup index: ${error instanceof Error ? error.message : String(error)}\n`);
      for (const matchId of candidates) pending.add(matchId);
    }
    return { pendingMatchIds: [...pending], protectedMatchIds: pending };
  }

  private roomHasAccount(room: MatchRoomRecord, accountId: string): boolean {
    if (this.roomAudience(room).includes(accountId)) return true;
    return [...room.teamA.participants, ...room.teamB.participants].some((participant) => participant.accountId === accountId);
  }
}

function asRolledBackRoom(room: MatchRoomRecord): MatchRoomRecord {
  // The predecessor has already been handled. Keep this attempt as the owner on recovery.
  return { ...room, gameServerRetryFrom: undefined, databaseWriteStarted: false };
}

function asFailedRoom(
  room: MatchRoomRecord, terminalStateAt: string, failureCause: MatchFailureCause = "other",
): MatchRoomRecord & { terminalStateAt: string } {
  return {
    ...room,
    phase: "failed",
    gameServerRetryFrom: undefined,
    terminalStateAt: room.phase === "failed" ? room.terminalStateAt ?? terminalStateAt : terminalStateAt,
    failureCause: room.phase === "failed" ? room.failureCause ?? "other" : failureCause,
  };
}

function sameGameServerAttempt(left?: GameServerAttempt, right?: GameServerAttempt): boolean {
  return left?.id === right?.id && left?.number === right?.number;
}

function interruptedRecoveryKey(matchId: string, attempt?: GameServerAttempt): string {
  return "interrupted-recovery:" + gameServerRecordKey(matchId, attempt);
}

function isServerManagedPhase(phase: MatchRoomRecord["phase"]): boolean {
  return phase === "server_prepare" || phase === "connect" || phase === "live";
}

function isTerminalMatchPhase(phase: string): boolean {
  return phase === "completed" || phase === "failed";
}
