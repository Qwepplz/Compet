import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { accountIdSchema, createAccountSchema, patchAccountSchema, passwordSchema } from "../accounts/accountInputSchemas.js";
import type { AccountRecord } from "../accounts/accountTypes.js";
import type { AccountService } from "../accounts/accountService.js";
import type { AuthService } from "../auth/authService.js";
import type { SessionService } from "../auth/sessionService.js";
import type { ServerConfig } from "../config/config.js";
import type { FriendService } from "../friends/friendService.js";
import type { MatchmakingService } from "../matchmaking/matchmakingService.js";
import type { PresenceService } from "../presence/presenceService.js";
import { DEFAULT_RANKME_SCORE, type RankmeScoreReader } from "../rankme/rankmeScoreStore.js";
import { rankmeDisplayFromLookup, type RankmeDisplay } from "../rankme/rankmeStandings.js";
import type { RealtimeEventBus } from "../realtime/eventBus.js";
import type { MatchRecordStore } from "../records/matchRecordStore.js";
import { MATCH_HISTORY_PAGE_SIZE, matchHistoryMatchIdSchema, matchHistoryPageSchema, toMatchHistoryEntry } from "../records/matchHistory.js";
import { MATCH_HISTORY_SEASONS, matchHistorySeasonAt } from "../shared/matchHistorySeasons.js";
import { assertClientVersion } from "./clientVersionPolicy.js";
import { authenticateRequest, requireAdmin, requirePlayer } from "./authMiddleware.js";
import { badRequest, conflict, forbidden, HttpError, notFound, tooManyRequests, unauthorized } from "./httpErrors.js";

export interface RouteDeps {
  readonly requiredClientVersion: string;
  config?: ServerConfig;
  accounts: AccountService;
  sessions: SessionService;
  auth: AuthService;
  friends?: FriendService;
  matchmaking?: MatchmakingService;
  records?: Pick<MatchRecordStore, "listPlayerCompletedMatches" | "readPlayerCompletedMatch"> & Partial<Pick<MatchRecordStore, "readCompletedMatch">>;
  rankme?: RankmeScoreReader;
  events?: RealtimeEventBus;
  presence?: PresenceService;
}

type PublicAccount = Omit<AccountRecord, "passwordHash">;

function publicAccount(account: AccountRecord): PublicAccount {
  const { passwordHash: _passwordHash, ...rest } = account;
  return rest;
}
function readStringField(payload: unknown, field: string): string {
  if (!payload || typeof payload !== "object" || !(field in payload)) throw badRequest("bad_request");
  const value = (payload as Record<string, unknown>)[field];
  if (typeof value !== "string" || value.length === 0) throw badRequest("bad_request");
  return value;
}

const playerMarkSchema = z.object({ marked: z.boolean() }).strict();
const readyResponseSchema = z.object({ matchId: z.string().trim().min(1) }).strict();
const matchmakingStartSchema = z.object({ dev: z.boolean().optional() });
const accountIdParamsSchema = z.object({ id: accountIdSchema });
const partyJoinSchema = z.object({ partyId: z.string().min(1) });
const queueSchema = z.object({ partyId: z.string().min(1).optional() }).default({});
const friendSearchQuerySchema = z.object({ q: z.string().default("") }).default({ q: "" });
const friendRequestSchema = z.object({ accountId: z.string().min(1) });
const matchRoomParamsSchema = z.object({ id: z.string().min(1) });
const matchHistoryAccountQuerySchema = z.object({ accountId: z.string().min(1).optional() });
const matchHistoryQuerySchema = matchHistoryAccountQuerySchema.extend({ page: matchHistoryPageSchema }).default({ page: 1 });
const playerMatchHistoryQuerySchema = matchHistoryAccountQuerySchema.extend({
  page: matchHistoryPageSchema,
  season: z.enum([...MATCH_HISTORY_SEASONS, "current"]).optional(),
});
const realtimeEventsQuerySchema = z.object({
  afterSeq: z.coerce.number().int().min(0).default(0),
  timeoutMs: z.coerce.number().int().min(0).max(30_000).default(25_000),
}).default({ afterSeq: 0, timeoutMs: 25_000 });

