import type { ServerConfig } from "../config/config.js";
import { assertNativeServerPlatform, type ServerLayout } from "../shared/serverPackageLayout.js";
import { installGracefulShutdown } from "./gracefulShutdown.js";
import { createRuntime } from "./runtime.js";
import { withLinuxFileLogging } from "./linuxFileLogging.js";

export async function runServer(config: ServerConfig, layout?: ServerLayout): Promise<void> {
  assertNativeServerPlatform(process.platform, process.arch);
  if (process.platform === "linux" && layout?.platform === "linux-x64") {
    return withLinuxFileLogging({ dataDir: config.dataDir, installRoot: layout.installRoot }, () => runServerRuntime(config, layout));
  }
  return runServerRuntime(config, layout);
}

async function runServerRuntime(config: ServerConfig, layout?: ServerLayout): Promise<void> {
  const runtime = await createRuntime(config, layout);
  let shutdown: ReturnType<typeof installGracefulShutdown> | undefined;
  let shutdownRequested = false;
  let resolveClosed!: () => void;
  let rejectClosed!: (error: unknown) => void;
  const closed = new Promise<void>((resolve, reject) => { resolveClosed = resolve; rejectClosed = reject; });
  void closed.catch(() => undefined);
  try {
    shutdown = installGracefulShutdown({
      target: { close: async reason => {
        shutdownRequested = true;
        try { const summary = await runtime.close(reason); resolveClosed(); return summary; }
        catch (error) { rejectClosed(error); throw error; }
      } },
      input: process.stdin,
      signals: ["SIGINT", "SIGTERM"],
      onError: error => console.error("Graceful shutdown failed", error),
    });
    void runtime.retentionFailure.catch(error => {
      process.exitCode = 1;
      console.error("Fatal SQLite match retention failure", error);
      return shutdown!.request("sqlite_match_retention_failed");
    }).catch(() => undefined);
    const address = await runtime.app.listen({ host: config.host, port: config.port });
    if (!shutdownRequested) console.log(`Compet server listening at ${address}`);
  } catch (error) {
    shutdown?.dispose();
    if (shutdownRequested) { await closed; return; }
    await runtime.close("listen_failed").catch(() => undefined);
    throw error;
  }
  try { await closed; } finally { shutdown.dispose(); }
}
