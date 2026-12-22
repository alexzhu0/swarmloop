import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildTurnEnv,
  spawnProcess,
  tailText,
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

export function buildPiInvocation(input: AgentTurnInput): PiInvocation {
  const sessionsDir = path.join(path.resolve(input.stateDir), "sessions");
  const sessionFile =
    input.sessionRef?.sessionFile ??
    path.join(sessionsDir, `${input.swarmId}--${input.memberName}.pi.jsonl`);

  const program = input.profile.program ?? "pi";
  const cfg = input.profile.config ?? {};
  const autoExtension = cfg.autoExtension !== false;
  const extensionPath =
    typeof cfg.extensionPath === "string" ? cfg.extensionPath : DEFAULT_PI_EXTENSION_PATH;
  const model = input.model ?? input.profile.model;

  const args: string[] = ["--print", "--session", sessionFile];
  if (autoExtension) {
    args.push("-e", extensionPath);
  }
  if (model) {
    args.push("--model", model);
  }
  args.push(input.prompt);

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
      timeoutMs: typeof input.profile.config?.timeoutMs === "number" ? input.profile.config.timeoutMs : 600_000,
      signal: input.signal,
    });

    if (res.code !== 0) {
      return {
        text: res.stdout,
        error: `pi exited with code ${String(res.code)}: ${tailText(res.stderr || res.stdout)}`,
      };
    }

    return {
      text: res.stdout,
      sessionRef: {
        profile: input.profile.id,
        sessionId: `${input.swarmId}--${input.memberName}`,
        sessionFile: invocation.sessionFile,
      },
    };
  },
};
