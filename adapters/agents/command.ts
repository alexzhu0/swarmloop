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

const PLACEHOLDER_RE = /\{(prompt|model|cwd|session|context|member|swarm)\}/g;

export interface CommandInvocation {
  program: string;
  args: string[];
}

export function buildCommandInvocation(input: AgentTurnInput): CommandInvocation {
  const template = input.profile.command;
  if (!template || template.length === 0) {
    throw new Error(
      `Command profile '${input.profile.id}' requires a non-empty 'command' array.`,
    );
  }
  const values: Record<string, string> = {
    prompt: input.prompt,
    model: input.model ?? input.profile.model ?? "",
    cwd: input.cwd,
    session: input.sessionRef?.sessionId ?? "",
    context: input.contextFile,
    member: input.memberName,
    swarm: input.swarmId,
  };
  const rendered = template.map((part) =>
    part.replace(PLACEHOLDER_RE, (_, key: string) => values[key] ?? ""),
  );
  return {
    program: rendered[0],
    args: rendered.slice(1),
  };
}

export const commandAdapter: AgentAdapter = {
  driver: "command",
  supportsSameProfileFork: false,
  async runTurn(input: AgentTurnInput): Promise<AgentTurnOutput> {
    let invocation: CommandInvocation;
    try {
      invocation = buildCommandInvocation(input);
    } catch (err) {
      return { text: "", error: err instanceof Error ? err.message : String(err) };
    }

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
      const failure = formatSpawnFailure(`command '${invocation.program}'`, res);
      return {
        text: res.stdout,
        ...failure,
      };
    }

    return {
      text: res.stdout,
    };
  },
};
