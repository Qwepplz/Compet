import { ArrowLeftOutlined, CheckOutlined, DownOutlined } from "@ant-design/icons";
import { Button, Dropdown, Pagination, Spin } from "antd";
import { useLayoutEffect, useRef, type CSSProperties, type RefObject } from "react";
import type { PlayerMatchHistoryDto, PlayerMatchHistoryEntryDto } from "../../../shared/types.js";
import { useLanguage } from "../../../../language/react.js";
import { MATCH_HISTORY_SEASONS, type MatchHistorySeason } from "../../../../shared/matchHistorySeasons.js";
import { mapBadgeUrl } from "../mapAssets.js";

interface MatchHistoryPageProps {
  history: PlayerMatchHistoryDto | null;
  loading: boolean;
  scrollTopRef: RefObject<number>;
  onBackHome: () => void;
  onOpenMatch: (matchId: string) => void;
  onPageChange: (page: number) => void;
  onSeasonChange: (season: MatchHistorySeason) => void;
}

const MIN_RATING2_PROGRESS = 8;

export function formatRankmeScore(score: number | null | undefined): string {
  return typeof score === "number" && Number.isFinite(score) ? Math.round(score).toLocaleString("en-US") : "-";
}

function formatRankmeChange(delta: number): string {
  const rounded = Math.round(delta);
  return Math.abs(rounded).toLocaleString("en-US");
}

function RankmeTrendIcon({ delta }: { delta: number }) {
  const isGain = Math.round(delta) >= 0;
  return (
    <svg className="match-history-rankme-trend-icon" viewBox="0 0 12 14">
      <path
        d={isGain ? "M0 6l1.414 1.414L5 3.828V14h2V3.828l3.586 3.586L12 6 6 0 0 6z" : "M0 8l1.414-1.414L5 10.172V0h2v10.172l3.586-3.586L12 8l-6 6-6-6z"}
        fill="currentColor"
      />
    </svg>
  );
}

function RankmeScoreChange({ score, delta }: { score: number | null | undefined; delta: number | null | undefined }) {
  const hasDelta = typeof delta === "number" && Number.isFinite(delta);
  const roundedDelta = hasDelta ? Math.round(delta) : null;
  return (
    <div className="match-history-rankme-value">
      <span className="match-history-rankme-total">{formatRankmeScore(score)}</span>
      {roundedDelta === null ? null : (
        <span className={`match-history-rankme-trend match-history-rankme-trend--${roundedDelta >= 0 ? "gain" : "loss"}`}>
          <RankmeTrendIcon delta={roundedDelta} />
          <span>{formatRankmeChange(roundedDelta)}</span>
        </span>
      )}
    </div>
  );
}

