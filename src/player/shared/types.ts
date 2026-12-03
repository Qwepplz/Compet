import type {
  FriendDto,
  FriendListDto,
  FriendRequestDto,
  FriendSearchResult,
} from "../../friends/friendService.js";
import type { MatchConnectInfo } from "../../game/matchExecutor.js";
import type { PublicMatchRoomRecord, PublicPartyRecord } from "../../matchmaking/matchmakingService.js";
import type { PartyInvitationDto } from "../../matchmaking/partyInvitationTypes.js";
import type { MatchRoomReadyState, QueueEntry } from "../../matchmaking/matchmakingStore.js";
import type { MatchParticipant, MatchPlayerResult, MatchSeriesResult, MatchTeam } from "../../matchmaking/types.js";
import type { MatchHistoryEntry } from "../../records/matchHistory.js";
import type { RankmeDisplay } from "../../rankme/rankmeStandings.js";
import type { MatchHistorySeason } from "../../shared/matchHistorySeasons.js";

export type PlayerLoginIpcResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string; statusCode?: number; requiredClientVersion?: string } };

export type PlayerRealtimeConnection = "connected" | "connecting" | "disconnected";

export type PlayerFriendSearchResultDto = FriendSearchResult;
export type PlayerFriendDto = FriendDto;
export type PlayerFriendRequestDto = FriendRequestDto;
export type PlayerFriendListDto = FriendListDto;
export type PlayerPartyDto = PublicPartyRecord;
export type PlayerPartyInvitationDto = PartyInvitationDto;
export type PlayerQueueEntryDto = QueueEntry;
export type PlayerReadyStateDto = MatchRoomReadyState;
export type PlayerMatchParticipantDto = MatchParticipant;
export type PlayerMatchTeamDto = MatchTeam;
export type PlayerConnectDto = MatchConnectInfo;
export type PlayerLiveMatchStateDto = PublicMatchRoomRecord;
export type PlayerMatchResultDto = MatchSeriesResult;
export type PlayerMatchPlayerResultDto = MatchPlayerResult;
export type PlayerServerTimedDto<T> = T & { serverNow?: string };

export type PlayerMatchHistoryEntryDto = MatchHistoryEntry;

export interface PlayerMatchHistoryDto {
  rankmeStanding: RankmeDisplay | null;
  matches: PlayerMatchHistoryEntryDto[];
  page: number;
  pageSize: number;
  total: number;
  season?: { selected: MatchHistorySeason; current: MatchHistorySeason };
}

export interface PlayerRealtimeStatusDto {
  connection: PlayerRealtimeConnection;
  stale: boolean;
  errorCode?: "service_unavailable";
}

export interface PlayerMatchmakingOccupancyDto {
  activeCount: number;
}

export interface PlayerMatchmakingStateDto {
  queue: PlayerQueueEntryDto[];
  rooms: PlayerLiveMatchStateDto[];
  party: PlayerPartyDto | null;
  partyInvitations: PlayerPartyInvitationDto[];
  room: PlayerLiveMatchStateDto | null;
  occupancy: PlayerMatchmakingOccupancyDto;
  serverNow?: string;
  baseSeq: number;
  streamId?: string;
}

export interface PlayerRealtimeSnapshotDto {
  friends: PlayerFriendListDto;
  matchmaking: PlayerMatchmakingStateDto;
}

type PlayerRealtimeEventWithSeq<T> = T & { seq?: number; serverNow?: string; streamId?: string };

export type PlayerRealtimeEvent =
  | PlayerRealtimeEventWithSeq<{
      type: "presence_updated";
      accountId: string;
      online: boolean;
      connectionCount: number;
      lastSeenAt?: string;
    }>
  | PlayerRealtimeEventWithSeq<{ type: "game_presence_updated"; accountId: string; inGame: boolean }>
  | PlayerRealtimeEventWithSeq<{ type: "friend_request_received"; accountId: string; request: PlayerFriendRequestDto }>
  | PlayerRealtimeEventWithSeq<{ type: "friend_request_resolved"; accountId: string; request: PlayerFriendRequestDto }>
  | PlayerRealtimeEventWithSeq<{ type: "friend_list_refresh"; accountId: string }>
  | PlayerRealtimeEventWithSeq<{ type: "party_updated"; party: PlayerPartyDto | null }>
  | PlayerRealtimeEventWithSeq<{ type: "party_invite_received"; invitation: PlayerPartyInvitationDto }>
  | PlayerRealtimeEventWithSeq<{ type: "party_invite_resolved"; invitation: PlayerPartyInvitationDto }>
  | PlayerRealtimeEventWithSeq<{ type: "queue_updated"; queue: PlayerQueueEntryDto[] }>
  | PlayerRealtimeEventWithSeq<{ type: "matchmaking_occupancy_updated"; occupancy: PlayerMatchmakingOccupancyDto }>
  | PlayerRealtimeEventWithSeq<{
      type: "ready_check_started";
      startsAt?: string;
      matchId: string;
      roomId: string;
      deadlineAt: string;
      ready: PlayerReadyStateDto[];
      humanParticipants: PlayerMatchParticipantDto[];
    }>
  | PlayerRealtimeEventWithSeq<{
      type: "ready_check_updated";
      startsAt?: string;
      matchId: string;
      roomId: string;
      deadlineAt: string;
      ready: PlayerReadyStateDto[];
      humanParticipants: PlayerMatchParticipantDto[];
    }>
  | PlayerRealtimeEventWithSeq<{ type: "match_room_created"; matchId: string; room: PlayerLiveMatchStateDto }>
  | PlayerRealtimeEventWithSeq<{ type: "match_room_updated"; matchId: string; room: PlayerLiveMatchStateDto }>
  | PlayerRealtimeEventWithSeq<{ type: "server_preparing"; matchId: string }>
  | PlayerRealtimeEventWithSeq<{ type: "connect_ready"; matchId: string; connect: PlayerConnectDto }>
  | PlayerRealtimeEventWithSeq<{ type: "match_live"; matchId: string }>
  | PlayerRealtimeEventWithSeq<{ type: "match_completed"; matchId: string; eventId?: string; result?: MatchSeriesResult }>
  | PlayerRealtimeEventWithSeq<{
      type: "match_failed";
      matchId: string;
      eventId?: string;
      error: string;
      readyDeclinedByDisplayName?: string;
    }>;

export interface ClientVersionBlock {
  code: "client_update_required" | "client_version_invalid";
  currentVersion: string;
  requiredClientVersion: string;
}
