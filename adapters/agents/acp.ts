import { spawn } from "node:child_process";
import {
  buildTurnEnv,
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
    const child = spawn(program, args, {
      cwd: input.cwd,
      env: buildTurnEnv(input),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stderrChunks: Buffer[] = [];
    child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));

    let nextId = 1;
    const pending = new Map<
      number,
      { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();
    const chunks: string[] = [];
    let buffer = "";

    const sendRequest = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const id = nextId++;
      const line = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(line, "utf8");
      });
    };

    const failAll = (err: Error) => {
      for (const [, p] of pending) {
        p.reject(err);
      }
      pending.clear();
    };

    child.on("error", (err) => failAll(err));
    child.on("close", (code) => {
      if (pending.size > 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        failAll(new Error(`ACP process exited prematurely (code=${String(code)}): ${stderr}`));
      }
    });

    child.stdout.on("data", (data: Buffer) => {
      buffer += data.toString("utf8");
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
            | { sessionUpdate?: string; content?: { type?: string; text?: string } }
            | undefined;
          if (update?.sessionUpdate === "agent_message_chunk" && update.content?.text) {
            chunks.push(update.content.text);
          }
        }
      }
    });

    try {
      await sendRequest("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "swarmloop", version: "0.1.0" },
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
      return {
        text: chunks.join(""),
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      try {
        child.stdin.end();
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  },
};