export function formatMatchHistoryDate(
  completedAt: string,
  currentYear = new Date().getFullYear(),
): string {
  const date = new Date(completedAt);
  if (Number.isNaN(date.getTime())) return "-";

  const monthAndDay = `${date.getMonth() + 1}/${date.getDate()}`;
  const datePart = date.getFullYear() === currentYear
    ? monthAndDay
    : `${date.getFullYear()}/${monthAndDay}`;
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${datePart} ${hours}:${minutes}`;
}

function formatMapName(mapName: string): string {
  return mapName.replace(/^de_/, "").replace(/_/g, " ");
}

function formatRating(rating2: number | undefined): string {
  const displayed = displayedRating2Value(rating2);
  return displayed === null ? "-" : displayed.toFixed(2);
}

function displayedRating2Value(rating2: number | undefined): number | null {
  return typeof rating2 === "number" && Number.isFinite(rating2) ? Number(rating2.toFixed(2)) : null;
}

function rating2Tone(rating2: number | undefined): "low" | "mid" | "high" | "elite" | null {
  const displayed = displayedRating2Value(rating2);
  if (displayed === null) return null;
  if (displayed < 0.9) return "low";
  if (displayed < 1.3) return "mid";
  if (displayed < 1.8) return "high";
  return "elite";
}

function rating2Progress(rating2: number | undefined): number | null {
  const displayed = displayedRating2Value(rating2);
  if (displayed === null) return null;
  const progress = Math.min(100, Math.max(0, ((displayed - 0.55) / 1.25) * 100));
  return Math.max(MIN_RATING2_PROGRESS, progress);
}

function formatKillDeath(kills: number, deaths: number): string {
  return (kills / Math.max(1, deaths)).toFixed(2);
}

function formatAdr(damage: number, team1: number, team2: number): string {
  const rounds = team1 + team2;
  return rounds > 0 ? (damage / rounds).toFixed(1) : "-";
}

function MatchHistoryRow({
  match,
  onOpenMatch,
}: {
  match: PlayerMatchHistoryEntryDto;
  onOpenMatch: (matchId: string) => void;
}) {
  const { t } = useLanguage();
  const date = formatMatchHistoryDate(match.completedAt);
  const ratingTone = rating2Tone(match.self.rating2);
  const ratingProgress = rating2Progress(match.self.rating2);
  const selfScore = match.selfTeam === "teamA" ? match.score.team1 : match.score.team2;
  const opponentScore = match.selfTeam === "teamA" ? match.score.team2 : match.score.team1;
  const badgeUrl = mapBadgeUrl(match.mapName);
  const partySize = typeof match.partySize === "number" && Number.isInteger(match.partySize) && match.partySize >= 2 && match.partySize <= 5
    ? match.partySize
    : 0;
  return (
    <tr className={`match-history-row match-history-row--${match.selfWon ? "win" : "loss"}`} onClick={() => onOpenMatch(match.matchId)}>
      <td>
        <span>{date}</span>
      </td>
      <td>
        <div className="match-history-score">
          <span className="match-history-party-size">
            {Array.from({ length: partySize }, (_, index) => <span key={index} className="match-history-party-size-bar" />)}
          </span>
          <strong className={`match-history-result-pill match-history-result-pill--${match.selfWon ? "win" : "loss"}`}>{match.selfWon ? t("player.history.win") : t("player.history.loss")}</strong>
          <span>{selfScore}</span>
          <span>:</span>
          <span>{opponentScore}</span>
        </div>
      </td>
      <td className="match-history-rankme">
        <RankmeScoreChange score={match.self.rankmeScore} delta={match.self.rankmeScoreDelta} />
      </td>
      <td className="match-history-rating">
        <span
          className={ratingTone ? `match-result-rating-pill match-result-rating-pill--${ratingTone}` : "match-result-rating-pill"}
          style={
            ratingProgress === null
              ? undefined
              : ({ "--match-result-rating-progress": `${ratingProgress}%` } as CSSProperties)
          }
        >
          {formatRating(match.self.rating2)}
        </span>
      </td>
      <td>{match.self.kills} / {match.self.deaths} / {match.self.assists}</td>
      <td>{formatKillDeath(match.self.kills, match.self.deaths)}</td>
      <td>{formatAdr(match.self.damage, match.score.team1, match.score.team2)}</td>
      <td className="match-history-map">
        <div className="match-history-map-content">
          <span className="match-history-map-badge">
            {badgeUrl ? <img key={badgeUrl} src={badgeUrl} width={32} height={32} draggable={false} onError={(event) => {
              event.currentTarget.style.visibility = "hidden";
            }} /> : null}
          </span>
          <span className="match-history-map-name">{formatMapName(match.mapName)}</span>
        </div>
      </td>
    </tr>
  );
}

export function MatchHistoryPage({ history, loading, scrollTopRef, onBackHome, onOpenMatch, onPageChange, onSeasonChange }: MatchHistoryPageProps) {
  const { t } = useLanguage();
  const matches = loading ? [] : (history?.matches ?? []);
  const season = history?.season;
  const tableWrapRef = useRef<HTMLDivElement | null>(null);
  const seasonMenuOpenRef = useRef(false);

  useLayoutEffect(() => {
    const wrap = tableWrapRef.current;
    if (wrap) wrap.scrollTop = scrollTopRef.current;
    return () => {
      if (wrap) scrollTopRef.current = wrap.scrollTop;
    };
  }, [scrollTopRef]);

  function scrollToTop() {
    const wrap = tableWrapRef.current;
    if (wrap) wrap.scrollTop = 0;
    scrollTopRef.current = 0;
  }

  function changePage(page: number) {
    scrollToTop();
    onPageChange(page);
  }

  function changeSeason(nextSeason: MatchHistorySeason) {
    if (!seasonMenuOpenRef.current || loading || nextSeason === season?.selected) return;
    scrollToTop();
    onSeasonChange(nextSeason);
  }

  return (
    <div className="match-history-page">
      <Button className="match-history-back-button" icon={<ArrowLeftOutlined />} type="text" onClick={onBackHome} />
      <section className="match-history-panel">
        <header className="match-history-header">
          <h1>{t("player.history.title")}</h1>
          {season ? (
            <div className="match-history-season-control">
              <Dropdown
                trigger={["click"]}
                placement="bottomRight"
                getPopupContainer={(trigger) => trigger.parentElement!}
                classNames={{ root: "match-history-season-dropdown" }}
                disabled={loading}
                onOpenChange={(open) => {
                  seasonMenuOpenRef.current = open;
                }}
                menu={{
                  items: MATCH_HISTORY_SEASONS.map((value) => ({
                    key: value,
                    label: (
                      <span className="match-history-season-option">
                        <span className="match-history-season-check">
                          {value === season.selected ? <CheckOutlined /> : null}
                        </span>
                        {value}
                      </span>
                    ),
                    onClick: () => changeSeason(value),
                  })),
                  selectable: true,
                  selectedKeys: [season.selected],
                }}
              >
                <Button
                  className="match-history-season-trigger"
                  icon={<DownOutlined className="match-history-season-arrow" />}
                  iconPlacement="end"
                  disabled={loading}
                >
                  {season.selected}
                </Button>
              </Dropdown>
            </div>
          ) : null}
        </header>
        <div className="match-history-table-wrap" ref={tableWrapRef}>
          {loading ? <Spin className="match-history-loading" /> : null}
          <table className="match-history-table">
            <thead>
              <tr>
                <th>{t("common.labels.date")}</th>
                <th>{t("common.labels.score")}</th>
                <th></th>
                <th>{t("common.labels.rating")}</th>
                <th>{t("common.labels.kda")}</th>
                <th>{t("common.labels.kd")}</th>
                <th>{t("common.labels.adr")}</th>
                <th>{t("common.labels.map")}</th>
              </tr>
            </thead>
            <tbody>
              {matches.map((match) => <MatchHistoryRow key={match.matchId} match={match} onOpenMatch={onOpenMatch} />)}
              {!loading && matches.length === 0 ? (
                <tr>
                  <td className="match-history-empty" colSpan={8}>{t("player.history.empty")}</td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {history && history.total > history.pageSize ? (
          <Pagination
            current={history.page}
            pageSize={history.pageSize}
            total={history.total}
            showLessItems
            showSizeChanger={false}
            disabled={loading}
            onChange={changePage}
          />
        ) : null}
      </section>
    </div>
  );
}
