import {
  buildTurnEnv,
  classifyDriverError,
  formatSpawnFailure,
  resolveToolProgram,
  spawnProcess,
  tailText,
  type AgentAdapter,
  type AgentTurnInput,
  type AgentTurnOutput,
} from "./types.ts";

export type DshAccessLevel = "read" | "edit" | "full";
export type DshPermissionMode = "read-only" | "workspace-write" | "danger-full-access";

export interface DshInvocation {
  program: string;
  args: string[];
  permissionMode: DshPermissionMode;
}

export function mapDshAccessToPermissionMode(access: unknown): DshPermissionMode {
  if (access === "read") return "read-only";
  if (access === "full") return "danger-full-access";
  return "workspace-write";
}

export function resolveDshProgram(
  configuredProgram?: string,
  options?: { pathEnv?: string; fallbackPaths?: string[] },
): string {
  return resolveToolProgram("dsh", configuredProgram, options);
}

export function buildDshInvocation(
  input: AgentTurnInput,
  options?: { pathEnv?: string; fallbackPaths?: string[] },
): DshInvocation {
  const cfg = input.profile.config ?? {};
  const permissionMode = mapDshAccessToPermissionMode(cfg.access);
  const approvalPolicy = cfg.approvalPolicy === "ask" ? "ask" : "never";
  const program = resolveDshProgram(input.profile.program, {
    pathEnv: options?.pathEnv ?? input.profile.env?.PATH,
    fallbackPaths: options?.fallbackPaths,
  });

  const args: string[] = ["headless"];

  // Optional Cordis patch overlays (launcher option; e.g. to restore stored credentials)
  if (typeof cfg.patch === "string" && cfg.patch.trim()) {
    args.push("--patch", cfg.patch.trim());
  } else if (Array.isArray(cfg.patch)) {
    for (const entry of cfg.patch) {
      if (typeof entry === "string" && entry.trim()) {
        args.push("--patch", entry.trim());
      }
    }
  }

  // Note: dsh@0.3.0-rc.4 `headless` does not accept a `--model` CLI flag
  // (model selection is governed by dsh profile / agent-default-model config).
  args.push(
    "--json",
    "--permission-mode",
    permissionMode,
    "--approval-policy",
    approvalPolicy,
  );

  if (input.sessionRef?.sessionId) {
    args.push("--session-id", input.sessionRef.sessionId);
  }

  if (Array.isArray(cfg.addDirs)) {
    for (const dir of cfg.addDirs) {
      if (typeof dir === "string" && dir.trim()) {
        args.push("--add-dir", dir.trim());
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
    permissionMode,
  };
}

interface DshTurnReason {
  kind?: string;
  error?: {
    code?: string;
    message?: string;
  };
}

interface DshUsageSample {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

interface DshJsonlEvent {
  type?: string;
  sessionId?: string;
  phase?: string;
  usage?: DshUsageSample;
  reason?: DshTurnReason | null;
  text?: string;
  message?: string;
}

export function parseDshJsonlOutput(
  stdout: string,
  code: number | null,
  stderr: string,
  profileId: string,
): AgentTurnOutput {
  const lines = stdout.split(/\r?\n/);
  let sessionId: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let lastText = "";
  let finalEvent: DshJsonlEvent | undefined;
  let errorEventMessage: string | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed) as DshJsonlEvent;
      if (ev.type === "session" && typeof ev.sessionId === "string" && ev.sessionId) {
        sessionId = ev.sessionId;
      } else if (ev.type === "status" && ev.phase === "step_end" && ev.usage) {
        inputTokens +=
          (ev.usage.inputTokens ?? 0) +
          (ev.usage.cacheReadTokens ?? 0) +
          (ev.usage.cacheWriteTokens ?? 0);
        outputTokens += ev.usage.outputTokens ?? 0;
      } else if (ev.type === "text" && typeof ev.text === "string" && ev.text) {
        lastText = ev.text;
      } else if (ev.type === "final") {
        finalEvent = ev;
        if (typeof ev.sessionId === "string" && ev.sessionId) {
          sessionId = ev.sessionId;
        }
      } else if (ev.type === "error" && typeof ev.message === "string" && ev.message) {
        errorEventMessage = ev.message;
      }
    } catch {
      // ignore non-JSON lines
    }
  }

  const sessionRef = sessionId ? { profile: profileId, sessionId } : undefined;
  const usage =
    inputTokens > 0 || outputTokens > 0
      ? { inputTokens, outputTokens }
      : undefined;

  if (finalEvent) {
    const finalText = typeof finalEvent.text === "string" ? finalEvent.text : "";
    const reason = finalEvent.reason;

    if (reason?.kind === "completed") {
      if (code !== 0) {
        const error = `dsh exited with code ${String(code)}: ${tailText(stderr || stdout)}`;
        return {
          text: finalText,
          sessionRef,
          usage,
          error,
          ...classifyDriverError({ error, stderr, stdout }),
        };
      }
      if (finalText.trim().length > 0) {
        return {
          text: finalText,
          sessionRef,
          usage,
        };
      }
      return {
        text: finalText,
        sessionRef,
        usage,
        error: "dsh completed with empty final text",
        errorKind: "fatal_crash",
      };
    }

    let detail: string;
    if (reason?.error?.message) {
      const errCode = reason.error.code ? `${reason.error.code}: ` : "";
      detail = `${errCode}${reason.error.message}`;
    } else if (reason?.kind) {
      detail = `dsh turn ended with reason '${reason.kind}'`;
    } else {
      detail = "dsh turn ended without a completion reason";
    }

    return {
      text: finalText,
      sessionRef,
      usage,
      error: detail,
      ...classifyDriverError({ error: detail, stderr, stdout }),
    };
  }

  if (errorEventMessage) {
    const error = `dsh error: ${errorEventMessage}`;
    return {
      text: lastText,
      sessionRef,
      usage,
      error,
      ...classifyDriverError({ error, stderr, stdout }),
    };
  }

  if (code !== 0) {
    const error = `dsh exited with code ${String(code)}: ${tailText(stderr || stdout)}`;
    return {
      text: lastText || stdout,
      sessionRef,
      usage,
      error,
      ...classifyDriverError({ error, stderr, stdout }),
    };
  }

  const fallbackText = lastText || stdout.trim();
  if (!fallbackText) {
    return {
      text: "",
      sessionRef,
      usage,
      error: "dsh exited without final output",
      errorKind: "fatal_crash",
    };
  }

  return {
    text: fallbackText,
    sessionRef,
    usage,
  };
}

export const dshAdapter: AgentAdapter = {
  driver: "dsh",
  supportsSameProfileFork: false,
  async runTurn(input: AgentTurnInput): Promise<AgentTurnOutput> {
    const invocation = buildDshInvocation(input);

    const res = await spawnProcess({
      program: invocation.program,
      args: invocation.args,
      cwd: input.cwd,
      env: buildTurnEnv(input),
      timeoutMs:
        typeof input.profile.config?.timeoutMs === "number"
          ? input.profile.config.timeoutMs
          : 600_000,
      inactivityTimeoutMs:
        typeof input.profile.config?.inactivityTimeoutMs === "number"
          ? input.profile.config.inactivityTimeoutMs
          : undefined,
      signal: input.signal,
    });

    if (res.timedOut || res.aborted) {
      const failure = formatSpawnFailure("dsh", res);
      return {
        text: res.stdout,
        ...failure,
      };
    }

    return parseDshJsonlOutput(res.stdout, res.code, res.stderr, input.profile.id);
  },
};
