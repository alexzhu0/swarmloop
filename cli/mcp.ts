import { SwarmHttpClient } from "../protocol/client.ts";
import type { MemberArchetype, WorkspaceMode } from "../kernel/types.ts";

export interface McpJsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpJsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export const MCP_TOOLS = [
  {
    name: "swarm",
    description:
      "Manage the multi-agent swarm roster, channels, and lifecycle: status, models, add (single, n copies, or sharded tasks, with optional git worktree isolation, fork, or channels), model (hot-swap runtime profile/model), kill (single or group prefix with landing check / merge), title, channel (create/subscribe/unsubscribe/archive/list), and complete.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "models", "add", "model", "kill", "title", "channel", "complete"],
          description: "Swarm lifecycle action to perform.",
        },
        swarmId: {
          type: "string",
          description: "Target swarm ID (defaults to SWARMLOOP_SWARM_ID env var).",
        },
        name: {
          type: "string",
          description: "Roster member name (or base name for n/tasks, or 'all' for model switch).",
        },
        archetype: {
          type: "string",
          enum: ["coordinator", "author", "verifier"],
          description: "Optional role archetype for action:'add' (coordinator, author, or read-only verifier).",
        },
        brief: {
          type: "string",
          description: "Public brief posted on the board when adding workers.",
        },
        profile: {
          type: "string",
          description: "Runtime agent profile (e.g. pi, openclaw, claude, codex, gemini-acp, opencode-acp).",
        },
        model: {
          type: "string",
          description: "Optional model override for the runtime profile.",
        },
        workspace: {
          type: "string",
          enum: ["inherit", "share", "branch"],
          description: "Workspace isolation mode: inherit (shared), share (git worktree), branch (git clone).",
        },
        fork: {
          type: "string",
          description: "Optional existing member name to fork context/session from.",
        },
        channels: {
          type: "array",
          items: { type: "string" },
          description: "Optional area channels to subscribe new workers to (for action:'add').",
        },
        owns: {
          type: "array",
          items: { type: "string" },
          description: "Optional file-glob ownership boundaries enforced by Stop-Hooks (for action:'add').",
        },
        op: {
          type: "string",
          enum: ["create", "subscribe", "unsubscribe", "archive", "list"],
          description: "Channel operation (for action:'channel').",
        },
        channel: {
          type: "string",
          description: "Channel name without '#' (for action:'channel').",
        },
        topic: {
          type: "string",
          description: "Channel topic description (for action:'channel', op:'create').",
        },
        member: {
          type: "string",
          description: "Target member name (for action:'channel', op:'subscribe'|'unsubscribe').",
        },
        n: {
          type: "integer",
          description: "Number of homogeneous worker copies to spawn (<name>-1..<name>-<n>).",
        },
        tasks: {
          type: "array",
          items: { type: "string" },
          description: "Per-worker task slices (<name>-1..<name>-<k>).",
        },
        merge: {
          type: "boolean",
          description: "For kill: cleanly merge worker worktree branch into root workspace before deletion.",
        },
        verifyCommand: {
          type: "string",
          description: "Optional shell command run as an integration check before accepting a merge on kill.",
        },
        discard: {
          type: "boolean",
          description: "For kill: force discard unmerged changes and delete workspace.",
        },
        title: {
          type: "string",
          description: "New swarm title (for action:'title').",
        },
        summary: {
          type: "string",
          description: "Final completion summary (for action:'complete').",
        },
        reason: {
          type: "string",
          description: "Reason for model switch or kill.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "swarm_board",
    description:
      "Interact with the shared swarm message board: post updates with @mentions to wake sleeping members, read board history since a sequence number, or ask a human approval card ('批奏折') and pause at zero idle cost.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["post", "read", "ask"],
        },
        swarmId: {
          type: "string",
          description: "Target swarm ID (defaults to SWARMLOOP_SWARM_ID env var).",
        },
        message: {
          type: "string",
          description: "Message body to post on the shared board (use @name, @group, or @#channel to wake members).",
        },
        channel: {
          type: "string",
          description: "Optional channel name (default 'main') for post, or filter channel for read.",
        },
        mentions: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit member names to mention.",
        },
        sinceSeq: {
          type: "integer",
          description: "For read: return board posts with seq > sinceSeq.",
        },
        key: {
          type: "string",
          description: "For ask: short machine key for the approval card.",
        },
        title: {
          type: "string",
          description: "For ask: concise card title.",
        },
        text: {
          type: "string",
          description: "For ask: context and trade-offs for the human decision.",
        },
        options: {
          type: "array",
          items: { type: "string" },
          description: "For ask: selectable decision options.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "swarm_wait",
    description:
      "Sleep at zero cost until new matching board posts arrive after `since` (reactive long-poll, capped at 30000ms). Returns immediately if matching posts already exist.",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: {
          type: "string",
          description: "Target swarm ID (defaults to SWARMLOOP_SWARM_ID env var).",
        },
        since: {
          type: "integer",
          description: "Highest board sequence number already seen (returns posts with seq > since).",
        },
        member: {
          type: "string",
          description: "Optional member name to scope channel visibility and @mention matching.",
        },
        mentionsOnly: {
          type: "boolean",
          description: "When true (default when member is set), wake only on posts mentioning the member.",
        },
        timeoutMs: {
          type: "integer",
          description: "Maximum wait time in milliseconds (capped at 30000).",
        },
      },
      required: ["since"],
    },
  },
] as const;

