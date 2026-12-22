import {
  buildTurnEnv,
  formatSpawnFailure,
  spawnProcess,
  type AgentAdapter,
  type AgentTurnInput,
  type AgentTurnOutput,
} from "./types.ts";

export interface CodexInvocation {
  program: string;
  args: string[];
}

export function buildCodexInvocation(input: AgentTurnInput): CodexInvocation {
  const program = input.profile.program ?? "codex";
  const model = input.model ?? input.profile.model;

  if (input.sessionRef?.sessionId) {
    const args = ["exec", "resume", "--json"];
    if (model) args.push("-m", model);
    args.push(input.sessionRef.sessionId, input.prompt);
    return { program, args };
  }

  const args = ["exec", "--json"];
  if (model) args.push("-m", model);
  args.push(input.prompt);
  return { program, args };
}

export function parseCodexJsonlOutput(
  stdout: string,
  profileId: string,
): { text: string; sessionRef?: { profile: string; sessionId: string }; usage?: { inputTokens: number; outputTokens: number } } {
  const lines = stdout.split(/\r?\n/);
  let threadId: string | undefined;
  let lastMessage = "";
  let inputTokens = 0;
  let outputTokens = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed) as {
        type?: string;
        thread_id?: string;
        session_id?: string;
        item?: { type?: string; text?: string };
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      if (ev.thread_id) threadId = ev.thread_id;
      if (ev.session_id && !threadId) threadId = ev.session_id;
      if (ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
        lastMessage = ev.item.text;
      }
      if (ev.usage) {
        inputTokens += ev.usage.input_tokens ?? 0;
        outputTokens += ev.usage.output_tokens ?? 0;
      }
    } catch {
      // ignore non-JSON lines
    }
  }

  return {
    text: lastMessage || stdout.trim(),
    sessionRef: threadId ? { profile: profileId, sessionId: threadId } : undefined,
    usage: inputTokens > 0 || outputTokens > 0 ? { inputTokens, outputTokens } : undefined,
  };
}

export const codexAdapter: AgentAdapter = {
  driver: "codex",
  supportsSameProfileFork: false,
  async runTurn(input: AgentTurnInput): Promise<AgentTurnOutput> {
    const invocation = buildCodexInvocation(input);

    const res = await spawnProcess({
      program: invocation.program,
      args: invocation.args,
      cwd: input.cwd,
      env: buildTurnEnv(input),
      timeoutMs: typeof input.profile.config?.timeoutMs === "number" ? input.profile.config.timeoutMs : 600_000,
      inactivityTimeoutMs:
        typeof input.profile.config?.inactivityTimeoutMs === "number"
          ? input.profile.config.inactivityTimeoutMs
          : undefined,
      signal: input.signal,
    });

    if (res.code !== 0 || res.timedOut || res.aborted) {
      const failure = formatSpawnFailure("codex", res);
      return {
        text: res.stdout,
        ...failure,
      };
    }

    return parseCodexJsonlOutput(res.stdout, input.profile.id);
  },
};