function mapAccountServiceError(error: unknown): never {
  if (error instanceof Error && error.message === "account not found") throw notFound("resource_not_found", "Account not found");
  if (error instanceof Error && error.message === "username already exists") throw conflict("username_already_exists", "Username already exists");
  if (error instanceof Error && error.message === "steam64 already exists") throw conflict("steam64_already_exists", "Steam64 already exists");
  if (error instanceof Error && error.message === "admin account cannot be deleted") throw forbidden("forbidden", "Cannot delete the server admin account");
  throw error;
}

function mapClientLoginError(error: unknown): never {
  if (error instanceof Error) {
    if (error.message === "account already logged in") throw conflict("account_already_logged_in", "Account already logged in");
    if (error.message === "account disabled") throw unauthorized("account_disabled", "Account disabled");
    if (error.message === "admin account cannot use client login") throw unauthorized("manager_login_required", "Manager account cannot use player login");
    if (error.message === "too many login attempts") throw tooManyRequests("login_rate_limited", "Too many login attempts");
  }
  throw unauthorized("invalid_credentials", "Invalid credentials");
}

function mapManagerLoginError(error: unknown): never {
  if (error instanceof Error) {
    if (error.message === "account disabled") throw unauthorized("account_disabled", "Account disabled");
    if (error.message === "admin account required") throw unauthorized("manager_login_required", "Manager account required");
    if (error.message === "too many login attempts") throw tooManyRequests("login_rate_limited", "Too many login attempts");
  }
  throw unauthorized("invalid_credentials", "Invalid credentials");
}

function requireMatchmaking(deps: RouteDeps): MatchmakingService {
  if (!deps.matchmaking) throw new HttpError(503, "service_unavailable", "Matchmaking service unavailable");
  return deps.matchmaking;
}

function requireFriends(deps: RouteDeps): FriendService {
  if (!deps.friends) throw new HttpError(503, "service_unavailable", "Friend service unavailable");
  return deps.friends;
}

function requireRealtimeEvents(deps: RouteDeps): RealtimeEventBus {
  if (!deps.events) throw new HttpError(503, "service_unavailable", "Realtime event service unavailable");
  return deps.events;
}

function requireRecords(deps: RouteDeps): Pick<MatchRecordStore, "listPlayerCompletedMatches" | "readPlayerCompletedMatch"> {
  if (!deps.records) throw new HttpError(503, "service_unavailable", "Match records unavailable");
  return deps.records;
}

function withServerNow<T extends object>(payload: T): T & { serverNow: string } {
  return { ...payload, serverNow: new Date().toISOString() };
}

async function rankmeStandingFor(
  deps: RouteDeps,
  account: AccountRecord,
  hasCompletedMatches: boolean | undefined,
): Promise<RankmeDisplay | null> {
  const steam64 = account.steam64.trim();
  if (!steam64 || !deps.rankme) return null;
  const lookup = await deps.rankme.lookupStandingBySteam64(steam64);
  const missingScore = hasCompletedMatches === false ? DEFAULT_RANKME_SCORE : null;
  return rankmeDisplayFromLookup(lookup, 6, missingScore);
}

async function resolveMatchHistoryAccount(deps: RouteDeps, authAccount: AccountRecord, accountId?: string): Promise<AccountRecord> {
  const targetAccountId = accountId?.trim();
  if (!targetAccountId || targetAccountId === authAccount.id) return authAccount;
  const targetAccount = await deps.accounts.getById(targetAccountId);
  if (!targetAccount || targetAccount.role !== "player" || !targetAccount.enabled) throw notFound("resource_not_found");
  const friends = requireFriends(deps);
  const friendList = await friends.listFriends(authAccount.id);
  if (!friendList.friends.some((friend) => friend.accountId === targetAccount.id)) throw forbidden("forbidden");
  return targetAccount;
}