export interface McpRuntimeContext {
  client: SwarmHttpClient;
  defaultSwarmId?: string;
}

export async function executeSwarmToolCall(
  ctx: McpRuntimeContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError?: boolean }> {
  const swarmId =
    (typeof args.swarmId === "string" && args.swarmId.trim()) ||
    ctx.defaultSwarmId ||
    process.env.SWARMLOOP_SWARM_ID;

  try {
    if (toolName === "swarm") {
      const action = String(args.action ?? "");
      if (action === "models") {
        const res = await ctx.client.getProfiles();
        return { text: JSON.stringify(res.profiles, null, 2) };
      }
      if (!swarmId) {
        return {
          text: "Missing swarmId (provide swarmId argument or set SWARMLOOP_SWARM_ID).",
          isError: true,
        };
      }
      switch (action) {
        case "status": {
          const swarm = await ctx.client.getSwarm(swarmId);
          const roster = Object.values(swarm.members).map((m) => ({
            name: m.name,
            role: m.role,
            archetype: m.archetype,
            profile: m.profile,
            model: m.model,
            state: m.state,
            workspaceMode: m.workspaceMode,
            branchName: m.branchName,
            channels: m.channels,
            turnCount: m.turnCount,
          }));
          return {
            text: JSON.stringify(
              {
                swarmId: swarm.swarmId,
                title: swarm.title,
                status: swarm.status,
                channels: Object.values(swarm.channels ?? {}),
                roster,
                openCards: Object.values(swarm.cards).filter((c) => c.status === "open"),
                boardLength: swarm.board.length,
              },
              null,
              2,
            ),
          };
        }
        case "add": {
          const res = await ctx.client.action(swarmId, {
            action: "add",
            name: String(args.name ?? ""),
            archetype:
              typeof args.archetype === "string"
                ? (args.archetype as MemberArchetype)
                : undefined,
            brief: String(args.brief ?? ""),
            profile: typeof args.profile === "string" ? args.profile : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            workspace: (args.workspace as WorkspaceMode | undefined) ?? "inherit",
            fork: typeof args.fork === "string" ? args.fork : undefined,
            channels: Array.isArray(args.channels) ? args.channels.map(String) : undefined,
            owns: Array.isArray(args.owns) ? args.owns.map(String) : undefined,
            n: typeof args.n === "number" ? args.n : undefined,
            tasks: Array.isArray(args.tasks) ? args.tasks.map(String) : undefined,
          });
          return { text: JSON.stringify(res.result ?? { ok: true }, null, 2) };
        }
        case "model": {
          const res = await ctx.client.action(swarmId, {
            action: "model",
            name: String(args.name ?? ""),
            profile: String(args.profile ?? ""),
            model: typeof args.model === "string" ? args.model : undefined,
            reason: typeof args.reason === "string" ? args.reason : undefined,
          });
          return { text: JSON.stringify({ ok: res.ok }, null, 2) };
        }
        case "kill": {
          const res = await ctx.client.action(swarmId, {
            action: "kill",
            name: String(args.name ?? ""),
            merge: Boolean(args.merge),
            discard: Boolean(args.discard),
            reason: typeof args.reason === "string" ? args.reason : undefined,
            verifyCommand: typeof args.verifyCommand === "string" ? args.verifyCommand : undefined,
          });
          return { text: JSON.stringify(res.result ?? { ok: true }, null, 2) };
        }
        case "title": {
          await ctx.client.action(swarmId, {
            action: "title",
            title: String(args.title ?? ""),
          });
          return { text: JSON.stringify({ ok: true }) };
        }
        case "channel": {
          const op = String(args.op ?? "list") as
            | "create"
            | "subscribe"
            | "unsubscribe"
            | "archive"
            | "list";
          const res = await ctx.client.action(swarmId, {
            action: "channel",
            op,
            channel: typeof args.channel === "string" ? args.channel : undefined,
            topic: typeof args.topic === "string" ? args.topic : undefined,
            member: typeof args.member === "string" ? args.member : undefined,
          });
          return { text: JSON.stringify(res.result ?? { ok: res.ok }, null, 2) };
        }
        case "complete": {
          await ctx.client.action(swarmId, {
            action: "complete",
            summary: String(args.summary ?? "Completed"),
          });
          return { text: JSON.stringify({ ok: true }) };
        }
        default:
          return { text: `Unknown swarm action '${action}'.`, isError: true };
      }
    }

    if (toolName === "swarm_board") {
      if (!swarmId) {
        return {
          text: "Missing swarmId (provide swarmId argument or set SWARMLOOP_SWARM_ID).",
          isError: true,
        };
      }
      const action = String(args.action ?? "");
      if (action === "read") {
        const swarm = await ctx.client.getSwarm(swarmId);
        const sinceSeq = typeof args.sinceSeq === "number" ? args.sinceSeq : 0;
        const filterChannel =
          typeof args.channel === "string" && args.channel.trim()
            ? args.channel.trim().replace(/^#/, "")
            : undefined;
        const posts = swarm.board.filter(
          (p) => p.seq > sinceSeq && (!filterChannel || (p.channel || "main") === filterChannel),
        );
        return { text: JSON.stringify(posts, null, 2) };
      }
      if (action === "post") {
        await ctx.client.action(swarmId, {
          action: "post",
          body: String(args.message ?? ""),
          channel: typeof args.channel === "string" ? args.channel : undefined,
          mentions: Array.isArray(args.mentions) ? args.mentions.map(String) : undefined,
        });
        return { text: JSON.stringify({ ok: true }) };
      }
      if (action === "ask") {
        await ctx.client.action(swarmId, {
          action: "ask",
          key: String(args.key ?? "decision"),
          title: String(args.title ?? "Decision Needed"),
          text: String(args.text ?? ""),
          options: Array.isArray(args.options) ? args.options.map(String) : [],
        });
        return {
          text: JSON.stringify({
            ok: true,
            note: "Approval card posted. Exit your turn cleanly; you will resume automatically once the human answers.",
          }),
        };
      }
      return { text: `Unknown swarm_board action '${action}'.`, isError: true };
    }

    if (toolName === "swarm_wait") {
      if (!swarmId) {
        return {
          text: "Missing swarmId (provide swarmId argument or set SWARMLOOP_SWARM_ID).",
          isError: true,
        };
      }
      const since = typeof args.since === "number" ? args.since : 0;
      const res = await ctx.client.waitForBoard(swarmId, {
        since,
        member: typeof args.member === "string" ? args.member : undefined,
        mentionsOnly: typeof args.mentionsOnly === "boolean" ? args.mentionsOnly : undefined,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
      });
      return { text: JSON.stringify(res, null, 2) };
    }

    return { text: `Unknown MCP tool '${toolName}'.`, isError: true };
  } catch (err) {
    return {
      text: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  }
}

export async function handleMcpMessage(
  req: McpJsonRpcRequest,
  ctx: McpRuntimeContext,
): Promise<McpJsonRpcResponse | null> {
  if (req.method === "notifications/initialized" || req.id === undefined) {
    return null;
  }
  const id = req.id ?? null;

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "swarmloop", version: "0.1.0" },
      },
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (req.method === "tools/call") {
    const params = req.params ?? {};
    const name = String(params.name ?? "");
    const args =
      typeof params.arguments === "object" && params.arguments !== null
        ? (params.arguments as Record<string, unknown>)
        : {};
    const outcome = await executeSwarmToolCall(ctx, name, args);
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: outcome.text }],
        isError: outcome.isError ?? false,
      },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

