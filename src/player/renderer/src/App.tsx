import { compareSemver, isSemver } from "../../../shared/version.js";
import { reduceStartupGate, type StartupGateContext } from "./startupGate.js";
import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { Button, Card, Form, Input, Modal, Select, Spin, Switch, Tabs, message } from "antd";
import { ArrowLeftOutlined } from "@ant-design/icons";
import type { AccountView } from "../../../accounts/accountTypes.js";
import type { IntegrityProgress, IntegrityReport, MaintenanceStartResult, UpdateCheckResult, UpdateInstallResult } from "../../../desktop/updateTypes.js";
import type { RankmeDisplay } from "../../../rankme/rankmeStandings.js";
import type { MatchHistorySeasonQuery } from "../../../shared/matchHistorySeasons.js";
import type {
  PlayerFriendDto,
  PlayerFriendListDto,
  PlayerLiveMatchStateDto,
  PlayerMatchHistoryDto,
  PlayerMatchResultDto,
  PlayerMatchParticipantDto,
  PlayerMatchTeamDto,
  PlayerMatchmakingStateDto,
  PlayerPartyDto,
  PlayerPartyInvitationDto,
  PlayerRealtimeEvent,
  PlayerRealtimeSnapshotDto,
  PlayerRealtimeStatusDto,
} from "../../shared/types.js";
import { FriendsPanel } from "./components/FriendsPanel.js";
import { WindowChrome } from "./components/WindowChrome.js";
import { SteamAvatar } from "./components/SteamAvatar.js";
import { LanguageSelector } from "../../../language/LanguageSelector.js";
import {
  getActiveMatchRoom,
  getDisplayedMatchRoom,
  isTerminalMatchPhase,
  isMatchPhaseRegression,
  mergeMatchmakingSnapshotState,
  mergeReadyRoomProgress,
  upsertRoom,
} from "./matchRoomState.js";
import { HomePage } from "./pages/HomePage.js";
import { MatchRoomPage } from "./pages/MatchRoomPage.js";
import { MatchResultPage } from "./pages/MatchResultPage.js";
import { MatchHistoryPage, formatRankmeScore } from "./pages/MatchHistoryPage.js";
import { RankmeBadges } from "./components/RankmeBadges.js";
import {
  loadDevModeEnabled,
  loadMatchSoundEnabled,
  saveDevModeEnabled,
  saveMatchSoundEnabled,
} from "./playerPreferences.js";
import { playerAccountLabel } from "./playerDisplay.js";
import { serverSyncedNowMs, updateServerClockOffset } from "./serverClock.js";
import { displayError } from "../../../language/displayError.js";
import { useLanguage, type LanguageContextValue } from "../../../language/react.js";
import type { TranslationKey } from "../../../language/types.js";
import {
  mergeFriendListSnapshot,
  mergePartyInvitationsSnapshot,
  mergePartySnapshot,
} from "./realtimeStateMerge.js";

const matchFoundSoundUrl = new URL("./assets/sounds/faceit_accept_sound_epic.mp3", import.meta.url).href;

type PlayerView = "login" | "change-password" | "home" | "match-room" | "match-result" | "match-history";

const defaultBaseUrl = "https://127.0.0.1:18443";

type SavedPlayerLogin = { baseUrl: string; username?: string; password?: string };
type LoginValues = { baseUrl: string; username: string; password: string };
type PasswordChangeValues = { currentPassword: string; newPassword: string; confirmPassword: string };
type KnownPlayerProfile = Pick<PlayerMatchParticipantDto, "displayName" | "steamPersonaName" | "steamAvatarUrl">;
type MatchHistoryPlayer = Pick<AccountView, "steam64" | "steamPersonaName" | "steamAvatarUrl"> & { accountId: string };
const emptyFriends: PlayerFriendListDto = { friends: [], incomingRequests: [], outgoingRequests: [] };
const emptyMatchmaking: PlayerMatchmakingStateDto = { queue: [], rooms: [], party: null, partyInvitations: [], room: null, occupancy: { activeCount: 0 }, baseSeq: 0 };
const emptyRealtimeStatus: PlayerRealtimeStatusDto = { connection: "disconnected", stale: false };
const PARTY_INVITE_TIMEOUT_MS = 30_000;
const STARTUP_CONNECTION_BUDGET_MS = 5_000;
const STARTUP_UPDATE_MAX_ATTEMPTS = 5;
const STARTUP_UPDATE_RETRY_DELAY_MS = 1_000;
const SESSION_RESTORE_RETRY_DELAY_MS = 1_000;
let startupInitializationStarted = false;

type FriendPresenceEntry = {
  accountId?: string;
  fromAccountId?: string;
  toAccountId?: string;
  online?: boolean;
  inGame?: boolean;
  lastSeenAt?: string;
};

function updateFriendPresenceEntries(
  currentFriends: PlayerFriendListDto,
  accountId: string,
  update: (entry: FriendPresenceEntry) => FriendPresenceEntry,
): PlayerFriendListDto {
  const applyEntry = <T extends FriendPresenceEntry>(entry: T): T => {
    const matchesAccount = entry.accountId === accountId || entry.fromAccountId === accountId || entry.toAccountId === accountId;
    return matchesAccount ? update(entry) as T : entry;
  };

  return {
    friends: currentFriends.friends.map(applyEntry),
    incomingRequests: currentFriends.incomingRequests.map(applyEntry),
    outgoingRequests: currentFriends.outgoingRequests.map(applyEntry),
  };
}

function remainingStartupMs(deadline: number): number {
  return Math.max(0, Math.ceil(deadline - performance.now()));
}

function realtimeConnectionLabel(connection: PlayerRealtimeStatusDto["connection"], t: LanguageContextValue["t"]): string {
  switch (connection) {
    case "connected":
      return t("common.status.online");
    case "connecting":
      return t("common.state.connectingServer");
    case "disconnected":
      return t("common.status.offline");
  }
}

function HistoryChartIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" height="24" width="24">
      <path d="M3 3h2v16h16v2H3V3z" fill="currentColor" />
      <path d="M16 13.414l5.707-5.707-1.414-1.414L16 10.586l-4-4-5.707 5.707 1.414 1.414L12 9.414l4 4z" fill="currentColor" />
    </svg>
  );
}

function SettingsToolIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" height="24" width="24">
      <path
        d="M4 6h9v2H4V6zm11-2h5v6h-5V4zM4 14h5v6H4v-6zm7 2h9v2h-9v-2z"
        fill="currentColor"
      />
    </svg>
  );
}

function getCurrentRoom(matchmaking: PlayerMatchmakingStateDto): PlayerLiveMatchStateDto | null {
  return getDisplayedMatchRoom(matchmaking);
}

function viewFromMatchmaking(matchmaking: PlayerMatchmakingStateDto): PlayerView {
  return getActiveMatchRoom(matchmaking) ? "match-room" : "home";
}

function viewFromSession(account: AccountView, matchmaking: PlayerMatchmakingStateDto): PlayerView {
  if (account.mustChangePassword) return "change-password";
  return viewFromMatchmaking(matchmaking);
}

function mergeRoomSteamProfileData(previous: PlayerLiveMatchStateDto, next: PlayerLiveMatchStateDto): PlayerLiveMatchStateDto {
  const profileById = new Map<string, Pick<PlayerMatchParticipantDto, "displayName" | "steamPersonaName" | "steamAvatarUrl">>();
  for (const participant of [...(previous.teamA?.participants ?? []), ...(previous.teamB?.participants ?? [])]) {
    if (participant.steamPersonaName || participant.steamAvatarUrl) {
      profileById.set(participant.id, {
        displayName: participant.displayName,
        steamPersonaName: participant.steamPersonaName,
        steamAvatarUrl: participant.steamAvatarUrl,
      });
    }
  }
  if (profileById.size === 0) return next;
  return {
    ...next,
    teamA: next.teamA ? mergeTeamSteamProfileData(next.teamA, profileById) : next.teamA,
    teamB: next.teamB ? mergeTeamSteamProfileData(next.teamB, profileById) : next.teamB,
  };
}

function mergeTeamSteamProfileData(
  team: PlayerMatchTeamDto,
  profileById: Map<string, KnownPlayerProfile>,
): PlayerMatchTeamDto {
  return {
    ...team,
    participants: team.participants.map((participant) => {
      if (participant.identityMasked) return participant;
      const profile = profileById.get(participant.id);
      return profile ? { ...participant, ...profile } : participant;
    }),
  };
}

function mergeTeamKnownPlayerProfiles(
  team: PlayerMatchTeamDto,
  profileByAccountId: Map<string, KnownPlayerProfile>,
): PlayerMatchTeamDto {
  if (profileByAccountId.size === 0) return team;
  return {
    ...team,
    participants: team.participants.map((participant) => {
      if (participant.identityMasked) return participant;
      const profile = participant.accountId ? profileByAccountId.get(participant.accountId) : undefined;
      if (!profile) return participant;
      return {
        ...participant,
        displayName: profile.displayName || participant.displayName,
        steamPersonaName: profile.steamPersonaName ?? participant.steamPersonaName,
        steamAvatarUrl: profile.steamAvatarUrl ?? participant.steamAvatarUrl,
      };
    }),
  };
}

export function mergeRoomKnownPlayerProfiles(
  room: PlayerLiveMatchStateDto | null,
  profileByAccountId: Map<string, KnownPlayerProfile>,
): PlayerLiveMatchStateDto | null {
  if (!room || profileByAccountId.size === 0) return room;
  return {
    ...room,
    teamA: mergeTeamKnownPlayerProfiles(room.teamA, profileByAccountId),
    teamB: mergeTeamKnownPlayerProfiles(room.teamB, profileByAccountId),
  };
}

function buildKnownPlayerProfiles(account: AccountView | null, friends: PlayerFriendListDto): Map<string, KnownPlayerProfile> {
  const profiles = new Map<string, KnownPlayerProfile>();
  if (account?.id) {
    profiles.set(account.id, {
      displayName: playerAccountLabel(account),
      steamPersonaName: account.steamPersonaName,
      steamAvatarUrl: account.steamAvatarUrl,
    });
  }
  for (const entry of [...friends.friends, ...friends.incomingRequests, ...friends.outgoingRequests]) {
    profiles.set(entry.accountId, {
      displayName: entry.steamPersonaName ?? entry.displayName,
      steamPersonaName: entry.steamPersonaName,
      steamAvatarUrl: entry.steamAvatarUrl,
    });
  }
  return profiles;
}

function partyMemberDisplayName(accountId: string, account: AccountView | null, friends: PlayerFriendListDto, fallback: string): string {
  if (accountId === account?.id) return playerAccountLabel(account);
  const friend = friends.friends.find((entry) => entry.accountId === accountId);
  return friend?.steamPersonaName ?? friend?.displayName ?? fallback;
}

function partyInviteAvatarUrl(
  accountId: string,
  account: AccountView | null,
  friends: PlayerFriendListDto,
): string | undefined {
  if (accountId === account?.id) return account.steamAvatarUrl;
  const friend = friends.friends.find((entry) => entry.accountId === accountId);
  return friend?.steamAvatarUrl;
}

function friendMatchHistoryPlayer(friend: PlayerFriendDto): MatchHistoryPlayer {
  return {
    accountId: friend.accountId,
    steam64: friend.steam64,
    steamPersonaName: friend.steamPersonaName ?? friend.displayName,
    steamAvatarUrl: friend.steamAvatarUrl,
  };
}

