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

export interface ClaudeInvocation {
  program: string;
  args: string[];
}

export function buildClaudeInvocation(input: AgentTurnInput): ClaudeInvocation {
  const program = input.profile.program ?? "claude";
  const model = input.model ?? input.profile.model;
  const args: string[] = ["-p", "--output-format", "json"];

  if (input.sessionRef?.sessionId) {
    args.push("--resume", input.sessionRef.sessionId);
  } else if (input.forkSessionRef?.sessionId) {
    args.push("--resume", input.forkSessionRef.sessionId, "--fork-session");
  }

  if (model) {
    args.push("--model", model);
  }

  args.push(input.prompt);
  return { program, args };
}

export function parseClaudeJsonOutput(
  stdout: string,
  profileId: string,
): { text: string; sessionRef?: { profile: string; sessionId: string }; usage?: { inputTokens: number; outputTokens: number; costUsd?: number } } {
  const trimmed = stdout.trim();
  try {
    const parsed = JSON.parse(trimmed) as {
      result?: string;
      session_id?: string;
      total_cost_usd?: number;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    return {
      text: typeof parsed.result === "string" ? parsed.result : trimmed,
      sessionRef: parsed.session_id
        ? { profile: profileId, sessionId: parsed.session_id }
        : undefined,
      usage: parsed.usage
        ? {
            inputTokens: parsed.usage.input_tokens ?? 0,
            outputTokens: parsed.usage.output_tokens ?? 0,
            costUsd: parsed.total_cost_usd,
          }
        : undefined,
    };
  } catch {
    return { text: trimmed };
  }
}

export const claudeAdapter: AgentAdapter = {
  driver: "claude",
  supportsSameProfileFork: true,
  async runTurn(input: AgentTurnInput): Promise<AgentTurnOutput> {
    const invocation = buildClaudeInvocation(input);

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
      const failure = formatSpawnFailure("claude", res);
      return {
        text: res.stdout,
        ...failure,
      };
    }

    return parseClaudeJsonOutput(res.stdout, input.profile.id);
  },
};
