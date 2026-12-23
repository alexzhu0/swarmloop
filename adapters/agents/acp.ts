import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { wrapCommandWithSandbox } from "../../workspace/sandbox.ts";
import {
  buildTurnEnv,
  classifyDriverError,
  killProcessGroup,
  registerTrackedTurnProcess,
  resolveTurnSandboxConfig,
  type AgentAdapter,
  type AgentTurnInput,
  type AgentTurnOutput,
} from "./types.ts";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

export const acpAdapter: AgentAdapter = {
  driver: "acp",
  supportsSameProfileFork: false,
  async runTurn(input: AgentTurnInput): Promise<AgentTurnOutput> {
    const cmd = input.profile.command;
    if (!cmd || cmd.length === 0) {
      return {
        text: "",
        error: `ACP profile '${input.profile.id}' requires a non-empty 'command' array (e.g. ["gemini", "--acp"]).`,
      };
    }

    const [program, ...args] = cmd;
    let launchProgram = program;
    let launchArgs = args;
    try {
      const wrapped = wrapCommandWithSandbox(program, args, resolveTurnSandboxConfig(input));
      launchProgram = wrapped.program;
      launchArgs = wrapped.args;
    } catch (err) {
      return {
        text: "",
        error: err instanceof Error ? err.message : String(err),
        errorKind: "fatal_crash",
      };
    }

    const child = spawn(launchProgram, launchArgs, {
      cwd: input.cwd,
      env: buildTurnEnv(input),
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    const releaseTrackedProc =
      input.stateDir && child.pid
        ? registerTrackedTurnProcess({
            stateDir: input.stateDir,
            childPid: child.pid,
            pgid: child.pid,
            swarmId: input.swarmId,
            memberName: input.memberName,
            turnId: input.turnId,
          })
        : () => {};

    const stderrChunks: Buffer[] = [];
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let wallTimer: ReturnType<typeof setTimeout> | undefined;
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelKillEscalation: (() => void) | undefined;
    let timedOut: "wall_clock" | "inactivity" | undefined;
    let killing = false;
    let terminationError: Error | null = null;
    let closed = false;

    let nextId = 1;
    const pending = new Map<
      number,
      { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();
    const chunks: string[] = [];
    let buffer = "";

    const triggerKill = (graceMs = 3_000) => {
      if (killing || closed) return;
      killing = true;
      cancelKillEscalation = killProcessGroup(child, graceMs);
    };

    const failAll = (err: Error) => {
      if (!terminationError) {
        terminationError = err;
      }
      for (const [, p] of pending) {
        p.reject(err);
      }
      pending.clear();
    };

    const timeoutMs =
      typeof input.profile.config?.timeoutMs === "number" ? input.profile.config.timeoutMs : 600_000;
    const inactivityTimeoutMs =
      typeof input.profile.config?.inactivityTimeoutMs === "number"
        ? input.profile.config.inactivityTimeoutMs
        : undefined;
    const killGraceMs =
      typeof input.profile.config?.killGraceMs === "number"
        ? input.profile.config.killGraceMs
        : 3_000;

    const resetInactivity = () => {
      if (!inactivityTimeoutMs || inactivityTimeoutMs <= 0) return;
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        timedOut = "inactivity";
        triggerKill(killGraceMs);
        failAll(new Error("ACP terminated due to streaming inactivity timeout"));
      }, inactivityTimeoutMs);
      inactivityTimer.unref?.();
    };

    const onAbort = () => {
      triggerKill(killGraceMs);
      failAll(new Error("ACP turn aborted"));
    };

    if (input.signal) {
      if (input.signal.aborted) {
        onAbort();
      } else {
        input.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    if (timeoutMs > 0 && !terminationError) {
      wallTimer = setTimeout(() => {
        timedOut = "wall_clock";
        triggerKill(killGraceMs);
        failAll(new Error("ACP terminated due to wall-clock timeout"));
      }, timeoutMs);
      wallTimer.unref?.();
    }

    child.stdin.on("error", () => {
      // Ignore EPIPE if child closes before write completes
    });

    child.stderr.on("data", (c: Buffer) => {
      stderrChunks.push(c);
      resetInactivity();
      const text = stderrDecoder.write(c);
      if (text) {
        input.onStream?.({ kind: "stderr", text });
      }
    });

    const sendRequest = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (terminationError) {
        return Promise.reject(terminationError);
      }
      const id = nextId++;
      const line = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(line, "utf8");
      });
    };

    const processStdoutLines = () => {
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const rawLine = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf("\n");
        if (!rawLine) continue;

        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(rawLine) as JsonRpcResponse;
        } catch {
          continue;
        }

        if (typeof msg.id === "number" && pending.has(msg.id)) {
          const waiter = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) {
            waiter.reject(new Error(msg.error.message ?? `ACP RPC error ${String(msg.error.code)}`));
          } else {
            waiter.resolve(msg.result ?? {});
          }
        } else if (msg.method === "session/update" && msg.params) {
          const update = msg.params.update as
            | {
                sessionUpdate?: string;
                title?: string;
                status?: string;
                kind?: string;
                content?: { type?: string; text?: string };
                entries?: Array<{ content?: string; status?: string }>;
              }
            | undefined;
          if (update?.sessionUpdate === "agent_message_chunk" && update.content?.text) {
            chunks.push(update.content.text);
            input.onStream?.({
              kind: "delta",
              phase: "agent_message_chunk",
              text: update.content.text,
            });
          } else if (update?.sessionUpdate === "agent_thought_chunk" && update.content?.text) {
            input.onStream?.({
              kind: "step",
              phase: "agent_thought_chunk",
              text: update.content.text,
            });
          } else if (
            update?.sessionUpdate === "tool_call" ||
            update?.sessionUpdate === "tool_call_update"
          ) {
            const label = [update.title, update.kind, update.status].filter(Boolean).join(" · ") || update.sessionUpdate;
            input.onStream?.({
              kind: "tool",
              phase: update.sessionUpdate,
              text: label,
            });
          } else if (update?.sessionUpdate === "plan") {
            const planText = Array.isArray(update.entries)
              ? update.entries
                  .map((e) => `${e.status ? `[${e.status}] ` : ""}${e.content ?? ""}`.trim())
                  .filter(Boolean)
                  .join("; ")
              : "plan updated";
            if (planText) {
              input.onStream?.({
                kind: "step",
                phase: "plan",
                text: planText,
              });
            }
          }
        }
      }
    };

    child.on("error", (err) => {
      releaseTrackedProc();
      failAll(err);
    });
    child.on("close", (code) => {
      closed = true;
      releaseTrackedProc();
      cancelKillEscalation?.();
      cancelKillEscalation = undefined;
      const remOut = stdoutDecoder.end();
      if (remOut) {
        buffer += remOut;
        processStdoutLines();
      }
      const remErr = stderrDecoder.end();
      if (remErr) {
        input.onStream?.({ kind: "stderr", text: remErr });
      }
      if (pending.size > 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        failAll(new Error(`ACP process exited prematurely (code=${String(code)}): ${stderr}`));
      }
    });

    child.stdout.on("data", (data: Buffer) => {
      resetInactivity();
      buffer += stdoutDecoder.write(data);
      processStdoutLines();
    });

    resetInactivity();
    try {
      await sendRequest("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "swarmloop", version: "1.0.1" },
      });

      let sessionId = input.sessionRef?.sessionId;
      if (sessionId) {
        try {
          await sendRequest("session/load", { sessionId, cwd: input.cwd, mcpServers: [] });
        } catch {
          sessionId = undefined;
        }
      }

      if (!sessionId) {
        const created = await sendRequest("session/new", { cwd: input.cwd, mcpServers: [] });
        sessionId = typeof created.sessionId === "string" ? created.sessionId : undefined;
      }

      const promptRes = await sendRequest("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: input.prompt }],
      });

      const finalText =
        chunks.join("").trim() ||
        (typeof promptRes.output === "string" ? promptRes.output : "");

      return {
        text: finalText,
        sessionRef: sessionId
          ? { profile: input.profile.id, sessionId }
          : null,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const classified = classifyDriverError({ error: message, stderr, timedOut });
      return {
        text: chunks.join(""),
        error: message,
        ...classified,
      };
    } finally {
      if (wallTimer) clearTimeout(wallTimer);
      if (inactivityTimer) clearTimeout(inactivityTimer);
      if (input.signal) {
        input.signal.removeEventListener("abort", onAbort);
      }
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (!closed && child.exitCode === null && child.signalCode === null) {
        triggerKill(500);
      } else {
        cancelKillEscalation?.();
        cancelKillEscalation = undefined;
      }
    }
  },
};
