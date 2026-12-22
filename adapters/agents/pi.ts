import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildTurnEnv,
  createRawStreamForwarder,
  formatSpawnFailure,
  resolveToolProgram,
  resolveTurnSandboxConfig,
  spawnProcess,
  type AgentAdapter,
  type AgentTurnInput,
  type AgentTurnOutput,
} from "./types.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PI_EXTENSION_PATH = path.resolve(
  THIS_DIR,
  "../../integrations/pi/swarmloop-extension.ts",
);

export interface PiInvocation {
  program: string;
  args: string[];
  sessionFile: string;
  copiedForkFrom?: string;
}

export function resolvePiProgram(
  configuredProgram?: string,
  options?: { pathEnv?: string; fallbackPaths?: string[] },
): string {
  return resolveToolProgram("pi", configuredProgram, options);
}

export function buildPiInvocation(
  input: AgentTurnInput,
  options?: { pathEnv?: string; fallbackPaths?: string[] },
): PiInvocation {
  const sessionsDir = path.join(path.resolve(input.stateDir), "sessions");
  const rotationSuffix =
    input.sessionRotationCount && input.sessionRotationCount > 0
      ? `--r${input.sessionRotationCount}`
      : "";
  const sessionFile =
    input.sessionRef?.sessionFile ??
    path.join(sessionsDir, `${input.swarmId}--${input.memberName}${rotationSuffix}.pi.jsonl`);

  const program = resolvePiProgram(input.profile.program, {
    pathEnv: options?.pathEnv ?? input.profile.env?.PATH,
    fallbackPaths: options?.fallbackPaths,
  });
  const cfg = input.profile.config ?? {};
  const autoExtension = cfg.autoExtension !== false;
  const extensionPath =
    typeof cfg.extensionPath === "string" ? cfg.extensionPath : DEFAULT_PI_EXTENSION_PATH;
  const model = input.model ?? input.profile.model;
  const provider = typeof cfg.provider === "string" && cfg.provider.trim() ? cfg.provider.trim() : undefined;

  const args: string[] = ["--print", "--session", sessionFile];
  if (autoExtension) {
    args.push("-e", extensionPath);
  }
  if (provider) {
    args.push("--provider", provider);
  }
  if (model) {
    args.push("--model", model);
  }
  if (Array.isArray(cfg.extraArgs)) {
    for (const extra of cfg.extraArgs) {
      if (typeof extra === "string" && extra.length > 0) {
        args.push(extra);
      }
    }
  }
  if (input.prompt.startsWith("-")) {
    args.push("--", input.prompt);
  } else {
    args.push(input.prompt);
  }

  return {
    program,
    args,
    sessionFile,
    copiedForkFrom:
      !input.sessionRef && input.forkSessionRef?.sessionFile
        ? input.forkSessionRef.sessionFile
        : undefined,
  };
}

export function preparePiSessionFile(invocation: PiInvocation): void {
  fs.mkdirSync(path.dirname(invocation.sessionFile), { recursive: true });
  if (
    invocation.copiedForkFrom &&
    fs.existsSync(invocation.copiedForkFrom) &&
    !fs.existsSync(invocation.sessionFile)
  ) {
    fs.copyFileSync(invocation.copiedForkFrom, invocation.sessionFile);
  }
}

export const piAdapter: AgentAdapter = {
  driver: "pi",
  supportsSameProfileFork: true,
  async runTurn(input: AgentTurnInput): Promise<AgentTurnOutput> {
    const invocation = buildPiInvocation(input);
    preparePiSessionFile(invocation);

    const res = await spawnProcess({
      program: invocation.program,
      args: invocation.args,
      cwd: input.cwd,
      env: buildTurnEnv(input),
      sandbox: resolveTurnSandboxConfig(input),
      timeoutMs: typeof input.profile.config?.timeoutMs === "number" ? input.profile.config.timeoutMs : 600_000,
      inactivityTimeoutMs:
        typeof input.profile.config?.inactivityTimeoutMs === "number"
          ? input.profile.config.inactivityTimeoutMs
          : undefined,
      onOutput: createRawStreamForwarder(input.onStream),
      signal: input.signal,
    });

    if (res.code !== 0 || res.timedOut || res.aborted) {
      const failure = formatSpawnFailure("pi", res);
      return {
        text: res.stdout,
        ...failure,
      };
    }

    const rotationSuffix =
      input.sessionRotationCount && input.sessionRotationCount > 0
        ? `--r${input.sessionRotationCount}`
        : "";
    return {
      text: res.stdout,
      sessionRef: {
        profile: input.profile.id,
        sessionId: `${input.swarmId}--${input.memberName}${rotationSuffix}`,
        sessionFile: invocation.sessionFile,
      },
    };
  },
};