function partyInviteRemainingMs(invitation: PlayerPartyInvitationDto, nowMs = Date.now()): number {
  const createdAt = Date.parse(invitation.createdAt);
  if (!Number.isFinite(createdAt)) return PARTY_INVITE_TIMEOUT_MS;
  return Math.max(0, createdAt + PARTY_INVITE_TIMEOUT_MS - nowMs);
}

function partyInviteProgressScale(invitation: PlayerPartyInvitationDto, nowMs: number): number {
  return Math.max(0, Math.min(1, partyInviteRemainingMs(invitation, nowMs) / PARTY_INVITE_TIMEOUT_MS));
}

function notifyPartyMembershipChange(
  previous: PlayerPartyDto | null,
  next: PlayerPartyDto | null,
  currentAccountId: string | undefined,
  account: AccountView | null,
  friends: PlayerFriendListDto,
  t: LanguageContextValue["t"],
  suppressedJoinedAccountIds?: Set<string>,
): void {
  if (!previous || !currentAccountId || previous.id !== next?.id) return;
  const previousMembers = previous.memberAccountIds;
  const nextMembers = next.memberAccountIds;
  if (previousMembers.length < 2 && nextMembers.length < 2) return;

  for (const joinedAccountId of nextMembers.filter((memberId) => !previousMembers.includes(memberId) && memberId !== currentAccountId)) {
    if (suppressedJoinedAccountIds?.delete(joinedAccountId)) continue;
    void message.info(t("player.party.memberJoined", {
      name: partyMemberDisplayName(joinedAccountId, account, friends, t("common.player.unknown")),
    }));
  }
  for (const leftAccountId of previousMembers.filter((memberId) => !nextMembers.includes(memberId) && memberId !== currentAccountId)) {
    void message.info(t("player.party.memberLeft", {
      name: partyMemberDisplayName(leftAccountId, account, friends, t("common.player.unknown")),
    }));
  }
}

interface PartyInviteToastsProps {
  invitations: PlayerPartyInvitationDto[];
  account: AccountView | null;
  friends: PlayerFriendListDto;
  busyInvitationId: string | null;
  nowMs: number;
  onAccept: (invitationId: string) => Promise<void>;
  onDecline: (invitationId: string) => Promise<void>;
  onIgnore: (invitationId: string) => Promise<void>;
}

