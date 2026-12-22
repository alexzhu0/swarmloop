import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildTurnEnv,
  formatSpawnFailure,
  resolveTurnSandboxConfig,
  spawnProcess,
  willApplyOsSandbox,
  type AgentAdapter,
  type AgentStreamChunk,
  type AgentTurnInput,
  type AgentTurnOutput,
} from "./types.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SWARMLOOP_CLI_PATH = path.resolve(THIS_DIR, "../../bin/swarmloop.ts");

export interface CodexInvocation {
  program: string;
  args: string[];
}

function buildCodexAutoMcpArgs(input: AgentTurnInput): string[] {
  if (input.profile.config?.autoMcp === false) {
    return [];
  }
  const cliPath =
    typeof input.profile.config?.mcpCliPath === "string" && input.profile.config.mcpCliPath.trim()
      ? input.profile.config.mcpCliPath.trim()
      : DEFAULT_SWARMLOOP_CLI_PATH;
  const envToml = `{SWARMLOOP_API_URL=${JSON.stringify(input.apiUrl)},SWARMLOOP_TOKEN=${JSON.stringify(input.turnToken)},SWARMLOOP_SWARM_ID=${JSON.stringify(input.swarmId)}}`;
  return [
    "-c",
    `mcp_servers.swarmloop.command=${JSON.stringify("node")}`,
    "-c",
    `mcp_servers.swarmloop.args=${JSON.stringify([cliPath, "mcp"])}`,
    "-c",
    `mcp_servers.swarmloop.env=${envToml}`,
  ];
}

export function buildCodexInvocation(
  input: AgentTurnInput,
  options?: { outerSandboxActive?: boolean },
): CodexInvocation {
  const program = input.profile.program ?? "codex";
  const model = input.model ?? input.profile.model;
  // When Swarmloop's outer OS sandbox (Seatbelt/bwrap) already isolates the process tree,
  // bypass Codex's redundant inner sandbox so macOS does not reject nested sandbox_apply().
  const outerSandboxActive =
    options?.outerSandboxActive ?? willApplyOsSandbox(resolveTurnSandboxConfig(input));
  const mcpArgs = buildCodexAutoMcpArgs(input);

  if (input.sessionRef?.sessionId) {
    const args = ["exec", "resume", "--json"];
    if (outerSandboxActive) args.push("--dangerously-bypass-approvals-and-sandbox");
    if (model) args.push("-m", model);
    args.push(...mcpArgs);
    args.push(input.sessionRef.sessionId, input.prompt);
    return { program, args };
  }

  const args = ["exec", "--json"];
  if (outerSandboxActive) args.push("--dangerously-bypass-approvals-and-sandbox");
  if (model) args.push("-m", model);
  args.push(...mcpArgs);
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

export function extractCodexStreamChunk(line: string): AgentStreamChunk | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let ev: {
    type?: string;
    thread_id?: string;
    session_id?: string;
    message?: string;
    item?: { type?: string; text?: string; command?: string; name?: string; status?: string };
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  try {
    ev = JSON.parse(trimmed) as typeof ev;
  } catch {
    return null;
  }

  if (ev.type === "thread.started") {
    const tid = ev.thread_id ?? ev.session_id ?? "";
    return { kind: "status", phase: "thread.started", text: tid ? `thread ${tid}` : "thread started" };
  }
  if (ev.type === "turn.started" || ev.type === "turn.completed" || ev.type === "turn.failed") {
    const usageText = ev.usage
      ? ` (in=${ev.usage.input_tokens ?? 0}, out=${ev.usage.output_tokens ?? 0})`
      : "";
    return { kind: "step", phase: ev.type, text: `${ev.type}${usageText}` };
  }
  if (ev.item) {
    const itemType = ev.item.type ?? ev.type ?? "item";
    if (itemType === "agent_message" && typeof ev.item.text === "string" && ev.item.text) {
      return { kind: "delta", phase: ev.type ?? "agent_message", text: ev.item.text };
    }
    if (itemType === "reasoning" && typeof ev.item.text === "string" && ev.item.text) {
      return { kind: "step", phase: "reasoning", text: ev.item.text };
    }
    if (
      itemType === "command_execution" ||
      itemType === "tool_call" ||
      itemType === "mcp_tool_call" ||
      itemType === "file_change"
    ) {
      const detail = ev.item.command ?? ev.item.name ?? ev.item.text ?? itemType;
      return { kind: "tool", phase: itemType, text: detail };
    }
    if (typeof ev.item.text === "string" && ev.item.text) {
      return { kind: "step", phase: itemType, text: ev.item.text };
    }
  }
  if (ev.type === "error" && typeof ev.message === "string" && ev.message) {
    return { kind: "status", phase: "error", text: ev.message };
  }
  return null;
}

export const codexAdapter: AgentAdapter = {
  driver: "codex",
  supportsSameProfileFork: false,
  async runTurn(input: AgentTurnInput): Promise<AgentTurnOutput> {
    const sandbox = resolveTurnSandboxConfig(input);
    const invocation = buildCodexInvocation(input, {
      outerSandboxActive: willApplyOsSandbox(sandbox),
    });
    let lineBuf = "";

    const res = await spawnProcess({
      program: invocation.program,
      args: invocation.args,
      cwd: input.cwd,
      env: buildTurnEnv(input),
      sandbox,
      timeoutMs: typeof input.profile.config?.timeoutMs === "number" ? input.profile.config.timeoutMs : 600_000,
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
              const parsed = extractCodexStreamChunk(line);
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
      const trailing = extractCodexStreamChunk(lineBuf);
      if (trailing) {
        input.onStream(trailing);
      }
    }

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
