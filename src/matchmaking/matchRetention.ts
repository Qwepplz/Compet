import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { isFatalMatchRetentionError, type RetentionCounts, type RetentionKey, type RetentionPage } from "../storage/matchRetention.js";

const PAGE_SIZE = 200;
const HOUR = 60 * 60_000;
const INTERVAL = 15 * 60_000;
const RETRY_DELAYS = [5_000, 30_000, 5 * 60_000] as const;
const KINDS = ["receipt", "dev"] as const;

export class MatchRetentionSnapshotError extends Error {}

type Timer = ReturnType<typeof setTimeout>;
export type ObserveRetentionBlock = (id: string, reason: string, terminalTime?: string) => void;

type RoundTotals = RetentionCounts & { scanned: number; protected: number; errors: number };
type Notice =
  | ({ event: "scan" } & RoundTotals)
  | { event: "blocked"; reason: string; count: number; matches?: Array<{ id: string; since: string }>; nextCheckAt: string };

export interface MatchRetentionSchedulerOptions {
  now?: () => number;
  setTimeout?: (run: () => void, delay: number) => Timer;
  clearTimeout?: (timer: Timer) => void;
  yieldTurn?: () => Promise<void>;
  ready(): boolean;
  ensureBackup(): Promise<void>;
  readUpperBound(kind: RetentionKey["kind"]): string | null;
  readPage(kind: RetentionKey["kind"], after: string | null, limit: number, through: string): RetentionPage;
  prune(id: string | undefined, observe: ObserveRetentionBlock): Promise<void>;
  sweep(keys: readonly RetentionKey[], observe: ObserveRetentionBlock): Promise<RetentionCounts>;
  report?: (notice: Notice) => void;
  onFatal(error: unknown): void;
}

interface Block {
  reason: string;
  since: number;
  terminalTimeKnown: boolean;
}

export class MatchRetentionScheduler {
  private readonly now: () => number;
  private readonly setTimer: NonNullable<MatchRetentionSchedulerOptions["setTimeout"]>;
  private readonly clearTimer: NonNullable<MatchRetentionSchedulerOptions["clearTimeout"]>;
  private readonly yieldTurn: () => Promise<void>;
  private readonly report: (notice: Notice) => void;
  private readonly pendingIds = new Set<string>();
  private readonly blocks = new Map<string, Block>();
  private readonly lastWarning = new Map<string, { at: number; offset: number }>();
  private pendingScan = true;
  private waitingForRecovery = false;
  private stopped = false;
  private failures = 0;
  private wake?: Timer;
  private periodic?: Timer;
  private nextPeriodicAt = 0;
  private active?: Promise<void>;

  constructor(private readonly options: MatchRetentionSchedulerOptions) {
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimeout ?? setTimeout;
    this.clearTimer = options.clearTimeout ?? clearTimeout;
    this.yieldTurn = options.yieldTurn ?? (() => yieldEventLoop());
    this.report = options.report ?? (notice => {
      const log = notice.event === "scan" ? console.info : console.warn;
      log("SQLite match retention " + JSON.stringify(notice));
    });
    this.waitingForRecovery = !options.ready();
    this.schedulePeriodic();
    this.scheduleWake(this.waitingForRecovery ? RETRY_DELAYS[0] : 0);
  }

  request(matchId?: string): void {
    if (this.stopped) return;
    if (matchId === undefined) this.pendingScan = true;
    else if (!this.pendingScan) this.pendingIds.add(matchId);
    if (this.pendingIds.size > PAGE_SIZE) this.pendingScan = true;
    if (this.pendingScan) this.pendingIds.clear();
    if (this.waitingForRecovery && this.options.ready()) {
      this.waitingForRecovery = false;
      this.failures = 0;
      if (this.wake !== undefined) this.clearTimer(this.wake);
      this.wake = undefined;
    }
    this.scheduleWake(0);
  }

  async close(): Promise<void> {
    this.stop();
    await this.active;
  }

  private stop(): void {
    this.stopped = true;
    if (this.wake !== undefined) this.clearTimer(this.wake);
    if (this.periodic !== undefined) this.clearTimer(this.periodic);
    this.wake = this.periodic = undefined;
    this.pendingIds.clear();
    this.blocks.clear();
    this.lastWarning.clear();
  }

  private schedulePeriodic(): void {
    this.nextPeriodicAt = this.now() + INTERVAL;
    this.periodic = this.setTimer(() => {
      this.periodic = undefined;
      if (this.stopped) return;
      this.schedulePeriodic();
      this.request();
    }, INTERVAL);
    this.periodic.unref?.();
  }

  private scheduleWake(delay: number): void {
    if (this.stopped || this.active || this.wake !== undefined || (!this.pendingScan && !this.pendingIds.size)) return;
    this.wake = this.setTimer(() => {
      this.wake = undefined;
      if (this.stopped) return;
      const targets = this.pendingScan ? undefined : [...this.pendingIds];
      this.pendingScan = false;
      this.pendingIds.clear();
      this.active = this.run(targets).finally(() => {
        this.active = undefined;
        const backoff = RETRY_DELAYS[Math.min(this.failures, RETRY_DELAYS.length) - 1];
        this.scheduleWake(backoff ?? 0);
      });
    }, delay);
    this.wake.unref?.();
  }