function PartyInviteToasts({
  invitations,
  account,
  friends,
  busyInvitationId,
  nowMs,
  onAccept,
  onDecline,
  onIgnore,
}: PartyInviteToastsProps) {
  const { t } = useLanguage();
  if (invitations.length === 0) return null;

  return (
    <div className="player-party-invite-toasts">
      {invitations.map((invitation) => {
        const inviterLabel = invitation.fromDisplayName;
        const inviterAvatarUrl = partyInviteAvatarUrl(invitation.fromAccountId, account, friends);
        const progressStyle = {
          transform: `scaleX(${partyInviteProgressScale(invitation, nowMs)})`,
        } as CSSProperties;
        const busy = busyInvitationId === invitation.id;
        return (
          <div className="player-party-invite-toast" key={invitation.id}>
            <div className="player-party-invite-progress" style={progressStyle} />
            <div className="player-party-invite-body">
              <SteamAvatar className="player-party-invite-avatar" avatarUrl={inviterAvatarUrl} />
              <div className="player-party-invite-copy">
                <strong>{inviterLabel}</strong>
                <span>{t("player.invite.joinParty")}</span>
              </div>
              <div className="player-party-invite-actions">
                <Button autoInsertSpace={false} size="small" type="primary" loading={busy} disabled={busy} onClick={() => void onAccept(invitation.id)}>{t("player.invite.accept")}</Button>
                <Button autoInsertSpace={false} size="small" loading={busy} disabled={busy} onClick={() => void onDecline(invitation.id)}>{t("player.invite.decline")}</Button>
                <Button autoInsertSpace={false} size="small" disabled={busy} onClick={() => void onIgnore(invitation.id)}>{t("player.invite.ignore")}</Button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function App() {
  const { language, setLanguage, t } = useLanguage();
  const [loading, setLoading] = useState(true);
  const [startupGate, setStartupGate] = useState<StartupGateContext>({ state: "checking_update", generation: 0 });
  const startupGateRef = useRef(startupGate);
  const startupRunning = useRef(false);
  const startupOwnerGeneration = useRef<number | null>(null);
  const loginOwnerGeneration = useRef<number | null>(null);
  const returnToLoginPromise = useRef<Promise<void> | null>(null);
  const sessionStoppedRef = useRef(false);
  const [loadingMessageKey, setLoadingMessageKey] = useState<TranslationKey>("common.state.checkingUpdates");
  const [activeView, setActiveView] = useState<PlayerView>("login");
  const [baseUrl, setBaseUrl] = useState(defaultBaseUrl);
  const [account, setAccount] = useState<AccountView | null>(null);
  const [friends, setFriends] = useState<PlayerFriendListDto>(emptyFriends);
  const [party, setParty] = useState<PlayerPartyDto | null>(null);
  const [matchmaking, setMatchmaking] = useState<PlayerMatchmakingStateDto>(emptyMatchmaking);
  const [matchResult, setMatchResult] = useState<PlayerMatchResultDto | null>(null);
  const [matchResultMatchId, setMatchResultMatchId] = useState<string | null>(null);
  const [matchResultPlayerSteam64, setMatchResultPlayerSteam64] = useState<string | undefined>(undefined);
  const [matchResultBackView, setMatchResultBackView] = useState<"home" | "match-history">("home");
  const [matchHistory, setMatchHistory] = useState<PlayerMatchHistoryDto | null>(null);
  const [matchHistoryPlayer, setMatchHistoryPlayer] = useState<MatchHistoryPlayer | null>(null);
  const [matchHistoryLoading, setMatchHistoryLoading] = useState(false);
  const [rankmeStanding, setRankmeStanding] = useState<RankmeDisplay | null>(null);
  const [matchmakingFeedbackPending, setMatchmakingFeedbackPending] = useState(false);
  const [matchSoundEnabled, setMatchSoundEnabled] = useState(() => loadMatchSoundEnabled());
  const [devModeEnabled, setDevModeEnabled] = useState(() => loadDevModeEnabled());
  const [realtimeStatus, setRealtimeStatus] = useState<PlayerRealtimeStatusDto>(emptyRealtimeStatus);
  const [currentPassword, setCurrentPassword] = useState("");
  const [savedLogin, setSavedLogin] = useState<SavedPlayerLogin | null>(null);
  const [loginPending, setLoginPending] = useState(false);
  const [changePasswordPending, setChangePasswordPending] = useState(false);
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [integrityPending, setIntegrityPending] = useState(false);
  const [integrityProgress, setIntegrityProgress] = useState<IntegrityProgress | null>(null);
  const [integrityReport, setIntegrityReport] = useState<IntegrityReport | null>(null);
  const [recoveryReport, setRecoveryReport] = useState<IntegrityReport | null>(null);
  const [maintenanceFeedback, setMaintenanceFeedback] = useState<MaintenanceStartResult | null>(null);
  const integrityRunning = useRef(false);
  const integrityGeneration = useRef(0);
  const integrityUnsubscribe = useRef<(() => void) | null>(null);
  const [languageSaving, setLanguageSaving] = useState(false);
  const [friendsExpanded, setFriendsExpanded] = useState(false);
  const [busyPartyInvitationId, setBusyPartyInvitationId] = useState<string | null>(null);
  const [clockNowMs, setClockNowMs] = useState(() => Date.now());
  const [serverClockOffsetMs, setServerClockOffsetMs] = useState<number | null>(null);
  const [currentVersion, setCurrentVersion] = useState("");
  const [loginForm] = Form.useForm<LoginValues>();
  const loginFormInitialized = useRef(false);
  const resolvedFriendRequestIds = useRef(new Set<string>());
  const resolvedPartyInvitationIds = useRef(new Set<string>());
  const partyInviteAutoIgnoreTimeouts = useRef(new Map<string, number>());
  const acceptedInviteJoinMessageAccountIds = useRef(new Set<string>());
  const playedMatchSoundRoomIds = useRef(new Set<string>());
  const pendingMatchSoundRoomIds = useRef(new Set<string>());
  const matchFoundAudioRef = useRef<HTMLAudioElement | null>(null);
  const matchSoundEnabledRef = useRef(matchSoundEnabled);
  const activeMatchRoomIdRef = useRef<string | null>(null);
  const matchmakingActiveRef = useRef(false);
  const latestRealtimeEventSeqRef = useRef(0);
  const realtimeSnapshotGenerationRef = useRef(0);
  const realtimeStreamIdRef = useRef<string | undefined>(undefined);
  const realtimeEventHandlerRef = useRef<(event: PlayerRealtimeEvent) => void>(() => undefined);
  const pendingMatchRoomViewIdRef = useRef<string | null>(null);
  const matchHistoryScrollTopRef = useRef(0);
  const matchHistoryRequestIdRef = useRef(0);
  const matchHistoryResultRequestIdRef = useRef<number>(0);

  const api = window.playerApi;
  const currentRoom = getCurrentRoom(matchmaking);
  const activeMatchRoom = getActiveMatchRoom(matchmaking);
  activeMatchRoomIdRef.current = activeMatchRoom?.id ?? null;
  matchmakingActiveRef.current = Boolean(activeMatchRoom || (party?.lockedMatchId && party.matchmakingPendingAt));
  realtimeStreamIdRef.current = matchmaking.streamId;
  realtimeEventHandlerRef.current = applyRealtimeEvent;
  const visibleHomeParty = !party || party.memberAccountIds.length <= 1 ? null : party;
  const syncedMatchmakingPendingAt = party?.status === "open" ? party.matchmakingPendingAt ?? null : null;
  const knownPlayerProfiles = buildKnownPlayerProfiles(account, friends);
  const currentRoomWithKnownProfiles = mergeRoomKnownPlayerProfiles(currentRoom, knownPlayerProfiles);
  const matchFlowRoom = activeMatchRoom ? currentRoomWithKnownProfiles : null;
  const hasActiveMatch = Boolean(activeMatchRoom);
  const hasVisibleMatchResult = activeView === "match-result" && matchResult !== null && matchResultMatchId !== null;
  const viewingMatchHistory = activeView === "match-history" || (activeView === "match-result" && matchResultBackView === "match-history");
  const headerAccount = viewingMatchHistory ? matchHistoryPlayer ?? account : account;
  const accountLabel = playerAccountLabel(headerAccount, t("common.player.unknown"));
  const headerRankmeStanding = viewingMatchHistory
    ? matchHistory?.rankmeStanding ?? null
    : rankmeStanding;
  const canUseMatchmaking = Boolean(account?.steam64?.trim());
  const syncedNowMs = serverSyncedNowMs(serverClockOffsetMs, clockNowMs);

  async function handleIntegrityCheck() {
    if (integrityRunning.current) return;
    integrityRunning.current = true;
    const generation = ++integrityGeneration.current;
    setIntegrityPending(true);
    setIntegrityReport(null);
    setMaintenanceFeedback(null);
    setIntegrityProgress(null);
    const unsubscribe = api.onIntegrityProgress((progress) => {
      if (integrityGeneration.current === generation) setIntegrityProgress(progress);
    });
    integrityUnsubscribe.current = unsubscribe;
    try {
      const report = await api.verifyIntegrity();
      if (integrityGeneration.current === generation) setIntegrityReport(report);
    } catch {
      if (integrityGeneration.current === generation) setIntegrityReport({
        version: currentVersion, currentVersion, checkedFiles: 0, totalFiles: 0,
        stage: "checking", downloadedBytes: 0, totalDownloadBytes: 0,
        action: "none", changedFiles: 0, changedBytes: 0,
        status: "unavailable", issues: [], error: "integrity_failed",
      });
    } finally {
      unsubscribe();
      if (integrityUnsubscribe.current === unsubscribe) integrityUnsubscribe.current = null;
      if (integrityGeneration.current === generation) {
        integrityGeneration.current += 1;
        integrityRunning.current = false;
        setIntegrityPending(false);
      }
    }
  }

  async function handleRepairIntegrity() {
    if (integrityRunning.current) return;
    integrityRunning.current = true;
    const generation = ++integrityGeneration.current;
    setIntegrityPending(true);
    setIntegrityProgress(null);
    setMaintenanceFeedback(null);
    const unsubscribe = api.onIntegrityProgress((progress) => {
      if (integrityGeneration.current === generation) setIntegrityProgress(progress);
    });
    integrityUnsubscribe.current = unsubscribe;
    let handedOff = false;
    try {
      const result = await api.repairIntegrity();
      if (integrityGeneration.current !== generation) return;
      setMaintenanceFeedback(result);
      if (result.status === "refresh_required" || result.status === "no_changes") {
        setIntegrityReport(result.report);
      }
      handedOff = result.status === "installing";
    } catch {
      if (integrityGeneration.current === generation) {
        setMaintenanceFeedback({ status: "failed", error: "integrity_failed" });
      }
    } finally {
      unsubscribe();
      if (integrityUnsubscribe.current === unsubscribe) integrityUnsubscribe.current = null;
      if (integrityGeneration.current === generation) {
        integrityGeneration.current += 1;
        if (!handedOff) {
          integrityRunning.current = false;
          setIntegrityPending(false);
        }
      }
    }
  }

  async function handleLanguageChange(nextLanguage: typeof language) {
    if (nextLanguage === language || languageSaving) return;
    setLanguageSaving(true);
    try {
      await setLanguage(nextLanguage);
    } catch {
      void message.error(t("errors.languageSaveFailed"));
    } finally {
      setLanguageSaving(false);
    }
  }


  function updateServerClock(serverNow: string | undefined, localNowMs = Date.now()) {
    setServerClockOffsetMs((current) => updateServerClockOffset(current, serverNow, localNowMs));
  }

  function invalidateMatchHistoryRequest() {
    matchHistoryRequestIdRef.current += 1;
    setMatchHistoryLoading(false);
  }

  function invalidateMatchHistoryResultRequest() {
    matchHistoryResultRequestIdRef.current += 1;
  }

  function rememberRealtimeSequence(seq: number | undefined) {
    if (seq !== undefined && Number.isSafeInteger(seq)) {
      latestRealtimeEventSeqRef.current = Math.max(latestRealtimeEventSeqRef.current, seq);
    }
  }

  function resetRealtimeSequence(seq: number | undefined) {
    latestRealtimeEventSeqRef.current = seq !== undefined && Number.isSafeInteger(seq) ? seq : 0;
  }

  useEffect(() => {
    const unsubscribeVersion = api.onVersionBlocked(blockStartup);
    void api.getVersionBlock().then((block) => { if (block) blockStartup(block); }).catch((error) => returnToLogin(error));
    void initializeStartup();
    return () => {
      unsubscribeVersion();
      integrityGeneration.current += 1;
      integrityUnsubscribe.current?.();
      integrityUnsubscribe.current = null;
    };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setClockNowMs(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (activeMatchRoom) {
      setMatchmakingFeedbackPending(false);
    }
  }, [activeMatchRoom?.id]);

  useEffect(() => {
    const requestedRoomId = pendingMatchRoomViewIdRef.current;
    if (!requestedRoomId) return;
    const currentActiveRoom = getActiveMatchRoom(matchmaking);
    pendingMatchRoomViewIdRef.current = null;
    if (currentActiveRoom?.id !== requestedRoomId) return;
    invalidateMatchHistoryRequest();
    invalidateMatchHistoryResultRequest();
    playMatchFoundSound(currentActiveRoom.id);
    setActiveView("match-room");
  }, [matchmaking]);

  useEffect(() => {
    for (const timeout of partyInviteAutoIgnoreTimeouts.current.values()) {
      window.clearTimeout(timeout);
    }
    partyInviteAutoIgnoreTimeouts.current.clear();
    const nowMs = serverSyncedNowMs(serverClockOffsetMs);
    for (const invitation of matchmaking.partyInvitations) {
      const timeout = window.setTimeout(() => void ignorePartyInvite(invitation.id), partyInviteRemainingMs(invitation, nowMs));
      partyInviteAutoIgnoreTimeouts.current.set(invitation.id, timeout);
    }
  }, [matchmaking.partyInvitations, serverClockOffsetMs]);

  useEffect(() => () => {
    for (const timeout of partyInviteAutoIgnoreTimeouts.current.values()) {
      window.clearTimeout(timeout);
    }
    partyInviteAutoIgnoreTimeouts.current.clear();
  }, []);

  useEffect(() => {
    if (!matchSoundEnabled) return;
    const audio = new Audio(matchFoundSoundUrl);
    audio.preload = "auto";
    audio.volume = 1;
    matchFoundAudioRef.current = audio;
    return () => {
      audio.pause();
      if (matchFoundAudioRef.current === audio) {
        matchFoundAudioRef.current = null;
      }
    };
  }, [matchSoundEnabled]);

  useEffect(() => {
    matchSoundEnabledRef.current = matchSoundEnabled;
    saveMatchSoundEnabled(matchSoundEnabled);
  }, [matchSoundEnabled]);

  useEffect(() => {
    saveDevModeEnabled(devModeEnabled);
  }, [devModeEnabled]);

  useEffect(() => {
    if (matchSoundEnabled) return;
    const audio = matchFoundAudioRef.current;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    pendingMatchSoundRoomIds.current.clear();
  }, [matchSoundEnabled]);

  useEffect(() => {
    if (!account) return;

    const generation = startupGateRef.current.generation;
    const unsubscribeStatus = api.onRealtimeStatus((status) => {
      if (sessionStoppedRef.current || generation !== startupGateRef.current.generation) return;
      setRealtimeStatus(status);
      if (status.errorCode) void returnToLogin({ code: status.errorCode });
    });
    const unsubscribeSnapshot = api.onRealtimeSnapshot((snapshot) => {
      if (sessionStoppedRef.current || generation !== startupGateRef.current.generation) return;
      updateServerClock(snapshot.matchmaking.serverNow);
      applyRealtimeSnapshot(snapshot);
    });
    const unsubscribeEvent = api.onRealtimeEvent((event) => {
      if (sessionStoppedRef.current || generation !== startupGateRef.current.generation) return;
      updateServerClock(event.serverNow);
      realtimeEventHandlerRef.current(event);
    });
    const unsubscribeAccount = api.onAccountUpdated((nextAccount) => {
      setAccount((current) => (current ? nextAccount : current));
    });
    void refreshFriendsList();

    return () => {
      unsubscribeStatus();
      unsubscribeSnapshot();
      unsubscribeEvent();
      unsubscribeAccount();
    };
  }, [account]);

  useEffect(() => {
    if (!account || !hasVisibleMatchResult || !matchResultMatchId) return;
    let cancelled = false;
    const visibleMatchId = matchResultMatchId;
    const viewedAccountId = matchResultBackView === "match-history" ? matchHistoryPlayer?.accountId : undefined;

    function refreshVisibleMatchResult() {
      void api.getMatchHistoryResult(visibleMatchId, viewedAccountId)
        .then((result) => {
          if (!cancelled) {
            setMatchResult(result);
          }
        })
        .catch(() => undefined);
    }

    refreshVisibleMatchResult();
    const unsubscribeProfiles = api.onProfilesUpdated(refreshVisibleMatchResult);

    return () => {
      cancelled = true;
      unsubscribeProfiles();
    };
  }, [account, hasVisibleMatchResult, matchResultBackView, matchResultMatchId, matchHistoryPlayer?.accountId]);

  function returnToLogin(error: unknown): Promise<void> {
    if (returnToLoginPromise.current) return returnToLoginPromise.current;
    if (sessionStoppedRef.current) return Promise.resolve();
    sessionStoppedRef.current = true;
    const gate = startupGateRef.current;
    setGate({ ...gate, generation: gate.generation + 1,
      ...((gate.state !== "update_required" && gate.code !== "maintenance_blocked") ? { state: "connection_failed" as const,
        code: error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "service_unavailable" } : {}) });
    invalidateMatchHistoryRequest();
    invalidateMatchHistoryResultRequest();
    setAccount(null);
    setFriends(emptyFriends);
    setParty(null);
    setMatchmaking(emptyMatchmaking);
    pendingMatchRoomViewIdRef.current = null;
    setMatchResult(null);
    setMatchResultMatchId(null);
    setMatchResultPlayerSteam64(undefined);
    setMatchResultBackView("home");
    setMatchHistory(null);
    setMatchHistoryPlayer(null);
    setRankmeStanding(null);
    setPasswordModalOpen(false);
    setSettingsModalOpen(false);
    setBusyPartyInvitationId(null);
    setMatchmakingFeedbackPending(false);
    loginOwnerGeneration.current = null;
    setLoginPending(false);
    setLoading(false);
    setActiveView("login");
    const pending = Promise.resolve().then(() => api.suspendSession())
      .catch(() => { /* Local failure still converges to the login form. */ })
      .finally(() => { if (returnToLoginPromise.current === pending) returnToLoginPromise.current = null; });
    returnToLoginPromise.current = pending;
    void message.error(displayError(error, t, "errors.serviceUnavailable"));
    return pending;
  }

  async function hydrateRealtimeState() {
    const generation = startupGateRef.current.generation;
    try {
      await api.refreshRealtimeSnapshot();
    } catch (error) {
      if (generation === startupGateRef.current.generation) await returnToLogin(error);
    }
  }

  function applyRealtimeSnapshot(snapshot: PlayerRealtimeSnapshotDto) {
    const snapshotStreamId = snapshot.matchmaking.streamId;
    const snapshotIsSameStream = Boolean(
      snapshotStreamId
      && realtimeStreamIdRef.current === snapshotStreamId,
    );
    const snapshotIsStaleSameStream = Boolean(
      snapshotIsSameStream
      && snapshot.matchmaking.baseSeq < latestRealtimeEventSeqRef.current,
    );
    if (snapshotIsStaleSameStream) return;
    realtimeSnapshotGenerationRef.current += 1;
    realtimeStreamIdRef.current = snapshotStreamId;
    resetRealtimeSequence(snapshot.matchmaking.baseSeq);
    setFriends((current) => mergeFriendListSnapshot(current, snapshot.friends, resolvedFriendRequestIds.current));
    setParty((current) => mergePartySnapshot(current, snapshot.matchmaking.party));
    const snapshotActiveRoom = getActiveMatchRoom(snapshot.matchmaking);
    // Read accepted authority before React commits the corresponding state updates.
    matchmakingActiveRef.current = Boolean(snapshotActiveRoom
      || (snapshot.matchmaking.party?.lockedMatchId && snapshot.matchmaking.party.matchmakingPendingAt));
    if (snapshotActiveRoom) {
      pendingMatchRoomViewIdRef.current = snapshotActiveRoom.id;
    } else if (activeMatchRoomIdRef.current) {
      pendingMatchRoomViewIdRef.current = null;
      invalidateMatchHistoryRequest();
      setActiveView("home");
    }
    setMatchmaking((current) => {
      const nextMatchmaking = mergeMatchmakingSnapshotState(
        current,
        snapshot.matchmaking,
        snapshot.matchmaking.baseSeq,
        snapshotIsSameStream ? "request" : "realtime-sync",
      );
      const nextParty = mergePartySnapshot(current.party, snapshot.matchmaking.party);
      return {
        ...nextMatchmaking,
        party: nextParty,
        partyInvitations: mergePartyInvitationsSnapshot(
          current.partyInvitations,
          snapshot.matchmaking.partyInvitations,
          resolvedPartyInvitationIds.current,
        ),
      };
    });
  }

  function primeMatchFoundSound() {
    if (!matchSoundEnabledRef.current) return;
    try {
      const audio = matchFoundAudioRef.current ?? new Audio(matchFoundSoundUrl);
      matchFoundAudioRef.current = audio;
      audio.preload = "auto";
      audio.volume = 1;
      audio.load();
      const muted = audio.muted;
      audio.muted = true;
      void audio.play()
        .then(() => {
          audio.pause();
          audio.currentTime = 0;
        })
        .finally(() => {
          audio.muted = muted;
        });
    } catch {
      // Notification sound is best-effort and must not block matchmaking.
    }
  }

  function playMatchFoundSound(matchId: string) {
    if (!matchSoundEnabledRef.current || playedMatchSoundRoomIds.current.has(matchId) || pendingMatchSoundRoomIds.current.has(matchId)) return;
    pendingMatchSoundRoomIds.current.add(matchId);
    try {
      const audio = matchFoundAudioRef.current ?? new Audio(matchFoundSoundUrl);
      matchFoundAudioRef.current = audio;
      audio.pause();
      audio.currentTime = 0;
      audio.muted = false;
      audio.volume = 1;
      void audio.play()
        .then(() => {
          playedMatchSoundRoomIds.current.add(matchId);
        })
        .catch(() => undefined)
        .finally(() => {
          pendingMatchSoundRoomIds.current.delete(matchId);
        });
    } catch {
      pendingMatchSoundRoomIds.current.delete(matchId);
      // Notification sound is best-effort and must not block match state updates.
    }
  }

  function updateCurrentRoom(
    matchId: string,
    updater: (room: PlayerLiveMatchStateDto) => PlayerLiveMatchStateDto,
  ) {
    setMatchmaking((current) => {
      const sourceRoom = current.room?.id === matchId ? current.room : current.rooms.find((room) => room.id === matchId);
      if (!sourceRoom) return current;
      const nextRoom = mergeRoomSteamProfileData(sourceRoom, mergeReadyRoomProgress(sourceRoom, updater(sourceRoom)));
      if (isTerminalMatchPhase(sourceRoom.phase) && !isTerminalMatchPhase(nextRoom.phase)) {
        return current;
      }
      if (isMatchPhaseRegression(sourceRoom.phase, nextRoom.phase)) {
        return current;
      }
      const baseRooms = current.rooms.length > 0 ? current.rooms : current.room ? [current.room] : [];
      const nextRooms = baseRooms.some((room) => room.id === matchId)
        ? baseRooms.map((room) => (room.id === matchId ? nextRoom : room))
        : [...baseRooms, nextRoom];
      const nextCurrentRoom = current.room?.id === matchId || !current.room ? nextRoom : current.room;
      return {
        ...current,
        room: nextCurrentRoom,
        rooms: nextRooms,
      };
    });
  }

  function applyRealtimeEvent(event: PlayerRealtimeEvent) {
    rememberRealtimeSequence(event.seq);
    switch (event.type) {
      case "presence_updated":
        setFriends((current) => applyPresenceUpdate(current, event.accountId, event.online, event.lastSeenAt));
        return;
      case "game_presence_updated":
        setFriends((current) => applyGamePresenceUpdate(current, event.accountId, event.inGame));
        return;
      case "friend_request_received":
        resolvedFriendRequestIds.current.delete(event.request.id);
        setFriends((current) => {
          const nextIncoming = event.request.toAccountId === account?.id
            ? upsertIncomingRequest(current.incomingRequests, event.request)
            : current.incomingRequests;
          const nextOutgoing = event.request.fromAccountId === account?.id
            ? upsertOutgoingRequest(current.outgoingRequests, event.request)
            : current.outgoingRequests;
          return {
            ...current,
            incomingRequests: nextIncoming,
            outgoingRequests: nextOutgoing,
          };
        });
        if (event.request.toAccountId === account?.id) {
          void message.info({
            key: `friend-request-${event.request.id}`,
            content: t("player.invite.received", { name: event.request.displayName }),
          });
        }
        return;
      case "friend_request_resolved":
        resolvedFriendRequestIds.current.add(event.request.id);
        setFriends((current) => ({
          ...current,
          incomingRequests: current.incomingRequests.filter((request) => request.id !== event.request.id),
          outgoingRequests: current.outgoingRequests.filter((request) => request.id !== event.request.id),
        }));
        if (
          event.request.status === "accepted"
          && (event.request.fromAccountId === account?.id || event.request.toAccountId === account?.id)
        ) {
          void refreshFriendsList();
        }
        return;
      case "friend_list_refresh":
        if (event.accountId === account?.id) {
          void refreshFriendsList();
        }
        return;
      case "party_updated":
        setParty((current) => {
          const nextParty = event.party ? mergePartySnapshot(current, event.party) : null;
          notifyPartyMembershipChange(current, nextParty, account?.id, account, friends, t, acceptedInviteJoinMessageAccountIds.current);
          return nextParty;
        });
        setMatchmaking((current) => ({
          ...current,
          party: event.party ? mergePartySnapshot(current.party, event.party) : null,
        }));
        return;
      case "party_invite_received":
        if (event.invitation.toAccountId === account?.id) {
          resolvedPartyInvitationIds.current.delete(event.invitation.id);
          setMatchmaking((current) => ({
            ...current,
            partyInvitations: upsertPartyInvitation(current.partyInvitations, event.invitation),
          }));
        }
        return;
      case "party_invite_resolved":
        resolvedPartyInvitationIds.current.add(event.invitation.id);
        clearPartyInviteAutoIgnoreTimeout(event.invitation.id);
        setMatchmaking((current) => ({
          ...current,
          partyInvitations: removePartyInvitation(current.partyInvitations, event.invitation.id),
        }));
        if (event.invitation.fromAccountId === account?.id) {
          const invitee = event.invitation.toDisplayName;
          if (event.invitation.status === "accepted") {
            acceptedInviteJoinMessageAccountIds.current.add(event.invitation.toAccountId);
            void message.success(t("player.party.inviteeAccepted", { name: invitee }));
          } else if (event.invitation.status === "declined") {
            void message.info(t("player.party.inviteeDeclined", { name: invitee }));
          } else if (event.invitation.status === "timed_out") {
            void message.info(t("player.party.inviteeTimedOut", { name: invitee }));
          }
        }
        if (
          event.invitation.status === "accepted"
          && (event.invitation.fromAccountId === account?.id || event.invitation.toAccountId === account?.id)
        ) {
          void hydrateRealtimeState();
        }
        return;
      case "queue_updated":
        setMatchmaking((current) => ({
          ...current,
          queue: event.queue,
        }));
        return;
      case "matchmaking_occupancy_updated":
        setMatchmaking((current) => ({
          ...current,
          occupancy: event.occupancy,
        }));
        return;
      case "ready_check_started":
      case "ready_check_updated":
        updateCurrentRoom(event.matchId, (room) => ({
          ...room,
          phase: "ready",
          readyDeadlineAt: event.deadlineAt,
          readyStartsAt: event.startsAt ?? room.readyStartsAt,
          ready: event.ready,
          humanAccountIds: event.humanParticipants.flatMap((participant) => (participant.accountId ? [participant.accountId] : [])),
        }));
        return;
      case "match_room_created":
        playMatchFoundSound(event.matchId);
        setMatchmaking((current) => {
          const currentRoom = current.room?.id === event.matchId
            ? current.room
            : current.rooms.find((room) => room.id === event.matchId);
          if (currentRoom && isTerminalMatchPhase(currentRoom.phase) && !isTerminalMatchPhase(event.room.phase)) {
            return current;
          }
          if (currentRoom && isMatchPhaseRegression(currentRoom.phase, event.room.phase)) {
            return current;
          }
          const nextRooms = upsertRoom(current.rooms, event.room);
          const nextCurrentRoom = !isTerminalMatchPhase(event.room.phase)
            ? event.room
            : current.room?.id === event.matchId || !current.room ? event.room : current.room;
          return {
            ...current,
            room: nextCurrentRoom,
            rooms: nextRooms,
          };
        });
        if (!isTerminalMatchPhase(event.room.phase)) {
          invalidateMatchHistoryRequest();
          setActiveView("match-room");
        }
        return;
      case "match_room_updated":
        setMatchmaking((current) => {
          const currentRoom = current.room?.id === event.matchId
            ? current.room
            : current.rooms.find((room) => room.id === event.matchId);
          if (currentRoom && isTerminalMatchPhase(currentRoom.phase) && !isTerminalMatchPhase(event.room.phase)) {
            return current;
          }
          if (currentRoom && isMatchPhaseRegression(currentRoom.phase, event.room.phase)) {
            return current;
          }
          return {
            ...current,
            room: !isTerminalMatchPhase(event.room.phase)
              ? event.room
              : current.room?.id === event.matchId || !current.room ? event.room : current.room,
            rooms: upsertRoom(current.rooms, event.room),
          };
        });
        if (!isTerminalMatchPhase(event.room.phase)) {
          invalidateMatchHistoryRequest();
          setActiveView("match-room");
        }
        return;
      case "server_preparing":
        updateCurrentRoom(event.matchId, (room) => ({
          ...room,
          phase: "server_prepare",
        }));
        return;
      case "connect_ready":
        updateCurrentRoom(event.matchId, (room) => ({
          ...room,
          phase: "connect",
          connect: event.connect,
        }));
        return;
      case "match_live":
        updateCurrentRoom(event.matchId, (room) => ({
          ...room,
          phase: "live",
        }));
        return;
      case "match_completed":
        updateCurrentRoom(event.matchId, (room) => ({
          ...room,
          phase: "completed",
        }));
        if (activeMatchRoomIdRef.current !== event.matchId) return;
        invalidateMatchHistoryRequest();
        invalidateMatchHistoryResultRequest();
        if (event.result) {
          setMatchResult(event.result);
          setMatchResultMatchId(event.matchId);
          setMatchResultPlayerSteam64(account?.steam64);
          setMatchResultBackView("home");
          void refreshRankmeStanding();
          void message.success(t("common.status.matchCompleted"));
          setActiveView("match-result");
          return;
        }
        setMatchResult(null);
        setMatchResultMatchId(null);
        setMatchResultPlayerSteam64(undefined);
        setMatchResultBackView("home");
        void refreshRankmeStanding();
        void message.success(t("common.status.matchCompleted"));
        setActiveView("home");
        return;
      case "match_failed":
        void hydrateRealtimeState();
        if (party?.lockedMatchId === event.matchId && party.matchmakingPendingAt) {
          void message.error(t("errors.matchFailed"));
          setMatchmakingFeedbackPending(false);
        }
        updateCurrentRoom(event.matchId, (room) => ({
          ...room,
          phase: "failed",
        }));
        if (activeMatchRoomIdRef.current !== event.matchId) return;
        invalidateMatchHistoryRequest();
        invalidateMatchHistoryResultRequest();
        setMatchResult(null);
        setMatchResultMatchId(null);
        setMatchResultPlayerSteam64(undefined);
        setMatchResultBackView("home");
        if (event.readyDeclinedByDisplayName) {
          void message.info(t("player.party.inviteeDeclined", { name: event.readyDeclinedByDisplayName }));
        } else {
          void message.error(t("errors.matchFailed"));
        }
        setActiveView("home");
        return;
    }
  }

  function upsertIncomingRequest(currentRequests: PlayerFriendListDto["incomingRequests"], request: PlayerFriendListDto["incomingRequests"][number]) {
    const nextRequests = currentRequests.filter((item) => item.id !== request.id);
    nextRequests.unshift(request);
    return nextRequests;
  }

  function upsertOutgoingRequest(currentRequests: PlayerFriendListDto["outgoingRequests"], request: PlayerFriendListDto["outgoingRequests"][number]) {
    const nextRequests = currentRequests.filter((item) => item.id !== request.id);
    nextRequests.unshift(request);
    return nextRequests;
  }

  function upsertPartyInvitation(currentInvitations: PlayerPartyInvitationDto[], invitation: PlayerPartyInvitationDto) {
    const nextInvitations = currentInvitations.filter((item) => item.id !== invitation.id);
    nextInvitations.unshift(invitation);
    return nextInvitations;
  }

  function removePartyInvitation(currentInvitations: PlayerPartyInvitationDto[], invitationId: string) {
    return currentInvitations.filter((invitation) => invitation.id !== invitationId);
  }

  function clearPartyInviteAutoIgnoreTimeout(invitationId: string) {
    const timeout = partyInviteAutoIgnoreTimeouts.current.get(invitationId);
    if (timeout === undefined) return;
    window.clearTimeout(timeout);
    partyInviteAutoIgnoreTimeouts.current.delete(invitationId);
  }

  async function ignorePartyInvite(invitationId: string) {
    setBusyPartyInvitationId(invitationId);
    try {
      await api.ignorePartyInvite(invitationId);
    } catch {
    } finally {
      resolvedPartyInvitationIds.current.add(invitationId);
      clearPartyInviteAutoIgnoreTimeout(invitationId);
      setMatchmaking((current) => ({
        ...current,
        partyInvitations: removePartyInvitation(current.partyInvitations, invitationId),
      }));
      setBusyPartyInvitationId(null);
    }
  }

  function applyPresenceUpdate(currentFriends: PlayerFriendListDto, accountId: string, online: boolean, lastSeenAt?: string): PlayerFriendListDto {
    return updateFriendPresenceEntries(currentFriends, accountId, (entry) => ({
      ...entry,
      online,
      lastSeenAt: online ? undefined : lastSeenAt ?? entry.lastSeenAt,
    }));
  }

  function applyGamePresenceUpdate(currentFriends: PlayerFriendListDto, accountId: string, inGame: boolean): PlayerFriendListDto {
    return updateFriendPresenceEntries(currentFriends, accountId, (entry) => ({ ...entry, inGame }));
  }

  async function refreshFriendsList() {
    if (!account) return;
    try {
      const nextFriends = await api.listFriends();
      setFriends((current) => mergeFriendListSnapshot(current, nextFriends, resolvedFriendRequestIds.current));
    } catch {
      // Keep the current list after a refresh failure and wait for the next snapshot or event.
    }
  }

  async function refreshRankmeStanding() {
    try {
      setRankmeStanding(await api.getRankmeStanding());
    } catch {
      setRankmeStanding(null);
    }
  }

  async function loadMatchHistory(player: MatchHistoryPlayer | null = null, page = 1, season?: MatchHistorySeasonQuery) {
    const requestId = ++matchHistoryRequestIdRef.current;
    setMatchHistoryLoading(true);
    try {
      const nextHistory = await api.listMatchHistory(player?.accountId, page, season);
      if (requestId !== matchHistoryRequestIdRef.current) return;
      setMatchHistory(nextHistory);
      if (!player) setRankmeStanding(nextHistory.rankmeStanding);
    } catch (error) {
      if (requestId !== matchHistoryRequestIdRef.current) return;
      message.error(displayError(error, t, "errors.matchHistoryLoadFailed"));
    } finally {
      if (requestId === matchHistoryRequestIdRef.current) setMatchHistoryLoading(false);
    }
  }

  async function openMatchHistory() {
    invalidateMatchHistoryResultRequest();
    setMatchResult(null);
    setMatchResultMatchId(null);
    setMatchResultPlayerSteam64(undefined);
    setMatchHistoryPlayer(null);
    setMatchHistory(null);
    matchHistoryScrollTopRef.current = 0;
    setActiveView("match-history");
    await loadMatchHistory(null, 1, "current");
  }

  async function openFriendMatchHistory(friend: PlayerFriendDto) {
    const player = friendMatchHistoryPlayer(friend);
    invalidateMatchHistoryResultRequest();
    setMatchResult(null);
    setMatchResultMatchId(null);
    setMatchResultPlayerSteam64(undefined);
    setMatchHistoryPlayer(player);
    setMatchHistory(null);
    matchHistoryScrollTopRef.current = 0;
    setActiveView("match-history");
    await loadMatchHistory(player, 1, "current");
  }

  async function openMatchHistoryResult(matchId: string) {
    const requestId = ++matchHistoryResultRequestIdRef.current;
    const viewedAccountId = matchHistoryPlayer?.accountId;
    const viewedSteam64 = matchHistoryPlayer?.steam64 ?? account?.steam64;
    setMatchResult(null);
    setMatchResultMatchId(matchId);
    setMatchResultPlayerSteam64(viewedSteam64);
    setMatchResultBackView("match-history");
    setActiveView("match-result");
    try {
      const result = await api.getMatchHistoryResult(matchId, viewedAccountId);
      if (requestId !== matchHistoryResultRequestIdRef.current) return;
      setMatchResult(result);
    } catch (error) {
      if (requestId !== matchHistoryResultRequestIdRef.current) return;
      setMatchResult(null);
      setMatchResultMatchId(null);
      setMatchResultPlayerSteam64(undefined);
      setActiveView("match-history");
      message.error(displayError(error, t, "errors.matchDetailsLoadFailed"));
    }
  }

  async function restoreSession(startupDeadline?: number, preserveOnFailure = false, expectedAddress = baseUrl): Promise<"restored" | "anonymous" | "retry"> {
    invalidateMatchHistoryResultRequest();
    const generation = startupGateRef.current.generation;
    try {
      const saved = await loadSavedLogin();
      if (generation !== startupGateRef.current.generation) return "retry";
      if (saved?.baseUrl && saved.baseUrl !== expectedAddress) {
        setActiveView("login");
        return "anonymous";
      }
      const startupTimeoutMs = startupDeadline === undefined ? undefined : remainingStartupMs(startupDeadline);
      if (startupTimeoutMs !== undefined && startupTimeoutMs <= 0) {
        setActiveView("login");
        return "anonymous";
      }
      if (startupTimeoutMs !== undefined && startupTimeoutMs > 0) {
        setLoadingMessageKey("common.state.connectingServer");
      }
      const restored = startupTimeoutMs === undefined
        ? await window.playerApi.restoreSession()
        : await window.playerApi.restoreSession(startupTimeoutMs);
      if (generation !== startupGateRef.current.generation) return "retry";
      if (!restored || restored.baseUrl !== expectedAddress) {
        setMatchResult(null);
        setMatchResultMatchId(null);
        setMatchResultPlayerSteam64(undefined);
        setMatchHistory(null);
        setMatchHistoryPlayer(null);
        setRankmeStanding(null);
        setActiveView("login");
        return "anonymous";
      }
      setServerAddress(restored.baseUrl);
      resolvedFriendRequestIds.current.clear();
      resolvedPartyInvitationIds.current.clear();
      acceptedInviteJoinMessageAccountIds.current.clear();
      sessionStoppedRef.current = false;
      setAccount(restored.account);
      setFriends(emptyFriends);
      resetRealtimeSequence(restored.matchmaking.baseSeq);
      setParty(restored.matchmaking.party ?? null);
      setMatchmaking(restored.matchmaking);
      setMatchResult(null);
      setMatchResultMatchId(null);
      setMatchResultPlayerSteam64(undefined);
      setMatchResultBackView("home");
      setMatchHistoryPlayer(null);
      setRealtimeStatus(emptyRealtimeStatus);
      setActiveView(viewFromSession(restored.account, restored.matchmaking));
      void hydrateRealtimeState();
      void refreshRankmeStanding();
      return "restored";
    } catch (error) {
      if (generation !== startupGateRef.current.generation) return "retry";
      if (blockStartup(error)) return "retry";
      if (preserveOnFailure) {
        setLoadingMessageKey("common.state.connectingServer");
        return "retry";
      }
      message.error(displayError(error, t, "errors.sessionRestoreFailed"));
      setMatchResult(null);
      setMatchResultMatchId(null);
      setMatchResultPlayerSteam64(undefined);
      setMatchHistory(null);
      setMatchHistoryPlayer(null);
      setRankmeStanding(null);
      setActiveView("login");
      return "anonymous";
    }
  }

  function setServerAddress(address: string): void {
    setBaseUrl(address);
    loginForm.setFieldsValue({ baseUrl: address });
  }

  async function loadSavedLogin() {
    const generation = startupGateRef.current.generation;
    const saved = await api.loadSavedLogin();
    if (generation !== startupGateRef.current.generation) return saved;
    setSavedLogin(saved);
    if (saved?.password) setCurrentPassword(saved.password);
    return saved;
  }

  async function login(values: LoginValues) {
    if (loginOwnerGeneration.current !== null) return;
    invalidateMatchHistoryResultRequest();
    setLoginPending(true);
    setServerAddress(values.baseUrl);
    const generation = startupGateRef.current.generation + 1;
    loginOwnerGeneration.current = generation;
    setGate({ state: "checking_update", generation });
    try {
      if (returnToLoginPromise.current) await returnToLoginPromise.current;
      if (generation !== startupGateRef.current.generation) return;
      sessionStoppedRef.current = false;
      if (!await prepareConnection(values.baseUrl, generation) || generation !== startupGateRef.current.generation) return;
      setCurrentPassword(values.password);
      setSavedLogin({ baseUrl: values.baseUrl, username: values.username, password: values.password });
      const authenticated = await window.playerApi.login(values.baseUrl, values.username, values.password);
      if (generation !== startupGateRef.current.generation) return;
      sessionStoppedRef.current = false;
      setAccount(authenticated.account);
      resolvedFriendRequestIds.current.clear();
      resolvedPartyInvitationIds.current.clear();
      acceptedInviteJoinMessageAccountIds.current.clear();
      setFriends(emptyFriends);
      resetRealtimeSequence(authenticated.matchmaking.baseSeq);
      setParty(authenticated.matchmaking.party ?? null);
      setMatchmaking(authenticated.matchmaking);
      setMatchResult(null);
      setMatchResultMatchId(null);
      setMatchResultPlayerSteam64(undefined);
      setMatchResultBackView("home");
      setMatchHistory(null);
      setMatchHistoryPlayer(null);
      setRankmeStanding(null);
      setRealtimeStatus(emptyRealtimeStatus);
      if (authenticated.account.mustChangePassword) {
        setActiveView("change-password");
        return;
      }
      setActiveView(viewFromSession(authenticated.account, authenticated.matchmaking));
      void hydrateRealtimeState();
      void refreshRankmeStanding();
    } catch (error) {
      if (generation !== startupGateRef.current.generation) return;
      if (!blockStartup(error)) await returnToLogin(error);
    } finally {
      if (loginOwnerGeneration.current === generation) {
        loginOwnerGeneration.current = null;
        setLoginPending(false);
      }
    }
  }

  async function changePassword(values: PasswordChangeValues, options: { refreshSession: boolean } = { refreshSession: true }) {
    if (changePasswordPending) return;
    if (values.newPassword !== values.confirmPassword) {
      message.error(t("player.auth.confirmPasswordMismatch"));
      return;
    }
    setChangePasswordPending(true);
    try {
      await window.playerApi.changePassword(values.currentPassword, values.newPassword);
      setCurrentPassword(values.newPassword);
      setSavedLogin((current) => current ? { ...current, password: values.newPassword } : current);
      if (options.refreshSession) {
        const restored = await window.playerApi.restoreSession();
        if (!restored) {
          setMatchResult(null);
          setMatchResultMatchId(null);
          setMatchResultPlayerSteam64(undefined);
          setMatchHistory(null);
          setMatchHistoryPlayer(null);
          setRankmeStanding(null);
          setActiveView("login");
          return;
        }
        setAccount(restored.account);
        resolvedFriendRequestIds.current.clear();
        resolvedPartyInvitationIds.current.clear();
        acceptedInviteJoinMessageAccountIds.current.clear();
        setFriends(emptyFriends);
        resetRealtimeSequence(restored.matchmaking.baseSeq);
        setParty(restored.matchmaking.party ?? null);
        setMatchmaking(restored.matchmaking);
        setMatchResult(null);
        setMatchResultMatchId(null);
        setMatchResultPlayerSteam64(undefined);
        setMatchResultBackView("home");
        setMatchHistoryPlayer(null);
        setRealtimeStatus(emptyRealtimeStatus);
        setActiveView(viewFromSession(restored.account, restored.matchmaking));
        void hydrateRealtimeState();
        void refreshRankmeStanding();
      } else {
        setPasswordModalOpen(false);
      }
      message.success(t("player.auth.passwordUpdated"));
    } catch (error) {
      message.error(displayError(error, t, "errors.passwordChangeFailed"));
    } finally {
      setChangePasswordPending(false);
    }
  }

  async function logout() {
    invalidateMatchHistoryRequest();
    invalidateMatchHistoryResultRequest();
    try {
      await window.playerApi.logout();
    } finally {
      invalidateMatchHistoryRequest();
      setAccount(null);
      resolvedFriendRequestIds.current.clear();
      resolvedPartyInvitationIds.current.clear();
      acceptedInviteJoinMessageAccountIds.current.clear();
      setFriends(emptyFriends);
      setParty(null);
      setMatchmaking(emptyMatchmaking);
      latestRealtimeEventSeqRef.current = 0;
      pendingMatchRoomViewIdRef.current = null;
      setMatchResult(null);
      setMatchResultMatchId(null);
      setMatchResultPlayerSteam64(undefined);
      setMatchHistory(null);
      setMatchHistoryPlayer(null);
      setMatchResultBackView("home");
      setRankmeStanding(null);
      setRealtimeStatus(emptyRealtimeStatus);
      setCurrentPassword("");
      setSettingsModalOpen(false);
      setPasswordModalOpen(false);
      setActiveView("login");
    }
  }

  function setGate(event: StartupGateContext): void {
    startupGateRef.current = reduceStartupGate(startupGateRef.current, event);
    setStartupGate(startupGateRef.current);
  }

  function blockStartup(error: unknown): boolean {
    if (!error || typeof error !== "object" || !("code" in error) ||
        (error.code !== "client_update_required" && error.code !== "client_version_invalid")) return false;
    const requiredClientVersion = "requiredClientVersion" in error && typeof error.requiredClientVersion === "string" ? error.requiredClientVersion : "";
    const available = startupGateRef.current.availableVersion;
    const unavailable = isSemver(requiredClientVersion) && available && isSemver(available) && compareSemver(available, requiredClientVersion) < 0;
    setGate({ state: isSemver(requiredClientVersion) ? "update_required" : "connection_failed",
      generation: startupGateRef.current.generation + 1, currentVersion, requiredClientVersion, code: unavailable ? "update_unavailable" : error.code });
    void returnToLogin(error);
    return true;
  }

  async function checkStartupAdmission(address: string, generation: number): Promise<boolean> {
    setGate({ state: "checking_admission", generation });
    setLoadingMessageKey("common.state.connectingServer");
    try {
      const result = await api.checkCompatibility(address, STARTUP_CONNECTION_BUDGET_MS);
      if (generation !== startupGateRef.current.generation) return false;
      if (!isSemver(result.requiredClientVersion)) throw new Error("Invalid compatibility response");
      setGate({ state: "ready", generation, requiredClientVersion: result.requiredClientVersion, code: undefined });
      return true;
    } catch (error) {
      if (generation !== startupGateRef.current.generation) return false;
      if (!blockStartup(error)) {
        setGate({ state: "connection_failed", generation, code: "service_unavailable" });
        await returnToLogin(error);
      }
      return false;
    }
  }

  async function prepareConnection(address: string, generation: number): Promise<boolean> {
    const previousMaintenance = await api.getMaintenanceResult();
    if (generation !== startupGateRef.current.generation) return false;
    if (previousMaintenance && (previousMaintenance.status !== "passed" || previousMaintenance.error)) {
      setRecoveryReport(previousMaintenance);
      setGate({ state: "connection_failed", generation, code: "maintenance_blocked" });
      await returnToLogin({ code: "maintenance_blocked" });
      return false;
    }
    const installing = await checkStartupUpdate(performance.now() + STARTUP_CONNECTION_BUDGET_MS);
    if (generation !== startupGateRef.current.generation) return false;
    if (installing) {
      setGate({ state: "installing", generation });
      setLoading(true);
      return false;
    }
    return checkStartupAdmission(address, generation);
  }

  async function initializeStartup(retry = false, address?: string) {
    if (startupRunning.current || (!retry && startupInitializationStarted)) return;
    startupInitializationStarted = true;
    startupRunning.current = true;
    const generation = startupGateRef.current.generation + 1;
    startupOwnerGeneration.current = generation;
    setGate({ state: "checking_update", generation, availableVersion: undefined, code: undefined });
    setLoading(true);
    try {
      const previousMaintenance = await api.getMaintenanceResult();
      if (generation !== startupGateRef.current.generation) return;
      if (previousMaintenance && (previousMaintenance.status !== "passed" || previousMaintenance.error)) {
        setRecoveryReport(previousMaintenance);
        setGate({ state: "connection_failed", generation, code: "maintenance_blocked" });
        await returnToLogin({ code: "maintenance_blocked" });
        return;
      }
      if (previousMaintenance?.status === "passed") void message.success(t("player.integrity.restartPassed"));
      const saved = await loadSavedLogin();
      if (generation !== startupGateRef.current.generation) return;
      const firstStartup = !loginFormInitialized.current;
      const selectedAddress = address ?? (firstStartup ? saved?.baseUrl : undefined) ?? baseUrl;
      if (firstStartup) {
        loginForm.setFieldsValue({ username: saved?.username, password: saved?.password });
        loginFormInitialized.current = true;
      }
      setServerAddress(selectedAddress);
      const actualVersion = await api.getVersion();
      if (generation !== startupGateRef.current.generation) return;
      setCurrentVersion(actualVersion);
      const installing = await checkStartupUpdate(performance.now() + STARTUP_CONNECTION_BUDGET_MS);
      if (generation !== startupGateRef.current.generation) return;
      if (installing) { setGate({ state: "installing", generation }); return; }
      if (!await checkStartupAdmission(selectedAddress, generation) || generation !== startupGateRef.current.generation) return;
      const startupDeadline = performance.now() + STARTUP_CONNECTION_BUDGET_MS;
      let restoreOutcome = saved?.baseUrl && saved.baseUrl !== selectedAddress ? "anonymous" : await restoreSession(startupDeadline, true, selectedAddress);
      while (restoreOutcome === "retry" && generation === startupGateRef.current.generation && remainingStartupMs(startupDeadline) > 0) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, Math.min(SESSION_RESTORE_RETRY_DELAY_MS, remainingStartupMs(startupDeadline))));
        if (generation !== startupGateRef.current.generation) return;
        restoreOutcome = await restoreSession(startupDeadline, true, selectedAddress);
      }
      if (generation !== startupGateRef.current.generation) return;
      if (restoreOutcome === "retry") {
        await returnToLogin({ code: "service_unavailable" });
        return;
      }
      if (restoreOutcome !== "restored") setActiveView("login");
      setLoading(false);
    } catch (error) {
      if (generation === startupGateRef.current.generation && !blockStartup(error)) {
        setGate({ state: "connection_failed", generation, code: "service_unavailable" });
        await returnToLogin(error);
      }
    } finally {
      if (startupOwnerGeneration.current === generation) {
        startupRunning.current = false;
        startupOwnerGeneration.current = null;
      }
    }
  }

  async function checkStartupUpdate(startupDeadline: number): Promise<boolean> {
    const generation = startupGateRef.current.generation;
    for (let attempt = 0; attempt < STARTUP_UPDATE_MAX_ATTEMPTS; attempt += 1) {
      const timeoutMs = remainingStartupMs(startupDeadline);
      if (timeoutMs <= 0) return false;
      setLoadingMessageKey("common.state.checkingUpdates");
      try {
        const result = await window.playerApi.checkUpdate(timeoutMs) as UpdateCheckResult;
        if (generation !== startupGateRef.current.generation) return false;
        setGate({ ...startupGateRef.current, availableVersion: isSemver(result.latestVersion) ? result.latestVersion : undefined });
        const required = startupGateRef.current.requiredClientVersion;
        if (required && isSemver(required) && (!isSemver(result.latestVersion) || compareSemver(result.latestVersion, required) < 0)) {
          setGate({ ...startupGateRef.current, code: "update_unavailable" });
          return false;
        }

        if (!result.updateAvailable) return false;
        setLoadingMessageKey("common.state.installingUpdate");
        const installResult = await window.playerApi.installUpdate() as UpdateInstallResult;
        if (installResult.installing) return true;
        if (!installResult.updateAvailable) return false;
      } catch {}

      if (attempt + 1 >= STARTUP_UPDATE_MAX_ATTEMPTS) return false;
      const retryDelayMs = Math.min(STARTUP_UPDATE_RETRY_DELAY_MS, remainingStartupMs(startupDeadline));
      if (retryDelayMs <= 0) return false;
      await new Promise<void>((resolve) => window.setTimeout(resolve, retryDelayMs));
    }

    return false;
  }

  async function searchFriends(query: string) {
    return api.searchFriends(query);
  }

  async function sendFriendRequest(accountId: string) {
    const request = await api.sendFriendRequest(accountId);
    setFriends((current) => ({
      ...current,
      outgoingRequests: upsertOutgoingRequest(current.outgoingRequests, request),
    }));
  }

  async function acceptFriendRequest(requestId: string) {
    try {
      const nextFriends = await api.acceptFriendRequest(requestId);
      resolvedFriendRequestIds.current.add(requestId);
      setFriends(nextFriends);
      void message.success(t("common.actions.accept"));
      void refreshFriendsList();
    } catch (error) {
      void message.error(displayError(error, t, "errors.friendRequestAcceptFailed"));
    }
  }

  async function declineFriendRequest(requestId: string) {
    await api.declineFriendRequest(requestId);
    resolvedFriendRequestIds.current.add(requestId);
    setFriends((current) => ({
      ...current,
      incomingRequests: current.incomingRequests.filter((request) => request.id !== requestId),
    }));
  }

  async function removeFriend(friendshipId: string) {
    try {
      await api.removeFriend(friendshipId);
      setFriends((current) => ({
        ...current,
        friends: current.friends.filter((friend) => friend.friendshipId !== friendshipId),
      }));
      void message.success(t("common.actions.delete"));
      void refreshFriendsList();
    } catch (error) {
      void message.error(displayError(error, t, "errors.friendRemoveFailed"));
    }
  }

  async function createParty() {
    const generation = startupGateRef.current.generation;
    const nextParty = await api.createParty();
    if (generation !== startupGateRef.current.generation || sessionStoppedRef.current) return false;
    updateServerClock(nextParty.serverNow);
    setParty(nextParty);
    setMatchmaking((current) => ({
      ...current,
      party: nextParty,
    }));
    return true;
  }

  async function inviteToParty(accountId: string) {
    if (hasActiveMatch) return;
    const targetAccountId = accountId.trim();
    if (!targetAccountId) return;
    if (!party && !await createParty()) return;
    const invitation = await api.inviteToParty(targetAccountId);
    updateServerClock(invitation.serverNow);
    void message.success(t("player.party.inviteSent"));
  }

  async function acceptPartyInvite(invitationId: string) {
    setBusyPartyInvitationId(invitationId);
    try {
      const nextParty = await api.acceptPartyInvite(invitationId);
      updateServerClock(nextParty.serverNow);
      resolvedPartyInvitationIds.current.add(invitationId);
      clearPartyInviteAutoIgnoreTimeout(invitationId);
      setParty(nextParty);
      setMatchmaking((current) => ({
        ...current,
        party: nextParty,
        partyInvitations: removePartyInvitation(current.partyInvitations, invitationId),
      }));
      void message.success(t("player.party.joined"));
    } finally {
      setBusyPartyInvitationId(null);
    }
  }

  async function declinePartyInvite(invitationId: string) {
    setBusyPartyInvitationId(invitationId);
    try {
      await api.declinePartyInvite(invitationId);
      resolvedPartyInvitationIds.current.add(invitationId);
      clearPartyInviteAutoIgnoreTimeout(invitationId);
      setMatchmaking((current) => ({
        ...current,
        partyInvitations: removePartyInvitation(current.partyInvitations, invitationId),
      }));
      void message.info(t("player.party.inviteDeclined"));
    } finally {
      setBusyPartyInvitationId(null);
    }
  }

  async function leaveParty() {
    if (!party || hasActiveMatch) return;
    try {
      await api.leaveParty();
      setParty(null);
      setMatchmaking((current) => ({
        ...current,
        party: null,
      }));
      void message.success(t("player.party.left"));
    } catch (error) {
      void message.error(displayError(error, t, "errors.partyLeaveFailed"));
    }
  }



  async function startMatchmakingFromHome(options?: { dev?: boolean }) {
    if (!canUseMatchmaking || hasActiveMatch || matchmakingFeedbackPending) return;
    if (party && party.ownerAccountId !== account?.id) return;
    const generation = startupGateRef.current.generation;
    primeMatchFoundSound();
    setMatchmakingFeedbackPending(true);
    try {
      if (!party && !await createParty()) return;
      if (generation !== startupGateRef.current.generation) return;
      const pendingParty = await api.beginPartyMatchmaking(options);
      if (generation !== startupGateRef.current.generation) return;
      updateServerClock(pendingParty.serverNow);
      await hydrateRealtimeState();
    } catch (error) {
      if (generation !== startupGateRef.current.generation || blockStartup(error)) return;
      await hydrateRealtimeState();
      if (generation === startupGateRef.current.generation && !sessionStoppedRef.current && !matchmakingActiveRef.current) {
        void message.error(displayError(error, t, "errors.matchmakingStartFailed"));
      }
    } finally {
      if (generation === startupGateRef.current.generation) setMatchmakingFeedbackPending(false);
    }
  }

  async function handleReadyResponse(action: "accept" | "decline", matchId: string): Promise<void> {
    const generation = startupGateRef.current.generation;
    try {
      const result = action === "accept" ? await api.acceptReady(matchId) : await api.declineReady(matchId);
      if (generation !== startupGateRef.current.generation) return;
      updateServerClock(result.serverNow);
    } catch (error) {
      if (generation !== startupGateRef.current.generation) return;
      if (blockStartup(error)) return;
    }
    if (generation === startupGateRef.current.generation) await hydrateRealtimeState();
  }

  async function copyText(text: string) {
    await api.copyText(text);
    message.success(t("common.actions.copy"));
  }

  function backFromMatchHistory() {
    invalidateMatchHistoryRequest();
    setActiveView(activeMatchRoom ? "match-room" : "home");
  }

  function backFromMatchResult() {
    invalidateMatchHistoryResultRequest();
    const backView = matchResultBackView;
    setMatchResult(null);
    setMatchResultMatchId(null);
    setMatchResultPlayerSteam64(undefined);
    setActiveView(backView);
  }

  function renderAuthenticatedView() {
    if (activeView === "match-history") {
      return (
        <MatchHistoryPage
          history={matchHistory}
          loading={matchHistoryLoading}
          scrollTopRef={matchHistoryScrollTopRef}
          onBackHome={backFromMatchHistory}
          onOpenMatch={(matchId) => void openMatchHistoryResult(matchId)}
          onPageChange={(page) => void loadMatchHistory(matchHistoryPlayer, page, matchHistory?.season?.selected)}
          onSeasonChange={(season) => void loadMatchHistory(matchHistoryPlayer, 1, season)}
        />
      );
    }
    if (activeView === "match-result") {
      if (!matchResult) {
        return (
          <div className="match-result-page">
            <section className="match-result-content match-result-loading-content">
              <Button
                className="match-result-back-button"
                icon={<ArrowLeftOutlined />}
                onClick={backFromMatchResult}
              />
              <div className="match-result-loading-state">
                <Spin size="large" />
                <span>{t("player.match.loadingDetails")}</span>
              </div>
            </section>
          </div>
        );
      }
      return <MatchResultPage result={matchResult} selfSteam64={matchResultPlayerSteam64} onBackHome={backFromMatchResult} />;
    }
    if (activeView === "match-room") {
      return null;
    }
    return (
      <HomePage
        account={account}
        rankmeStanding={rankmeStanding}
        friends={friends}
        party={visibleHomeParty}
        matchmakingPending={matchmakingFeedbackPending || Boolean(syncedMatchmakingPendingAt)}
        matchmakingPendingStartedAt={syncedMatchmakingPendingAt}
        matchmakingOccupancyActiveCount={matchmaking.occupancy.activeCount}
        nowMs={syncedNowMs}
        devModeEnabled={devModeEnabled}
        onDevModeChange={setDevModeEnabled}
        onInviteFriend={!hasActiveMatch ? inviteToParty : undefined}
        onLeaveParty={party && !hasActiveMatch ? leaveParty : undefined}
        onStartMatchmaking={
          canUseMatchmaking && !hasActiveMatch && (!party || party.ownerAccountId === account?.id)
            ? startMatchmakingFromHome
            : undefined
        }
      />
    );
  }

  function renderAppContent(): ReactElement {
    if (loading) {
      return (
        <div className="player-loading-screen">
          <div className="player-loading-content">
            <Spin size="large" /><span>{t(loadingMessageKey)}</span>
          </div>
        </div>
      );
    }

    if (activeView === "login") {
      return (
        <div className="player-shell player-shell--auth">
          <Form
            className="player-login-form"
            form={loginForm}
            layout="vertical"
            initialValues={{
              baseUrl,
              username: savedLogin?.username,
              password: savedLogin?.password,
            }}
            onFinish={(values) => void login(values)}
          >
            {startupGate.state === "update_required" || startupGate.state === "connection_failed" ? (
              <p className="player-copy">{startupGate.state === "update_required"
                ? t(startupGate.code === "update_unavailable" ? "player.startup.updateUnavailable" : "player.startup.updateRequired")
                : displayError({ code: startupGate.code }, t, "errors.serviceUnavailable")}</p>
            ) : null}
            <Form.Item label={t("common.labels.serverAddress")} name="baseUrl" rules={[{ required: true, message: t("common.labels.serverAddress") }]}>
              <Input disabled={loginPending} onChange={(event) => setServerAddress(event.target.value)} />
            </Form.Item>
            <Form.Item label={t("common.labels.username")} name="username" rules={[{ required: true, message: t("common.labels.username") }]}>
              <Input />
            </Form.Item>
            <Form.Item label={t("common.labels.password")} name="password" rules={[{ required: true, message: t("common.labels.password") }]}>
              <Input.Password />
            </Form.Item>
            <Button type="primary" htmlType="submit" block loading={loginPending} disabled={loginPending}>
              {t("common.actions.login")}
            </Button>
          </Form>
        </div>
      );
    }

    if (activeView === "change-password") {
      return (
        <div className="player-shell player-shell--auth">
          <Card className="player-card">
            <div className="player-header">
              <div className="player-kicker">{t("player.auth.security")}</div>
              <h2 className="player-title">{t("player.auth.changeInitialPassword")}</h2>
              <p className="player-copy">{t("player.auth.mustChangePassword")}</p>
            </div>
            <Form
              layout="vertical"
              initialValues={{ currentPassword }}
              onFinish={(values) => void changePassword(values)}
            >
              <Form.Item label={t("common.labels.currentPassword")} name="currentPassword" rules={[{ required: true, message: t("common.labels.currentPassword") }]}>
                <Input.Password />
              </Form.Item>
              <Form.Item label={t("common.labels.newPassword")} name="newPassword" rules={[{ required: true, message: t("common.labels.newPassword") }]}>
                <Input.Password />
              </Form.Item>
              <Form.Item
                dependencies={["newPassword"]}
                label={t("common.labels.confirmPassword")}
                name="confirmPassword"
                rules={[
                  { required: true, message: t("common.labels.confirmPassword") },
                  ({ getFieldValue }) => ({
                    validator(_, value) {
                      if (!value || getFieldValue("newPassword") === value) return Promise.resolve();
                      return Promise.reject(new Error(t("player.auth.confirmPasswordMismatch")));
                    },
                  }),
                ]}
              >
                <Input.Password />
              </Form.Item>
              <Button
                type="primary"
                htmlType="submit"
                block
                loading={changePasswordPending}
                disabled={changePasswordPending}
              >
                {t("common.actions.saveAndEnter")}
              </Button>
            </Form>
          </Card>
        </div>
      );
    }

    return (
      <div className="player-shell player-shell--app">
        <div className={`player-app-frame${friendsExpanded ? "" : " player-app-frame--collapsed"}`}>
          <div className="player-app-profile">
            <div className="player-app-brand">
              <SteamAvatar className="player-app-avatar" avatarUrl={headerAccount?.steamAvatarUrl} />
              <div className="player-app-brand-copy">
                <div className="player-kicker">{t("player.window.title")}</div>
                <div className="player-app-name-line">
                  <strong>{accountLabel}</strong>
                  <span className="player-rankme-score">{formatRankmeScore(headerRankmeStanding?.score)}</span>
                  <RankmeBadges standing={headerRankmeStanding} />
                </div>
              </div>
            </div>
          </div>

          <div className="player-app-chrome">
            <div className="player-app-meta">
              <span className="player-status-pill player-status-pill--server">
                {baseUrl}
              </span>
              <span className={`player-status-pill player-status-pill--${realtimeStatus.connection}`}>
                {realtimeConnectionLabel(realtimeStatus.connection, t)}
              </span>
              <Button
                className={`player-app-settings-button player-app-history-button${viewingMatchHistory ? " player-app-history-button--active" : ""}`}
                icon={<HistoryChartIcon />}
                type="text"
                onClick={() => void openMatchHistory()}
              />
              <Button
                className="player-app-settings-button"
                icon={<SettingsToolIcon />}
                type="text"
                onClick={() => setSettingsModalOpen(true)}
              />
            </div>
          </div>

          <div className={`player-app-layout${friendsExpanded ? "" : " player-app-layout--collapsed"}`}>
            <main className="player-app-main" style={{ position: "relative" }}>
              {renderAuthenticatedView()}
              {matchFlowRoom ? (
                <div className={`player-match-flow-host${activeView === "match-room" ? " is-active" : ""}`} inert={activeView !== "match-room"}>
                  <MatchRoomPage key={matchFlowRoom.id} account={account} room={matchFlowRoom} nowMs={syncedNowMs}
                    active={activeView === "match-room"}
                    onAcceptReady={() => handleReadyResponse("accept", matchFlowRoom.id)} onDeclineReady={() => handleReadyResponse("decline", matchFlowRoom.id)} onCopyText={(text) => copyText(text)} />
                </div>
              ) : null}
            </main>
            <aside
              className="player-app-sidebar"
              onMouseEnter={() => setFriendsExpanded(true)}
              onMouseLeave={() => setFriendsExpanded(false)}
            >
              <FriendsPanel
                expanded={friendsExpanded}
                accountId={account?.id ?? ""}
                account={account}
                friends={friends}
                onSearchFriends={searchFriends}
                onReenrichFriends={(results) => api.reenrichFriends(results)}
                onProfilesUpdated={(listener) => api.onProfilesUpdated(listener)}
                onSendFriendRequest={sendFriendRequest}
                onAcceptFriendRequest={acceptFriendRequest}
                onDeclineFriendRequest={declineFriendRequest}
                onViewMatchHistory={openFriendMatchHistory}
                onRemoveFriend={removeFriend}
              />
            </aside>
          </div>
          <PartyInviteToasts
            invitations={matchmaking.partyInvitations}
            account={account}
            friends={friends}
            busyInvitationId={busyPartyInvitationId}
            nowMs={syncedNowMs}
            onAccept={acceptPartyInvite}
            onDecline={declinePartyInvite}
            onIgnore={ignorePartyInvite}
          />
          <Modal
            centered
            footer={null}
            open={passwordModalOpen}
            title={t("common.actions.changePassword")}
            onCancel={() => setPasswordModalOpen(false)}
          >
            <Form
              layout="vertical"
              initialValues={{ currentPassword }}
              onFinish={(values) => void changePassword(values, { refreshSession: false })}
            >
              <Form.Item label={t("common.labels.currentPassword")} name="currentPassword" rules={[{ required: true, message: t("common.labels.currentPassword") }]}>
                <Input.Password />
              </Form.Item>
              <Form.Item label={t("common.labels.newPassword")} name="newPassword" rules={[{ required: true, message: t("common.labels.newPassword") }]}>
                <Input.Password />
              </Form.Item>
              <Form.Item
                dependencies={["newPassword"]}
                label={t("common.labels.confirmPassword")}
                name="confirmPassword"
                rules={[
                  { required: true, message: t("common.labels.confirmPassword") },
                  ({ getFieldValue }) => ({
                    validator(_, value) {
                      if (!value || getFieldValue("newPassword") === value) return Promise.resolve();
                      return Promise.reject(new Error(t("player.auth.confirmPasswordMismatch")));
                    },
                  }),
                ]}
              >
                <Input.Password />
              </Form.Item>
              <Button type="primary" htmlType="submit" block loading={changePasswordPending} disabled={changePasswordPending}>
                {t("common.actions.saveNewPassword")}
              </Button>
            </Form>
          </Modal>
          <Modal
            centered
            footer={null}
            open={settingsModalOpen}
            title={t("player.settings.title")}
            onCancel={() => setSettingsModalOpen(false)}
          >
            <div className="player-settings">
              <Tabs
                items={[
                  {
                    key: "general",
                    label: t("player.settings.general"),
                    children: (
                      <div className="player-settings-pane">
                        <label className="player-settings-row">
                          <span>{t("player.settings.language")}</span>
                          <LanguageSelector
                            disabled={languageSaving}
                            onChange={(value) => void handleLanguageChange(value)}
                          />
                        </label>
                        <label className="player-settings-row">
                          <span>{t("player.settings.matchSound")}</span>
                          <Switch
                            checked={matchSoundEnabled}
                            checkedChildren={t("player.settings.toggleOn")}
                            unCheckedChildren={t("player.settings.toggleOff")}
                            onChange={setMatchSoundEnabled}
                            size="small"
                          />
                        </label>
                        <div className="player-settings-actions">
                          <Button
                            onClick={() => {
                              setSettingsModalOpen(false);
                              setPasswordModalOpen(true);
                            }}
                          >
                            {t("player.settings.changePassword")}
                          </Button>
                          <Button onClick={() => void logout()}>
                            {t("player.settings.logOut")}
                          </Button>
                        </div>
                      </div>
                    ),
                  },
                  {
                    key: "about",
                    label: t("player.settings.about"),
                    children: (
                      <div className="player-settings-pane">
                        <div className="player-settings-update">
                          {recoveryReport ? (
                            <div className="player-integrity-result">
                              <div>{t(
                                recoveryReport.status === "passed" && recoveryReport.error === "maintenance_cleanup_pending"
                                  ? "player.integrity.repairCleanupPending"
                                  : recoveryReport.error === "maintenance_cleanup_pending" || recoveryReport.status === "passed"
                                    ? "player.integrity.cleanupPending"
                                    : "player.integrity.restartFailed",
                              )}</div>
                              <div>{t(`player.integrity.stage.${recoveryReport.stage}`)}</div>
                              {recoveryReport.error ? <div>{displayError({ code: recoveryReport.error }, t, "player.integrity.retry")}</div> : null}
                            </div>
                          ) : null}
                          <Button loading={integrityPending} disabled={integrityPending || maintenanceFeedback?.status === "installing"}
                            onClick={() => void handleIntegrityCheck()}>
                            {t("player.integrity.verify")}
                          </Button>
                          {integrityPending && maintenanceFeedback?.status !== "installing" && integrityProgress?.stage !== "verifying" ? (
                            <Button onClick={() => void api.cancelIntegrity()}>{t("player.integrity.cancel")}</Button>
                          ) : null}
                          {integrityPending ? (
                            <div>
                              <div>{t(`player.integrity.stage.${integrityProgress?.stage ?? "checking"}`)}</div>
                              <div>{t("player.integrity.progress", { checked: integrityProgress?.checkedFiles ?? 0,
                                total: integrityProgress?.totalFiles ?? 0 })}</div>
                              {integrityProgress?.stage === "downloading" ? (
                                <div>{t("player.integrity.bytes", {
                                  downloaded: integrityProgress.downloadedBytes.toLocaleString(),
                                  total: integrityProgress.totalDownloadBytes.toLocaleString(),
                                })}</div>
                              ) : null}
                            </div>
                          ) : null}
                          {maintenanceFeedback ? (
                            <div className="player-integrity-result">
                              <div>{t(`player.integrity.result.${maintenanceFeedback.status}`)}</div>
                              {maintenanceFeedback.status === "failed" || maintenanceFeedback.status === "cancelled" ? (
                                maintenanceFeedback.error ? (
                                  <div>{displayError({ code: maintenanceFeedback.error }, t, "player.integrity.retry")}</div>
                                ) : null
                              ) : null}
                            </div>
                          ) : null}
                          {integrityReport ? (
                            <div className="player-integrity-result">
                              <div>{integrityReport.status === "issues" && integrityReport.action === "update"
                                ? t("player.integrity.updateAvailable", { version: integrityReport.version,
                                  files: integrityReport.changedFiles, bytes: integrityReport.changedBytes.toLocaleString() })
                                : integrityReport.status === "issues" && integrityReport.action === "repair"
                                  ? t("player.integrity.repairAvailable", { files: integrityReport.changedFiles,
                                    bytes: integrityReport.changedBytes.toLocaleString() })
                                  : t(`player.integrity.${integrityReport.status}`)}</div>
                              {integrityReport.error ? (
                                <div>{displayError({ code: integrityReport.error }, t, "player.integrity.retry")}</div>
                              ) : null}
                              {integrityReport.status === "issues" && integrityReport.action !== "none" ? (
                                <Button disabled={integrityPending || maintenanceFeedback?.status === "installing"}
                                  onClick={() => void handleRepairIntegrity()}>
                                  {t(integrityReport.action === "update" ? "player.integrity.updateAndRepair" : "player.integrity.repair")}
                                </Button>
                              ) : null}
                              {integrityReport.issues.length ? (
                                <ul>{integrityReport.issues.map((issue) => <li key={issue.path}>{issue.path}: {
                                  integrityReport.action === "update" ? t("player.integrity.targetDifference")
                                    : t(`player.integrity.${issue.kind}`)
                                }</li>)}</ul>
                              ) : null}
                            </div>
                          ) : null}
                          <div className="player-settings-version">{t("player.settings.currentVersion", { version: currentVersion || t("common.state.loading") })}</div>
                        </div>
                      </div>
                    ),
                  },
                ]}
              />
            </div>
          </Modal>
        </div>
      </div>
    );
  }

  return (
    <>
      <WindowChrome appLayout={!loading && activeView !== "login" && activeView !== "change-password"} friendsExpanded={friendsExpanded} />
      {renderAppContent()}
    </>
  );
}
