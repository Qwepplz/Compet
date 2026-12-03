export const MATCH_HISTORY_SEASONS = ["S1", "S2"] as const;

export type MatchHistorySeason = (typeof MATCH_HISTORY_SEASONS)[number];
export type MatchHistorySeasonQuery = MatchHistorySeason | "current";

export const MATCH_HISTORY_SEASON_CUTOFF_MS = Date.parse("2027-01-01T00:00:00+08:00");

export function matchHistorySeasonAt(timeMs: number): MatchHistorySeason {
  return timeMs < MATCH_HISTORY_SEASON_CUTOFF_MS ? "S1" : "S2";
}
