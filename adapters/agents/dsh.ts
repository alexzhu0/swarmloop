import {
  buildTurnEnv,
  classifyDriverError,
  formatSpawnFailure,
  resolveToolProgram,
  resolveTurnSandboxConfig,
  spawnProcess,
  tailText,
  willApplyOsSandbox,
  type AgentAdapter,
  type AgentStreamChunk,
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
  options?: { pathEnv?: string; fallbackPaths?: string[]; outerSandboxActive?: boolean },
): DshInvocation {
  const cfg = input.profile.config ?? {};
  // OS sandboxes (e.g. macOS Seatbelt / Linux bwrap) cannot be nested cleanly; when Swarmloop's
  // outer OS write-path sandbox is actively wrapping dsh, disable dsh's inner sandbox so tools
  // like `bash`/`git` do not fail with `sandbox_apply: Operation not permitted`.
  const outerSandboxActive =
    options?.outerSandboxActive ?? willApplyOsSandbox(resolveTurnSandboxConfig(input));
  const permissionMode: DshPermissionMode = outerSandboxActive
    ? "danger-full-access"
    : mapDshAccessToPermissionMode(cfg.access);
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
  delta?: string;
  message?: string;
  name?: string;
  toolName?: string;
  tool?: string;
}

export function extractDshStreamChunk(line: string): AgentStreamChunk | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let ev: DshJsonlEvent;
  try {
    ev = JSON.parse(trimmed) as DshJsonlEvent;
  } catch {
    return null;
  }

  if (ev.type === "session" && typeof ev.sessionId === "string" && ev.sessionId) {
    return { kind: "status", phase: "session", text: `session ${ev.sessionId}` };
  }
  if (ev.type === "status") {
    const phase = typeof ev.phase === "string" && ev.phase ? ev.phase : "status";
    const usageNote = ev.usage
      ? ` (in=${(ev.usage.inputTokens ?? 0) + (ev.usage.cacheReadTokens ?? 0) + (ev.usage.cacheWriteTokens ?? 0)}, out=${ev.usage.outputTokens ?? 0})`
      : "";
    const detail = typeof ev.message === "string" && ev.message ? `${phase}: ${ev.message}` : `${phase}${usageNote}`;
    return { kind: "step", phase, text: detail };
  }
  if (ev.type === "tool" || ev.type === "tool_call" || ev.type === "tool_result") {
    const label = ev.toolName ?? ev.tool ?? ev.name ?? ev.message ?? ev.text ?? ev.type;
    return { kind: "tool", phase: ev.type, text: String(label) };
  }
  if (ev.type === "text" || ev.type === "text_delta" || ev.type === "delta") {
    const text = typeof ev.text === "string" ? ev.text : typeof ev.delta === "string" ? ev.delta : "";
    if (!text) return null;
    return { kind: "delta", phase: ev.type, text };
  }
  if (ev.type === "final") {
    const summary =
      typeof ev.text === "string" && ev.text.trim()
        ? ev.text.trim().slice(0, 300)
        : (ev.reason?.kind ?? "completed");
    return { kind: "status", phase: "final", text: summary };
  }
  if (ev.type === "error" && typeof ev.message === "string" && ev.message) {
    return { kind: "status", phase: "error", text: ev.message };
  }
  return null;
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
  let lastStepInputTokens: number | undefined;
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
        const stepIn =
          (ev.usage.inputTokens ?? 0) +
          (ev.usage.cacheReadTokens ?? 0) +
          (ev.usage.cacheWriteTokens ?? 0);
        inputTokens += stepIn;
        lastStepInputTokens = stepIn;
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
      ? {
          inputTokens,
          outputTokens,
          ...(lastStepInputTokens !== undefined ? { contextInputTokens: lastStepInputTokens } : {}),
        }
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
    const sandbox = resolveTurnSandboxConfig(input);
    const invocation = buildDshInvocation(input, {
      outerSandboxActive: willApplyOsSandbox(sandbox),
    });
    let lineBuf = "";

    const res = await spawnProcess({
      program: invocation.program,
      args: invocation.args,
      cwd: input.cwd,
      env: buildTurnEnv(input),
      sandbox,
      timeoutMs:
        typeof input.profile.config?.timeoutMs === "number"
          ? input.profile.config.timeoutMs
          : 600_000,
      inactivityTimeoutMs:
        typeof input.profile.config?.inactivityTimeoutMs === "number"
          ? input.profile.config.inactivityTimeoutMs
          : undefined,
      onOutput: input.onStream
        ? (stream, chunk) => {
            if (stream === "stderr") {
              if (chunk) input.onStream?.({ kind: "stderr", text: chunk });
              return;
            }
            lineBuf += chunk;
            let nl = lineBuf.indexOf("\n");
            while (nl !== -1) {
              const line = lineBuf.slice(0, nl);
              lineBuf = lineBuf.slice(nl + 1);
              const parsed = extractDshStreamChunk(line);
              if (parsed) {
                input.onStream?.(parsed);
              }
              nl = lineBuf.indexOf("\n");
            }
          }
        : undefined,
      signal: input.signal,
    });

    if (input.onStream && lineBuf.trim()) {
      const trailing = extractDshStreamChunk(lineBuf);
      if (trailing) {
        input.onStream(trailing);
      }
    }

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