export function startMcpStdioServer(options?: {
  apiUrl?: string;
  token?: string;
  swarmId?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}): void {
  const apiUrl = options?.apiUrl ?? process.env.SWARMLOOP_API_URL ?? "http://127.0.0.1:7788";
  const token =
    options?.token ?? process.env.SWARMLOOP_TOKEN ?? process.env.SWARMLOOP_OPERATOR_TOKEN;
  const ctx: McpRuntimeContext = {
    client: new SwarmHttpClient({ apiUrl, token }),
    defaultSwarmId: options?.swarmId ?? process.env.SWARMLOOP_SWARM_ID,
  };

  const input: NodeJS.ReadableStream = options?.input ?? process.stdin;
  const output: NodeJS.WritableStream = options?.output ?? process.stdout;
  let buffer = Buffer.alloc(0);
  let framing: "unknown" | "jsonl" | "content-length" = "unknown";

  const sendReply = (resp: McpJsonRpcResponse) => {
    const json = JSON.stringify(resp);
    if (framing === "content-length") {
      const frame = `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`;
      output.write(frame);
    } else {
      output.write(json + "\n");
    }
  };

  const processMessageText = async (raw: string) => {
    let req: McpJsonRpcRequest;
    try {
      req = JSON.parse(raw) as McpJsonRpcRequest;
    } catch {
      return;
    }
    const resp = await handleMcpMessage(req, ctx);
    if (resp) {
      sendReply(resp);
    }
  };

  const drain = () => {
    while (buffer.length > 0) {
      if (framing === "unknown") {
        const preview = buffer.toString("utf8", 0, Math.min(buffer.length, 32)).trimStart();
        if (preview.length === 0) {
          buffer = Buffer.alloc(0);
          return;
        }
        framing = preview.toLowerCase().startsWith("content-length:") ? "content-length" : "jsonl";
      }

      if (framing === "content-length") {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerText = buffer.subarray(0, headerEnd).toString("utf8");
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const length = Number.parseInt(match[1], 10);
        const totalNeeded = headerEnd + 4 + length;
        if (buffer.length < totalNeeded) return;
        const body = buffer.subarray(headerEnd + 4, totalNeeded).toString("utf8");
        buffer = buffer.subarray(totalNeeded);
        void processMessageText(body);
      } else {
        const nl = buffer.indexOf("\n");
        if (nl === -1) return;
        const line = buffer.subarray(0, nl).toString("utf8").trim();
        buffer = buffer.subarray(nl + 1);
        if (line) {
          void processMessageText(line);
        }
      }
    }
  };

  input.on("data", (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    buffer = Buffer.concat([buffer, buf]);
    drain();
  });
}
