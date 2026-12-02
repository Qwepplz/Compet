
import type { RunCsgoLaunchSpec } from "./runCsgoLaunchSpec.js";
import type { GameProcessIdentity } from "./linuxProcess.js";

export const FORKPTY_CREATION_FAILURE = "forkpty(3) failed.";

export interface GameServerExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  signalNumber?: number;
  wrapperExitUnconfirmed?: true;
  wrapperNotCreated?: true;
  wrapperIdentity?: GameProcessIdentity;
  startupFailure?: "before_engine_exec" | "invalid_configuration";
  get5TakeoverLogged?: boolean;
  output: string[];
}

export function wasGameServerWrapperNeverCreated(exit: GameServerExitInfo): boolean {
  if (exit.startupFailure !== "before_engine_exec" || exit.code !== null || exit.signal !== null ||
      exit.signalNumber !== undefined || exit.wrapperExitUnconfirmed || exit.wrapperIdentity || exit.get5TakeoverLogged) {
    return false;
  }
  // Older forkpty reports contain only this exact launcher diagnostic.
  return exit.wrapperNotCreated === true || (exit.output.length === 1 && exit.output[0] === FORKPTY_CREATION_FAILURE);
}

export class GameServerStartupExitError extends Error {
  readonly code = "game_process_not_observed";

  constructor(readonly exitInfo: GameServerExitInfo) {
    super("game_process_not_observed");
  }
}

export interface LaunchedGameServer {
  pid?: number;
  wrapperPid?: number;
  identity?: GameProcessIdentity;
  port: number;
  clientPort: number;
  stop(): Promise<void>;
  getExitInfo(): GameServerExitInfo | undefined;
  waitForExit(): Promise<GameServerExitInfo>;
}

export type GameServerStartupState = GameServerExitInfo | "pending" | "owned";

export interface GameServerLauncher {
  getIdentity?(serverRoot: string): GameProcessIdentity | undefined;
  inspectPendingStartupExit?(serverRoot: string, attemptId: string): Promise<GameServerStartupState | undefined>;
  confirmGameServerWrapperExit?(serverRoot: string, attemptId: string): Promise<boolean | undefined>;
  stopGameServerAttempt?(serverRoot: string, attemptId: string): Promise<void>;
  launch(spec: RunCsgoLaunchSpec): Promise<LaunchedGameServer>;
}
