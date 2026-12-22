import {
  buildTurnEnv,
  spawnProcess,
  tailText,
  type AgentAdapter,
  type AgentTurnInput,
  type AgentTurnOutput,
} from "./types.ts";

export interface OpenClawInvocation {
  program: string;
  args: string[];
  mode: "session" | "exec";
  sessionId?: string;
}

export function buildOpenClawInvocation(input: AgentTurnInput): OpenClawInvocation {
  const program = input.profile.program ?? "openclaw";
  const cfg = input.profile.config ?? {};
  const mode = cfg.mode === "exec" ? "exec" : "session";

  if (mode === "exec") {
    const timeoutSec = typeof cfg.timeoutSec === "number" ? cfg.timeoutSec : 600;
    const args = ["agent", "exec", "--timeout", String(timeoutSec), input.prompt];
    return { program, args, mode };
  }

  const sessionId =
    input.sessionRef?.sessionId ?? `swarmloop-${input.swarmId}-${input.memberName}`;
  const args: string[] = ["agent"];
  if (typeof cfg.agentId === "string" && cfg.agentId.trim()) {
    args.push("--agent", cfg.agentId.trim());
  }
  args.push("--session-id", sessionId, "--message", input.prompt);

  return {
    program,
    args,
    mode,
    sessionId,
  };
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
      timeoutMs: typeof input.profile.config?.timeoutMs === "number" ? input.profile.config.timeoutMs : 600_000,
      signal: input.signal,
    });

    if (res.code !== 0) {
      return {
        text: res.stdout,
        error: `openclaw exited with code ${String(res.code)}: ${tailText(res.stderr || res.stdout)}`,
      };
    }

    return {
      text: res.stdout,
      sessionRef: invocation.sessionId
        ? {
            profile: input.profile.id,
            sessionId: invocation.sessionId,
          }
        : null,
    };
  },
};
