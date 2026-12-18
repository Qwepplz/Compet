import type { DatabaseSync } from "node:sqlite";
import {
  createSqliteMaintenanceBackup, pruneSqliteMaintenanceBackups, removeDatabaseFiles,
  verifySqliteMaintenanceBackup, withDatabaseTransaction,
} from "./competDatabase.js";
import { readSqliteDataVersion } from "./sqliteMaintenance.js";

export type RetentionKey = { kind: "receipt" | "dev"; id: string };

export type RetentionCounts = { receipts: number; dev: number };

export type RetentionIssue = "invalid_match_plan" | "dev_with_participants" | "failed_receipt_with_completed_match";

export interface RetentionPage {
  keys: RetentionKey[];
  lastId: string | null;
  scanned: number;
  devWithParticipants: string[];
}

const sources = {
  receipt: { table: "player_match_policy_receipts", id: "match_id" },
  dev: { table: "matches", id: "id" },
} as const;
const hasParticipants = "EXISTS (SELECT 1 FROM match_participants WHERE match_id = matches.id)";

export function readRetentionPage(
  db: DatabaseSync, kind: RetentionKey["kind"], after: string | null, limit: number, through?: string,
): RetentionPage {
  const { table, id } = sources[kind];
  const predicates: string[] = [];
  const parameters: Array<string | number> = [];
  if (after !== null) { predicates.push(id + " > ?"); parameters.push(after); }
  if (through !== undefined) { predicates.push(id + " <= ?"); parameters.push(through); }
  const where = predicates.length ? " WHERE " + predicates.join(" AND ") : "";
  const columns = kind === "receipt" ? "match_id AS id"
    : `id, CASE WHEN ${hasParticipants} THEN plan_json END AS indexed_plan`;
  const rows = db.prepare(`SELECT ${columns} FROM ${table}` + where + ` ORDER BY ${id} LIMIT ?`).all(...parameters, limit);
  const keys: RetentionKey[] = [];
  const devWithParticipants: string[] = [];
  for (const row of rows) {
    const key = row.id as string;
    if (row.indexed_plan == null) keys.push({ kind, id: key });
    else if (typeof row.indexed_plan === "string" && parseMatchPlan(row.indexed_plan)?.dev === true) {
      devWithParticipants.push(key);
    }
  }
  return { keys, lastId: (rows.at(-1)?.id as string | undefined) ?? null, scanned: rows.length, devWithParticipants };
}

export function readRetentionUpperBound(db: DatabaseSync, kind: RetentionKey["kind"]): string | null {
  const { table, id } = sources[kind];
  return (db.prepare(`SELECT ${id} AS id FROM ${table} ORDER BY ${id} DESC LIMIT 1`).get()?.id as string | undefined) ?? null;
}

export function deleteRetentionBatch(
  db: DatabaseSync,
  keys: readonly RetentionKey[],
  protectedIds: ReadonlySet<string>,
  reportIssue?: (key: RetentionKey, reason: RetentionIssue) => void,
): RetentionCounts {
  const issues: Array<[RetentionKey, RetentionIssue]> = [];
  const apply = () => {
    const readMatch = db.prepare(`SELECT plan_json,
      EXISTS (SELECT 1 FROM match_participants WHERE match_id = matches.id) AS has_participants
      FROM matches WHERE id = ?`);
    const readReceipt = db.prepare("SELECT outcome FROM player_match_policy_receipts WHERE match_id = ?");
    const deleteReceipt = db.prepare("DELETE FROM player_match_policy_receipts WHERE match_id = ?");
    const deleteMatch = db.prepare("DELETE FROM matches WHERE id = ?");
    const counts: RetentionCounts = { receipts: 0, dev: 0 };
    for (const key of keys) {
      if (protectedIds.has(key.id)) continue;
      const match = readMatch.get(key.id);
      const receipt = readReceipt.get(key.id);
      if (match && receipt?.outcome === "failed") {
        issues.push([key, "failed_receipt_with_completed_match"]);
        continue;
      }

      if (key.kind === "receipt") {
        counts.receipts += Number(deleteReceipt.run(key.id).changes);
      } else if (match) {
        const plan = parseMatchPlan(match.plan_json as string);
        if (plan?.id !== key.id || (plan.dev !== undefined && typeof plan.dev !== "boolean")) {
          issues.push([key, "invalid_match_plan"]);
        } else if (plan.dev === true) {
          if (match.has_participants) issues.push([key, "dev_with_participants"]);
          else counts.dev += Number(deleteMatch.run(key.id).changes);
        }
      }
    }
    return counts;
  };

  let committing = false;
  let counts: RetentionCounts;
  try {
    counts = withDatabaseTransaction(db, () => {
      const result = apply();
      committing = true;
      return result;
    });
  } catch (error) {
    if (db.isTransaction || (committing && ![5, 6].includes(sqlitePrimaryCode(error)))) {
      throw new MatchRetentionDatabaseError("Match retention transaction state could not be confirmed", { cause: error });
    }
    throw error;
  }
  for (const [key, reason] of issues) reportIssue?.(key, reason);
  return counts;
}