  private async run(targets?: string[]): Promise<void> {
    const totals: RoundTotals = { scanned: 0, protected: 0, receipts: 0, dev: 0, errors: 0 };
    const seen = new Map<string, Block>();
    const protectedIds = new Set<string>();
    const recheckedIds = new Set<string>();
    const observe: ObserveRetentionBlock = (id, reason, terminalTime) => {
      protectedIds.add(id);
      if (reason === "retained_room" && seen.has(id)) return;
      const time = Date.parse(terminalTime ?? "");
      const previous = this.blocks.get(id);
      seen.set(id, {
        reason,
        since: Number.isFinite(time) ? time : previous?.since ?? this.now(),
        terminalTimeKnown: Number.isFinite(time),
      });
      if (reason === "dependency_read_failed" || reason === "settlement_read_failed") totals.errors++;
    };

    const processPage = async (keys: readonly RetentionKey[], scanned = keys.length) => {
      if (this.stopped || !scanned) return;
      totals.scanned += scanned;
      if (keys.length) {
        try {
          const counts = await this.options.sweep(keys, observe);
          totals.receipts += counts.receipts;
          totals.dev += counts.dev;
          for (const key of keys) recheckedIds.add(key.id);
        } catch (error) {
          if (error instanceof MatchRetentionSnapshotError || isFatalMatchRetentionError(error)) throw error;
          totals.errors++;
        }
      }
      await this.yieldTurn();
    };

    let globalReason: string | undefined;
    let stage = "backup_unavailable";
    try {
      if (!this.options.ready()) {
        this.waitingForRecovery = true;
        globalReason = "startup_recovery";
        totals.errors++;
      } else {
        this.waitingForRecovery = false;
        await this.options.ensureBackup();
        stage = "scan_unavailable";
        if (this.stopped) return;
        if (targets) {
          const keys = targets.flatMap(id => KINDS.map(kind => ({ kind, id })));
          for (const id of targets) {
            if (this.stopped) return;
            await this.options.prune(id, observe);
          }
          for (let offset = 0; offset < keys.length; offset += PAGE_SIZE) {
            await processPage(keys.slice(offset, offset + PAGE_SIZE));
          }
        } else {
          const lanes = KINDS.map(kind => ({ kind, last: null as string | null, through: this.options.readUpperBound(kind) }));
          await this.options.prune(undefined, observe);
          while (!this.stopped && lanes.some(lane => lane.through !== null)) {
            for (const lane of lanes) {
              if (this.stopped || lane.through === null) continue;
              const page = this.options.readPage(lane.kind, lane.last, PAGE_SIZE, lane.through);
              if (page.lastId === null || page.lastId === lane.through) lane.through = null;
              lane.last = page.lastId;
              for (const id of page.devWithParticipants) observe(id, "dev_with_participants");
              await processPage(page.keys, page.scanned);
            }
          }
        }
      }
    } catch (error) {
      if (this.stopped) return;
      if (isFatalMatchRetentionError(error)) {
        this.stop();
        this.options.onFatal(error);
        return;
      }
      totals.errors++;
      globalReason = error instanceof MatchRetentionSnapshotError ? "room_snapshot_unavailable" : stage;
    }
    if (this.stopped) return;
    if (totals.errors) {
      this.pendingScan = true;
      this.pendingIds.clear();
      this.failures = Math.min(this.failures + 1, RETRY_DELAYS.length);
    } else {
      this.failures = 0;
      if (targets) for (const id of targets) this.blocks.delete(id);
      else this.blocks.clear();
    }
    for (const id of recheckedIds) if (!seen.has(id)) this.blocks.delete(id);
    for (const [id, block] of seen) this.blocks.set(id, block);
    totals.protected = protectedIds.size;
    this.report({ event: "scan", ...totals });
    this.reportBlocks(globalReason, totals.errors);
  }

  private reportBlocks(globalReason: string | undefined, errors: number): void {
    const now = this.now();
    const next = this.failures ? now + RETRY_DELAYS[this.failures - 1]!
      : this.pendingScan || this.pendingIds.size ? now : this.nextPeriodicAt;
    const nextCheckAt = new Date(next).toISOString();
    const byReason = new Map<string, Array<{ id: string; since: string }>>();
    for (const [id, block] of this.blocks) {
      const immediate = block.reason !== "retained_room"
        && (!block.terminalTimeKnown || /invalid|conflict|read_failed|orphaned|authority_missing/.test(block.reason));
      if (!immediate && now - block.since < 24 * HOUR) continue;
      const matches = byReason.get(block.reason) ?? [];
      matches.push({ id, since: new Date(block.since).toISOString() });
      byReason.set(block.reason, matches);
    }
    if (globalReason || errors) byReason.set(globalReason ?? "batch_retry", []);
    for (const [reason, matches] of byReason) {
      const previous = this.lastWarning.get(reason);
      if (previous && now - previous.at < HOUR) continue;
      const offset = (previous?.offset ?? 0) % (matches.length || 1);
      const rotating = matches.slice(offset, offset + 12);
      this.lastWarning.set(reason, { at: now, offset: offset + rotating.length });
      this.report({ event: "blocked", reason, count: matches.length || errors, matches: rotating, nextCheckAt });
    }
    for (const [reason, warning] of this.lastWarning) {
      if (!byReason.has(reason) && now - warning.at >= HOUR) this.lastWarning.delete(reason);
    }
  }
}
