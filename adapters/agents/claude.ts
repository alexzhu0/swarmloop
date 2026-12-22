import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SWARMLOOP_CLI_PATH = path.resolve(THIS_DIR, "../../bin/swarmloop.ts");

export interface ClaudeInvocation {
  program: string;
  args: string[];
  mcpConfigPath?: string;
  mcpConfigJson?: string;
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

  let mcpConfigPath: string | undefined;
  let mcpConfigJson: string | undefined;
  if (input.profile.config?.autoMcp !== false) {
    const cliPath =
      typeof input.profile.config?.mcpCliPath === "string" && input.profile.config.mcpCliPath.trim()
        ? input.profile.config.mcpCliPath.trim()
        : DEFAULT_SWARMLOOP_CLI_PATH;
    mcpConfigPath = path.join(
      path.resolve(input.stateDir),
      "context",
      input.swarmId,
      `mcp-${input.turnId}.json`,
    );
    mcpConfigJson = JSON.stringify(
      {
        mcpServers: {
          swarmloop: {
            command: "node",
            args: [cliPath, "mcp"],
            env: {
              SWARMLOOP_API_URL: input.apiUrl,
              SWARMLOOP_TOKEN: input.turnToken,
              SWARMLOOP_SWARM_ID: input.swarmId,
            },
          },
        },
      },
      null,
      2,
    );
    args.push("--mcp-config", mcpConfigPath);
  }

  args.push(input.prompt);
  return {
    program,
    args,
    ...(mcpConfigPath ? { mcpConfigPath, mcpConfigJson } : {}),
  };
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

    if (invocation.mcpConfigPath && invocation.mcpConfigJson) {
      fs.mkdirSync(path.dirname(invocation.mcpConfigPath), { recursive: true });
      fs.writeFileSync(invocation.mcpConfigPath, invocation.mcpConfigJson, {
        encoding: "utf8",
        mode: 0o600,
      });
      try {
        fs.chmodSync(invocation.mcpConfigPath, 0o600);
      } catch {
        // best-effort permission tightening
      }
    }

    try {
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
    } finally {
      if (invocation.mcpConfigPath) {
        try {
          fs.rmSync(invocation.mcpConfigPath, { force: true });
        } catch {
          // best-effort cleanup
        }
      }
    }
  },
};