function mapMatchmakingServiceError(error: unknown): never {
  if (error instanceof Error) {
    if (error.message.includes("party owner required")) throw forbidden("party_owner_required", "Party owner required");
    if (error.message.includes("steam64 required for matchmaking")) throw badRequest("steam64_required_for_matchmaking", "Steam64 is required for matchmaking");
    if (error.message.includes("matchmaking is already active")) throw conflict("matchmaking_already_active", "Matchmaking is already active");
    if (
      error.message.includes("party not found") ||
      error.message.includes("party invitation not found") ||
      error.message.includes("queue entry not found") ||
      error.message.includes("ready room not found") ||
      error.message.includes("room not found") ||
      error.message.includes("account not found")
    ) {
      throw notFound("resource_not_found");
    }
    if (
      error.message.includes("is not a member of party") ||
      error.message.includes("party is full") ||
      error.message.includes("party is not open") ||
      error.message.includes("party matchmaking must use party owner start") ||
      error.message.includes("party matchmaking must be started by owner") ||
      error.message.includes("party invitation") ||
      error.message.includes("ready check has not started") ||
      error.message.includes("ready response is already accepted") ||
      error.message.includes("ready check expired") ||
      error.message.includes("match room is closed") ||
      error.message.includes("account is not in match room") ||
      error.message.includes("already in another party") ||
      error.message.includes("already a party member") ||
      error.message.includes("not a friend") ||
      error.message.includes("offline") ||
      error.message.includes("Not enough bot candidates") ||
      error.message === "Cannot assign fixed 5v5 teams with required bot types" ||
      error.message === "Cannot assign balanced fixed 5v5 teams" ||
      error.message.includes("dev mode")
    ) {
      throw badRequest("bad_request", error.message);
    }
  }
  throw error;
}

function mapFriendServiceError(error: unknown): never {
  if (error instanceof Error) {
    if (error.message.includes("friend request not found") || error.message.includes("friendship not found")) throw notFound("resource_not_found");
    if (error.message.includes("friendship already exists")) throw conflict("friendship_already_exists", "Friendship already exists");
    if (error.message.includes("pending friend request already exists")) throw conflict("friend_request_already_pending", "Friend request is already pending");
    if (
      error.message.includes("account not found") ||
      error.message.includes("offline") ||
      error.message.includes("self") ||
      error.message.includes("not pending") ||
      error.message.includes("does not belong") ||
      error.message.includes("disabled")
    ) {
      throw badRequest("bad_request", error.message);
    }
  }
  throw error;
}

