import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionRef, TokenUsage } from "../../kernel/types.ts";

const AGENTS_DIR = path.dirname(fileURLToPath(import.meta.url));

export interface RuntimeProfile {
  id: string;
  driver: "pi" | "openclaw" | "claude" | "codex" | "dsh" | "acp" | "command" | "script";
  description: string;
  program?: string;
  model?: string;
  command?: string[];
  env?: Record<string, string>;
  config?: Record<string, unknown>;
}

export interface AgentTurnInput {
  swarmId: string;
  turnId: string;
  memberName: string;
  role: "coordinator" | "worker";
  profile: RuntimeProfile;
  cwd: string;
  stateDir: string;
  prompt: string;
  contextFile: string;
  apiUrl: string;
  turnToken: string;
  model?: string;
  sessionRef: SessionRef | null;
  forkSessionRef?: SessionRef | null;
  signal?: AbortSignal;
}

export interface AgentTurnOutput {
  text: string;
  sessionRef?: SessionRef | null;
  usage?: TokenUsage;
  error?: string;
}

export interface AgentAdapter {
  readonly driver: RuntimeProfile["driver"];
  readonly supportsSameProfileFork?: boolean;
  runTurn(input: AgentTurnInput): Promise<AgentTurnOutput>;
}

export function buildTurnEnv(input: AgentTurnInput): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...(input.profile.env ?? {}),
    SWARMLOOP_API_URL: input.apiUrl,
    SWARMLOOP_TOKEN: input.turnToken,
    SWARMLOOP_SWARM_ID: input.swarmId,
    SWARMLOOP_MEMBER: input.memberName,
    SWARMLOOP_TURN_ID: input.turnId,
    SWARMLOOP_CONTEXT_FILE: input.contextFile,
    SWARMLOOP_ROLE: input.role,
  };
}

export interface SpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export function spawnProcess(params: {
  program: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinText?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(params.program, params.args, {
      cwd: params.cwd,
      env: params.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (params.signal) {
        params.signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    };

    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
      } else {
        params.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    if (params.timeoutMs && params.timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }, params.timeoutMs);
    }

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code,
        signal: sig,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    if (params.stdinText !== undefined) {
      child.stdin.write(params.stdinText, "utf8");
    }
    child.stdin.end();
  });
}

export function tailText(text: string, maxChars = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(trimmed.length - maxChars);
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isBinaryOnPath(binaryName: string, pathEnv = process.env.PATH ?? ""): boolean {
  if (!pathEnv) return false;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (isExecutableFile(path.join(dir, binaryName))) {
      return true;
    }
  }
  return false;
}

export function resolveToolProgram(
  defaultBinary: string,
  configuredProgram?: string,
  options?: { pathEnv?: string; fallbackPaths?: string[] },
): string {
  const trimmed = configuredProgram?.trim();
  if (trimmed && trimmed !== defaultBinary) {
    return trimmed;
  }
  const pathEnv = options?.pathEnv ?? process.env.PATH ?? "";
  if (isBinaryOnPath(defaultBinary, pathEnv)) {
    return defaultBinary;
  }
  const fallbacks = options?.fallbackPaths ?? [
    path.resolve(AGENTS_DIR, "../../../.tools/node_modules/.bin", defaultBinary),
    path.resolve(AGENTS_DIR, "../../.tools/node_modules/.bin", defaultBinary),
  ];
  for (const candidate of fallbacks) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return defaultBinary;
}
