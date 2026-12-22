import {
  buildTurnEnv,
  createRawStreamForwarder,
  formatSpawnFailure,
  resolveTurnSandboxConfig,
  spawnProcess,
  type AgentAdapter,
  type AgentTurnInput,
  type AgentTurnOutput,
} from "./types.ts";

export interface OpenClawInvocation {
  program: string;
  args: string[];
  mode: "session" | "exec";
  sessionId?: string;
  json: boolean;
}

export function buildOpenClawInvocation(input: AgentTurnInput): OpenClawInvocation {
  const program = input.profile.program ?? "openclaw";
  const cfg = input.profile.config ?? {};
  const mode = cfg.mode === "exec" ? "exec" : "session";
  const model = input.model ?? input.profile.model;
  const useJson = cfg.json === true;

  if (mode === "exec") {
    const timeoutSec = typeof cfg.timeoutSec === "number" ? cfg.timeoutSec : 600;
    const args = ["agent", "exec", "--timeout", String(timeoutSec)];
    if (model) {
      args.push("--model", model);
    }
    if (useJson) {
      args.push("--json");
    }
    args.push(input.prompt);
    return { program, args, mode, json: useJson };
  }

  const rotationSuffix =
    input.sessionRotationCount && input.sessionRotationCount > 0
      ? `-r${input.sessionRotationCount}`
      : "";
  const sessionId =
    input.sessionRef?.sessionId ??
    `swarmloop-${input.swarmId}-${input.memberName}${rotationSuffix}`;
  const useLocal = cfg.local !== false;
  const args: string[] = ["agent"];
  if (useLocal) {
    args.push("--local");
  }
  if (typeof cfg.agentId === "string" && cfg.agentId.trim()) {
    args.push("--agent", cfg.agentId.trim());
  }
  if (model) {
    args.push("--model", model);
  }
  if (useJson) {
    args.push("--json");
  }
  args.push("--session-id", sessionId, "--message", input.prompt);

  return {
    program,
    args,
    mode,
    sessionId,
    json: useJson,
  };
}

function extractTextFromJsonValue(value: unknown): string | null {
  if (typeof value === "string") {
    return value.trim() ? value : null;
  }
  if (!value || typeof value !== "object") {
    return null;
  }
  const obj = value as Record<string, unknown>;

  if (Array.isArray(obj.payloads)) {
    const parts = obj.payloads
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof (item as Record<string, unknown>).text === "string") {
          return (item as Record<string, unknown>).text as string;
        }
        return "";
      })
      .filter((s) => s.length > 0);
    if (parts.length > 0) return parts.join("\n");
  }

  if (obj.result !== undefined) {
    const nested = extractTextFromJsonValue(obj.result);
    if (nested) return nested;
  }

  for (const key of ["reply", "text", "message", "output", "content"]) {
    const candidate = obj[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate;
    }
  }

  return null;
}

export function parseOpenClawJsonOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return stdout;

  const candidates: string[] = [trimmed];
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace && (firstBrace > 0 || lastBrace < trimmed.length - 1)) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const extracted = extractTextFromJsonValue(parsed);
      if (extracted !== null) return extracted;
    } catch {
      // fall through
    }
  }

  return stdout;
}

export const openClawAdapter: AgentAdapter = {
  driver: "openclaw",
  supportsSameProfileFork: false,
  async runTurn(input: AgentTurnInput): Promise<AgentTurnOutput> {
    const invocation = buildOpenClawInvocation(input);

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
      const failure = formatSpawnFailure("openclaw", res);
      return {
        text: res.stdout,
        ...failure,
      };
    }

    const text = invocation.json ? parseOpenClawJsonOutput(res.stdout) : res.stdout;

    return {
      text,
      sessionRef: invocation.sessionId
        ? {
            profile: input.profile.id,
            sessionId: invocation.sessionId,
          }
        : null,
    };
  },
};