export async function registerRoutes(app: FastifyInstance<any, any, any, any, any>, deps: RouteDeps): Promise<void> {
  app.get("/health", { config: { logSuccessfulActivity: false } }, async () => ({ ok: true, serverTime: new Date().toISOString() }));

  app.get("/realtime/events", { config: { logSuccessfulActivity: false } }, async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const events = requireRealtimeEvents(deps);
    const { afterSeq, timeoutMs } = realtimeEventsQuerySchema.parse(request.query ?? {});
    return withServerNow(await events.waitForEventsAfter(auth.account.id, afterSeq, timeoutMs));
  });

  app.get("/client/compatibility", async (request) => {
    assertClientVersion(request.headers["x-compet-client-version"], deps.requiredClientVersion);
    return { requiredClientVersion: deps.requiredClientVersion };
  });

  app.post("/auth/login", async (request) => {
    assertClientVersion(request.headers["x-compet-client-version"], deps.requiredClientVersion);
    const username = readStringField(request.body, "username");
    const password = readStringField(request.body, "password");
    try {
      const result = await deps.auth.login(username, password, request.ip);
      return { token: result.token, expiresAt: result.expiresAt, account: publicAccount(result.account) };
    } catch (error) {
      mapClientLoginError(error);
    }
  });

  app.post("/auth/manager-login", async (request) => {
    const username = readStringField(request.body, "username");
    const password = readStringField(request.body, "password");
    try {
      const result = await deps.auth.login(username, password, request.ip, { requireAdmin: true });
      return { token: result.token, expiresAt: result.expiresAt, account: publicAccount(result.account) };
    } catch (error) {
      mapManagerLoginError(error);
    }
  });

  app.post("/auth/change-password", async (request, reply) => {
    const auth = await authenticateRequest(request, deps);
    const currentPassword = readStringField(request.body, "currentPassword");
    const { password: newPassword } = passwordSchema.parse({ password: readStringField(request.body, "newPassword") });
    try {
      await deps.auth.changePassword(auth.account.id, currentPassword, newPassword);
    } catch {
      throw badRequest("invalid_current_password", "Invalid current password");
    }
    return reply.status(204).send();
  });

  app.post("/auth/logout", async (request, reply) => {
    const auth = await authenticateRequest(request, deps);
    await deps.sessions.revokeSession(auth.sessionId);
    return reply.status(204).send();
  });

  app.get("/admin/player-marks", async (request) => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    return { players: await requireMatchmaking(deps).listPlayerMarks() };
  });

  app.patch("/admin/player-marks/:id", async (request) => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    const { id } = accountIdParamsSchema.parse(request.params);
    const { marked } = playerMarkSchema.parse(request.body);
    try {
      return { player: await requireMatchmaking(deps).setPlayerMarked(id, marked) };
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.get("/admin/accounts", async (request) => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    return {
      accounts: (await deps.accounts.listAccounts()).map((account) => {
        const view = publicAccount(account);
        if (!deps.presence) return view;
        const { online, inGame } = deps.presence.get(account.id);
        return { ...view, online, inGame };
      }),
    };
  });

  app.post("/admin/accounts", async (request, reply) => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    const input = createAccountSchema.parse(request.body);
    try {
      const account = await deps.accounts.createAccount({ ...input, role: "player", mustChangePassword: false });
      return reply.status(201).send({ account: publicAccount(account) });
    } catch (error) {
      mapAccountServiceError(error);
    }
  });

  app.patch("/admin/accounts/:id", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requireAdmin(request);
    const { id } = accountIdParamsSchema.parse(request.params);
    const input = patchAccountSchema.parse(request.body);
    if (id === auth.account.id && input.enabled === false) throw forbidden("forbidden", "Cannot disable current admin");
    try {
      return { account: publicAccount(await deps.accounts.updateAccount(id, input)) };
    } catch (error) {
      mapAccountServiceError(error);
    }
  });

  app.post("/admin/accounts/:id/reset-password", async (request) => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    const { id } = accountIdParamsSchema.parse(request.params);
    const { password } = passwordSchema.parse(request.body);
    try {
      const account = await deps.accounts.resetPassword(id, password);
      await deps.sessions.revokeSessionsForAccount(id);
      return { account: publicAccount(account) };
    } catch (error) {
      mapAccountServiceError(error);
    }
  });

  app.delete("/admin/accounts/:id", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requireAdmin(request);
    const { id } = accountIdParamsSchema.parse(request.params);
    if (id === auth.account.id) throw forbidden("forbidden", "Cannot delete current admin");
    try {
      await deps.sessions.revokeSessionsForAccount(id);
    } catch {
      // Deleting the account makes any leftover sessions fail account lookup.
    }
    try {
      await deps.accounts.deleteAccount(id);
    } catch (error) {
      mapAccountServiceError(error);
    }
    return { ok: true };
  });

  app.get("/admin/accounts/:id/matches", async (request) => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    const records = requireRecords(deps);
    const { id } = accountIdParamsSchema.parse(request.params);
    const { page } = matchHistoryQuerySchema.parse(request.query ?? {});
    const account = await deps.accounts.getById(id);
    if (!account || account.role !== "player") throw notFound("resource_not_found");
    const completedRecords = await records.listPlayerCompletedMatches(account.steam64, { page, pageSize: MATCH_HISTORY_PAGE_SIZE });
    const matches = completedRecords.matches
      .map((record) => toMatchHistoryEntry(record, account))
      .filter((record): record is NonNullable<typeof record> => Boolean(record));
    return { account: publicAccount(account), matches, page, pageSize: MATCH_HISTORY_PAGE_SIZE, total: completedRecords.total };
  });

  app.get("/admin/accounts/:id/matches/:matchId", async (request) => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    const records = requireRecords(deps);
    const { id, matchId } = z.object({ id: accountIdSchema, matchId: matchHistoryMatchIdSchema }).parse(request.params);
    const account = await deps.accounts.getById(id);
    if (!account || account.role !== "player") throw notFound("resource_not_found");
    const match = await records.readPlayerCompletedMatch(account.steam64, matchId);
    if (!match) throw notFound("resource_not_found");
    return { account: publicAccount(account), result: match.result };
  });

  app.post("/admin/maintenance/prepare", async (request) => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    try { await requireMatchmaking(deps).prepareMaintenance(); }
    catch (error) {
      if ((error as { code?: string }).code === "maintenance_matchmaking_busy") throw conflict("maintenance_matchmaking_busy");
      throw error;
    }
    return { ready: true };
  });

  app.get("/admin/server/status", { config: { logSuccessfulActivity: false } }, async request => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    return requireMatchmaking(deps).getAdminServerStatus();
  });

  app.get("/admin/matches/:id", async request => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    const { id } = z.object({ id: matchHistoryMatchIdSchema }).parse(request.params);
    const completed = await deps.records?.readCompletedMatch?.(id);
    if (completed) return { result: completed.result };
    const match = (await requireMatchmaking(deps).getAdminServerStatus()).matches.find(room => room.id === id);
    if (!match) throw notFound("resource_not_found");
    return { match };
  });

  app.get("/admin/maintenance", { config: { logSuccessfulActivity: false } }, async request => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    return requireMatchmaking(deps).getMaintenanceStatus();
  });

  app.delete("/admin/maintenance", async request => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    try { await requireMatchmaking(deps).leaveMaintenance(); }
    catch (error) {
      if ((error as { code?: string }).code === "maintenance_update_in_progress") throw conflict("maintenance_update_in_progress");
      throw error;
    }
    return { released: true };
  });

  app.get("/admin/matchmaking/occupancy", { config: { logSuccessfulActivity: false } }, async (request) => {
    await authenticateRequest(request, deps);
    requireAdmin(request);
    const matchmaking = requireMatchmaking(deps);
    return { occupancy: await matchmaking.getOccupancy() };
  });

  app.get("/me", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    return publicAccount(auth.account);
  });

  app.get("/me/rankme-standing", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const completedMatches = deps.records
      ? await deps.records.listPlayerCompletedMatches(auth.account.steam64, { page: 1, pageSize: 1 })
      : undefined;
    return { standing: await rankmeStandingFor(deps, auth.account, completedMatches ? completedMatches.total > 0 : undefined) };
  });

  app.get("/matches/history", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const records = requireRecords(deps);
    const { accountId, page, season } = playerMatchHistoryQuerySchema.parse(request.query ?? {});
    const current = matchHistorySeasonAt(Date.now());
    const selected = season === "current" ? current : season;
    const historyAccount = await resolveMatchHistoryAccount(deps, auth.account, accountId);
    const completedRecords = await records.listPlayerCompletedMatches(historyAccount.steam64, {
      page,
      pageSize: MATCH_HISTORY_PAGE_SIZE,
      ...(selected ? { season: selected } : {}),
    });
    const matches = completedRecords.matches
      .map((record) => toMatchHistoryEntry(record, historyAccount))
      .filter((record): record is NonNullable<typeof record> => Boolean(record));
    const rankmeStanding = await rankmeStandingFor(
      deps,
      historyAccount,
      completedRecords.hasAnyCompletedMatches ?? (completedRecords.total > 0),
    );
    return {
      rankmeStanding,
      matches,
      page,
      pageSize: MATCH_HISTORY_PAGE_SIZE,
      total: completedRecords.total,
      ...(selected ? { season: { selected, current } } : {}),
    };
  });

  app.get("/matches/:id/result", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const records = requireRecords(deps);
    const { id } = matchRoomParamsSchema.parse(request.params);
    const { accountId } = matchHistoryAccountQuerySchema.parse(request.query ?? {});
    const historyAccount = await resolveMatchHistoryAccount(deps, auth.account, accountId);
    const match = await records.readPlayerCompletedMatch(historyAccount.steam64, id);
    if (!match) throw notFound("resource_not_found");
    return { result: match.result };
  });

  app.get("/friends/search", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const friends = requireFriends(deps);
    const { q } = friendSearchQuerySchema.parse(request.query ?? {});
    try {
      return { results: await friends.search(auth.account.id, q) };
    } catch (error) {
      mapFriendServiceError(error);
    }
  });

  app.get("/friends", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const friends = requireFriends(deps);
    try {
      return await friends.listFriends(auth.account.id);
    } catch (error) {
      mapFriendServiceError(error);
    }
  });

  app.delete("/friends/:id", async (request, reply) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const friends = requireFriends(deps);
    const { id } = accountIdParamsSchema.parse(request.params);
    try {
      await friends.removeFriend(auth.account.id, id);
      return reply.status(204).send();
    } catch (error) {
      mapFriendServiceError(error);
    }
  });

  app.post("/friends/requests", async (request, reply) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const friends = requireFriends(deps);
    const { accountId } = friendRequestSchema.parse(request.body);
    try {
      return reply.status(201).send({ request: await friends.sendRequest(auth.account.id, accountId) });
    } catch (error) {
      mapFriendServiceError(error);
    }
  });

  app.post("/friends/requests/:id/accept", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const friends = requireFriends(deps);
    const { id } = accountIdParamsSchema.parse(request.params);
    try {
      return await friends.acceptRequest(auth.account.id, id);
    } catch (error) {
      mapFriendServiceError(error);
    }
  });

  app.post("/friends/requests/:id/decline", async (request, reply) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const friends = requireFriends(deps);
    const { id } = accountIdParamsSchema.parse(request.params);
    try {
      await friends.declineRequest(auth.account.id, id);
      return reply.status(204).send();
    } catch (error) {
      mapFriendServiceError(error);
    }
  });

  app.get("/party", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    try {
      return withServerNow({ party: (await matchmaking.getPartyForAccount(auth.account.id)) ?? null });
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/party/create", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    try {
      return withServerNow({ party: await matchmaking.createParty(auth.account.id) });
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/party/invite", async (request, reply) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    const { accountId } = friendRequestSchema.parse(request.body);
    try {
      return reply.status(201).send(withServerNow({ invitation: await matchmaking.inviteToParty(auth.account.id, accountId) }));
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/party/invitations/:id/accept", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    const { id } = accountIdParamsSchema.parse(request.params);
    try {
      return withServerNow({ party: await matchmaking.acceptPartyInvite(auth.account.id, id) });
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/party/invitations/:id/decline", async (request, reply) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    const { id } = accountIdParamsSchema.parse(request.params);
    try {
      await matchmaking.declinePartyInvite(auth.account.id, id);
      return reply.status(204).send();
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/party/invitations/:id/ignore", async (request, reply) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    const { id } = accountIdParamsSchema.parse(request.params);
    try {
      await matchmaking.ignorePartyInvite(auth.account.id, id);
      return reply.status(204).send();
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/party/matchmaking/begin", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    const { dev } = matchmakingStartSchema.parse(request.body ?? {});
    try {
      return withServerNow({ party: await matchmaking.beginPartyMatchmaking(auth.account.id, { dev }) });
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/party/matchmaking/cancel", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    try {
      return withServerNow({ party: await matchmaking.cancelPartyMatchmaking(auth.account.id) });
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/party/join", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    const { partyId } = partyJoinSchema.parse(request.body);
    try {
      const currentParty = await matchmaking.getPartyForAccount(auth.account.id);
      if (!currentParty || currentParty.id !== partyId) throw badRequest("bad_request", "Use party invitation accept to join a party");
      return { party: await matchmaking.joinParty(partyId, auth.account.id) };
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/party/leave", async (request, reply) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    try {
      await matchmaking.leaveParty(auth.account.id);
      return reply.status(204).send();
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/matchmaking/queue", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    const { partyId } = queueSchema.parse(request.body ?? {});
    try {
      return { queue: await matchmaking.enqueue({ accountId: auth.account.id, partyId }) };
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/matchmaking/ready", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    try {
      return withServerNow({ room: await matchmaking.acceptReady(auth.account.id, readyResponseSchema.parse(request.body).matchId) });
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/matchmaking/ready/decline", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    try {
      return withServerNow({ room: await matchmaking.declineReady(auth.account.id, readyResponseSchema.parse(request.body).matchId) });
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.post("/matchmaking/cancel", async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    try {
      return { queue: await matchmaking.cancelQueue(auth.account.id) };
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });

  app.get("/matchmaking/state", { config: { logSuccessfulActivity: false } }, async (request) => {
    const auth = await authenticateRequest(request, deps);
    requirePlayer(request);
    const matchmaking = requireMatchmaking(deps);
    try {
      const baseSeq = deps.events?.latestSeq() ?? 0;
      return withServerNow({ ...(await matchmaking.getState(auth.account.id)), baseSeq, streamId: deps.events?.streamId });
    } catch (error) {
      mapMatchmakingServiceError(error);
    }
  });
}
