import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { resolveMysqlTools, type MysqlToolsInput } from "../shared/mysqlCli.js";
import {
  parseRankmeDatabaseConfig,
  type RankmeDatabaseConfig,
} from "../rankme/rankmeScoreStore.js";

const SAFE_MATCH_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export type MysqlDatabaseConfig = RankmeDatabaseConfig;

export interface MysqlBackupProcess {
  dump(database: MysqlDatabaseConfig, filePath: string, signal?: AbortSignal): Promise<void>;
  restore(database: MysqlDatabaseConfig, filePath: string): Promise<void>;
}

export interface MysqlDatabaseBackupOptions {
  backupDir: string;
  database?: MysqlDatabaseConfig;
  serverRoot?: string;
  process?: MysqlBackupProcess;
}

export class MysqlDatabaseBackup {
  constructor(private readonly options: MysqlDatabaseBackupOptions) {}

  async create(matchId: string, signal?: AbortSignal): Promise<void> {
    const filePath = mysqlBackupFilePath(this.options.backupDir, matchId);
    const temporary = `${filePath}.${randomUUID()}.partial`;
    await mkdir(path.dirname(filePath), { recursive: true });
    const database = await this.resolveDatabase();
    await this.discard(matchId);
    try {
      signal?.throwIfAborted();
      try {
        await (await this.resolveProcess()).dump(database, temporary, signal);
      } catch (error) {
        if (!signal?.aborted && isEmptyDatabaseDumpError(error, database.database)) {
          await writeFile(temporary, emptyDatabaseDump(database.database), "utf8");
        } else { throw error; }
      }
      signal?.throwIfAborted();
      await rename(temporary, filePath);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async restore(
    matchId: string,
    options: { preserveBackup?: boolean } = {},
    beforeImport?: () => Promise<boolean>,
  ): Promise<void | "deferred"> {
    const filePath = mysqlBackupFilePath(this.options.backupDir, matchId);
    if (!existsSync(filePath)) throw new Error(`mysql backup not found: ${matchId}`);
    const backupProcess = await this.resolveProcess();
    const database = await this.resolveDatabase();
    // A restore decision must cover both asynchronous prerequisites.
    if (beforeImport && !await beforeImport()) return "deferred";
    await backupProcess.restore(database, filePath);
    if (options.preserveBackup !== true) {
      await this.discard(matchId);
    }
  }

  async createdAt(matchId: string): Promise<string | undefined> {
    try {
      const info = await stat(mysqlBackupFilePath(this.options.backupDir, matchId));
      // Never use a later modification time to exempt an intervening writer.
      const earliest = Math.min(info.birthtimeMs, info.mtimeMs);
      return Number.isFinite(earliest) && earliest > 0 ? new Date(earliest).toISOString() : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async exists(matchId: string): Promise<boolean> {
    try {
      await stat(mysqlBackupFilePath(this.options.backupDir, matchId));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async discard(matchId: string): Promise<void> {
    const filePath = mysqlBackupFilePath(this.options.backupDir, matchId);
    await rm(filePath, { force: true });
    const entries = await readdir(this.options.backupDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if ((entry.startsWith(`${matchId}.sql.`) && entry.endsWith(".partial")) ||
          (entry.startsWith(`${matchId}.before-rollback.`) && (entry.endsWith(".sql") || entry.endsWith(".partial") ||
            entry.endsWith(".sql.state.json") || (entry.includes(".sql.state.json.") && entry.endsWith(".tmp"))))) {
        await rm(path.join(this.options.backupDir, entry), { force: true });
      }
    }
  }

  private async resolveDatabase(): Promise<MysqlDatabaseConfig> {
    if (this.options.database) return this.options.database;
    if (!this.options.serverRoot) throw new Error("mysql database config unavailable");

    const configPath = path.join(this.options.serverRoot, "csgo", "addons", "sourcemod", "configs", "databases.cfg");
    const database = parseRankmeDatabaseConfig(await readFile(configPath, "utf8"));
    if (!database) throw new Error("mysql database config unavailable");
    return database;
  }

  private async resolveProcess(): Promise<MysqlBackupProcess> {
    if (this.options.process) return this.options.process;
    return MysqlCliBackupProcess.create();
  }
}

export function mysqlBackupFilePath(backupDir: string, matchId: string): string {
  if (!SAFE_MATCH_ID_PATTERN.test(matchId)) throw new Error(`Unsafe match id: ${matchId}`);
  return path.join(backupDir, `${matchId}.sql`);
}

export class MysqlCliBackupProcess implements MysqlBackupProcess {
  private constructor(
    private readonly mysqlPath: string,
    private readonly mysqldumpPath: string,
  ) {}

  static async create(input: MysqlToolsInput = { platform: (process.platform + "-" + process.arch) as MysqlToolsInput["platform"] }): Promise<MysqlCliBackupProcess> {
    const tools = await resolveMysqlTools(input);
    return new MysqlCliBackupProcess(tools.mysql, tools.mysqldump);
  }

  async dump(database: MysqlDatabaseConfig, filePath: string, signal?: AbortSignal): Promise<void> {
    const child = spawn(this.mysqldumpPath, [
      "--single-transaction",
      "--no-tablespaces",
      "--quick",
      "--routines",
      "--triggers",
      "--events",
      "--add-drop-database",
      "--default-character-set=utf8mb4",
      `--host=${database.host}`,
      `--port=${database.port}`,
      `--user=${database.user}`,
      "--databases",
      database.database,
    ], {
      env: mysqlEnv(database),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });

    const results = await Promise.allSettled([
      pipeline(child.stdout, createWriteStream(filePath)),
      waitForProcess(child, "mysqldump", database.password),
    ]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  async restore(database: MysqlDatabaseConfig, filePath: string): Promise<void> {
    const child = spawn(this.mysqlPath, [
      "--skip-force",
      "--skip-reconnect",
      "--default-character-set=utf8mb4",
      `--host=${database.host}`,
      `--port=${database.port}`,
      `--user=${database.user}`,
    ], {
      env: mysqlEnv(database),
      windowsHide: true,
      stdio: ["pipe", "ignore", "pipe"],
    });

    const results = await Promise.allSettled([
      waitForProcess(child, "mysql", database.password),
      pipeline(createReadStream(filePath), child.stdin),
    ]);
    const failed = results.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
}

function mysqlEnv(database: MysqlDatabaseConfig): NodeJS.ProcessEnv {
  return { ...process.env, MYSQL_PWD: database.password };
}

function isEmptyDatabaseDumpError(error: unknown, databaseName: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (message.includes("Unknown database") && message.includes(databaseName))
    || message.includes("No tables found");
}

function emptyDatabaseDump(databaseName: string): string {
  const database = quoteMysqlIdentifier(databaseName);
  return [
    `DROP DATABASE IF EXISTS ${database};`,
    `CREATE DATABASE ${database};`,
    `USE ${database};`,
    "",
  ].join("\n");
}

function quoteMysqlIdentifier(value: string): string {
  return `\`${value.replace(/`/g, "``")}\``;
}

function waitForProcess(child: ReturnType<typeof spawn>, label: string, password: string): Promise<void> {
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < 8192) stderr += chunk.toString("utf8");
  });

  return new Promise((resolve, reject) => {
    let processError: Error | undefined;
    child.on("error", (error) => { processError = error; });
    child.on("close", (code) => {
      if (processError) { reject(processError); return; }
      if (code === 0) {
        resolve();
        return;
      }
      const detail = password ? stderr.replaceAll(password, "[redacted]") : stderr;
      reject(Object.assign(new Error(`${label} exited with code ${code}: ${detail.trim()}`), { code: "mysql_process_failed" }));
    });
  });
}