function parseMatchPlan(json: string): Record<string, unknown> | undefined {
  try {
    const plan: unknown = JSON.parse(json);
    if (plan && typeof plan === "object" && !Array.isArray(plan)) return plan as Record<string, unknown>;
  } catch { return undefined; }
}

interface RetentionBackupOperations {
  create: typeof createSqliteMaintenanceBackup;
  verify: typeof verifySqliteMaintenanceBackup;
  prune: typeof pruneSqliteMaintenanceBackups;
}

export function createMatchRetentionBackupGate(
  db: DatabaseSync, backupDir: string,
  operations: RetentionBackupOperations = {
    create: createSqliteMaintenanceBackup,
    verify: verifySqliteMaintenanceBackup,
    prune: pruneSqliteMaintenanceBackups,
  },
): () => Promise<void> {
  const historical = readRetentionUpperBound(db, "receipt") !== null
    || !!db.prepare(`SELECT 1 FROM matches WHERE NOT ${hasParticipants} LIMIT 1`).get();
  let running: Promise<void> | undefined;
  let invalidBackup: string | undefined;
  let verified = false;
  let rotated = false;
  const discardUnverified = async () => {
    if (!invalidBackup) return;
    await removeDatabaseFiles(invalidBackup);
    invalidBackup = undefined;
  };

  async function ensure(): Promise<void> {
    await discardUnverified();
    if (!verified) {
      const before = readSqliteDataVersion(db);
      invalidBackup = await operations.create(db, backupDir, path => { invalidBackup = path; });
      try {
        try { operations.verify(invalidBackup); }
        catch (error) { throw new Error("Match retention backup verification failed", { cause: error }); }
        if (readSqliteDataVersion(db) !== before) throw new Error("SQLite data changed during match retention backup");
      } catch (error) {
        try { await discardUnverified(); }
        catch (cleanupError) { throw new AggregateError([error, cleanupError], "Match retention backup cleanup failed"); }
        throw error;
      }
      invalidBackup = undefined;
      verified = true;
    }
    await operations.prune(backupDir);
    rotated = true;
  }

  return () => {
    if (!historical || rotated) return Promise.resolve();
    return running ??= ensure().finally(() => { running = undefined; });
  };
}

export class MatchRetentionDatabaseError extends Error {}

export function isFatalMatchRetentionError(error: unknown): boolean {
  if (error instanceof MatchRetentionDatabaseError) return true;
  if (error instanceof AggregateError) return error.errors.some(isFatalMatchRetentionError);
  return [1, 11, 17, 26].includes(sqlitePrimaryCode(error));
}

function sqlitePrimaryCode(error: unknown): number {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_SQLITE_ERROR") return 0;
  return "errcode" in error ? Number(error.errcode) & 0xff : 0;
}
