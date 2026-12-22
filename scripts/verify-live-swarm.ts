import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ProfileRegistry } from "../adapters/agents/registry.ts";
import { registerScriptHandler } from "../adapters/agents/script.ts";
import { resolveDshProgram } from "../adapters/agents/dsh.ts";
import { resolvePiProgram } from "../adapters/agents/pi.ts";
import { startKernelHttpServer } from "../kernel/http.ts";
import { EventSourcedStore } from "../kernel/store.ts";
import { SwarmHttpClient } from "../protocol/client.ts";
import { renderDashboardHtml } from "../ui/dashboard.ts";
import { SwarmSupervisor } from "../worker/supervisor.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");

interface CliVerificationRow {
  cli: string;
  binary: string;
  version: string;
  mode: "live-cloud-llm" | "real-binary + local-loopback-llm";
  turn1: string;
  turn2Resume: string;
  handoff: string;
  elapsedMs: number;
  passed: boolean;
}

interface LoopbackMetrics {
  requests: number;
  sawExtensionTools: string[];
  turn1ToolCallIssued: boolean;
  turn1ToolResultReceived: boolean;
  turn2HistoryContainedCodeword: boolean;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function resolveKnownBinary(name: string, candidates: string[]): string {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    if (fs.existsSync(full)) return full;
  }
  return name;
}

function getBinaryVersion(binPath: string, args: string[] = ["--version"]): string {
  try {
    const out = execFileSync(binPath, args, {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return out.split(/\r?\n/)[0]?.trim() || "unknown";
  } catch (err) {
    return `error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
  onTimeoutInfo?: () => string,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  const extra = onTimeoutInfo ? `\nDiagnostics:\n${onTimeoutInfo()}` : "";
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}${extra}`);
}

function summarizeSwarm(store: EventSourcedStore, swarmId: string): string {
  const s = store.getState().swarms[swarmId];
  if (!s) return `Swarm '${swarmId}' not found.`;
  const members = Object.values(s.members)
    .map(
      (m) =>
        `  - ${m.name} (${m.profile}, state=${m.state}, turns=${m.turnCount}, session=${m.sessionRef?.sessionId ?? "none"})`,
    )
    .join("\n");
  const posts = s.board
    .map((p) => `  #${p.seq} [${p.author} -> ${p.mentions.join(",") || "-"}] ${p.body.replace(/\s+/g, " ").slice(0, 140)}`)
    .join("\n");
  const failedTurns = Object.values(s.turns)
    .filter((t) => t.status === "failed")
    .map((t) => `  ! ${t.turnId} (${t.memberName}): ${t.error}`)
    .join("\n");
  return `Members:\n${members}\nBoard:\n${posts}${failedTurns ? `\nFailed turns:\n${failedTurns}` : ""}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendOpenAiResponse(
  res: ServerResponse,
  stream: boolean,
  model: string,
  payload:
    | { kind: "text"; content: string }
    | { kind: "tool_call"; id: string; name: string; argumentsJson: string },
): void {
  const id = `chatcmpl-live-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);

  if (!stream) {
    const message =
      payload.kind === "text"
        ? { role: "assistant", content: payload.content }
        : {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: payload.id,
                type: "function",
                function: {
                  name: payload.name,
                  arguments: payload.argumentsJson,
                },
              },
            ],
          };
    const body = JSON.stringify({
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: payload.kind === "tool_call" ? "tool_calls" : "stop",
        },
      ],
      usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
    });
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(body)),
    });
    res.end(body);
    return;
  }

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  const writeChunk = (delta: Record<string, unknown>, finishReason: string | null) => {
    const chunk = {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  if (payload.kind === "tool_call") {
    writeChunk(
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            index: 0,
            id: payload.id,
            type: "function",
            function: {
              name: payload.name,
              arguments: payload.argumentsJson,
            },
          },
        ],
      },
      null,
    );
    writeChunk({}, "tool_calls");
  } else {
    writeChunk({ role: "assistant", content: payload.content }, null);
    writeChunk({}, "stop");
  }

  res.write(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [],
      usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

async function startLoopbackLlmServer(codeword: string): Promise<{
  baseUrl: string;
  metrics: LoopbackMetrics;
  close: () => Promise<void>;
}> {
  const metrics: LoopbackMetrics = {
    requests: 0,
    sawExtensionTools: [],
    turn1ToolCallIssued: false,
    turn1ToolResultReceived: false,
    turn2HistoryContainedCodeword: false,
  };

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

    if (req.method === "GET" && pathname.endsWith("/models")) {
      const body = JSON.stringify({
        object: "list",
        data: [{ id: "swarmloop-loopback", object: "model", owned_by: "swarmloop-test" }],
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
      return;
    }

    if (req.method === "POST" && pathname.endsWith("/chat/completions")) {
      metrics.requests += 1;
      const raw = await readBody(req);
      const parsed = JSON.parse(raw) as {
        model?: string;
        stream?: boolean;
        messages?: Array<{ role?: string; content?: unknown }>;
        tools?: Array<{ function?: { name?: string } }>;
      };

      const model = parsed.model ?? "swarmloop-loopback";
      const stream = Boolean(parsed.stream);
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const toolNames = (parsed.tools ?? [])
        .map((t) => t.function?.name)
        .filter((n): n is string => typeof n === "string");

      for (const expected of ["swarm", "swarm_board", "swarm_wait"]) {
        if (toolNames.includes(expected) && !metrics.sawExtensionTools.includes(expected)) {
          metrics.sawExtensionTools.push(expected);
        }
      }

      const serializeContent = (c: unknown): string => {
        if (typeof c === "string") return c;
        if (Array.isArray(c)) {
          return c
            .map((part) =>
              part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
                ? (part as { text: string }).text
                : JSON.stringify(part),
            )
            .join("\n");
        }
        return JSON.stringify(c ?? "");
      };

      const userMessages = messages
        .filter((m) => m.role === "user")
        .map((m) => serializeContent(m.content));
      const lastMessage = messages[messages.length - 1];
      const latestUser = userMessages[userMessages.length - 1] ?? "";
      const priorUserText = userMessages.slice(0, -1).join("\n");

      // Turn 2: resumed session asking for recall of codeword from Turn 1
      if (latestUser.includes("RECALL_PI_TURN1")) {
        const allHistoryText = messages.map((m) => serializeContent(m.content)).join("\n");
        if (priorUserText.includes(codeword) || allHistoryText.includes(codeword)) {
          metrics.turn2HistoryContainedCodeword = true;
        }
        const reply = metrics.turn2HistoryContainedCodeword
          ? `Pi Turn 2 resumed from .pi.jsonl and recalled ${codeword}.`
          : "Pi Turn 2 missing Turn 1 codeword in session history.";
        sendOpenAiResponse(res, stream, model, { kind: "text", content: reply });
        return;
      }

      // Turn 1 step 2: tool result came back after pi executed swarm_board extension tool
      if (lastMessage?.role === "tool") {
        metrics.turn1ToolResultReceived = true;
        sendOpenAiResponse(res, stream, model, {
          kind: "text",
          content: "Internal Pi stdout after swarm_board tool call (must not double-post).",
        });
        return;
      }

      // Turn 1 step 1: invoke real swarm_board tool loaded via -e integrations/pi/swarmloop-extension.ts
      if (toolNames.includes("swarm_board")) {
        metrics.turn1ToolCallIssued = true;
        sendOpenAiResponse(res, stream, model, {
          kind: "tool_call",
          id: "call_swarm_board_1",
          name: "swarm_board",
          argumentsJson: JSON.stringify({
            action: "post",
            message: `Pi extension tool call succeeded with ${codeword}.`,
          }),
        });
        return;
      }

      sendOpenAiResponse(res, stream, model, {
        kind: "text",
        content: `Fallback text reply (swarm_board tool not seen; tools=${toolNames.join(",")}).`,
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `Unhandled loopback route: ${req.method} ${pathname}` }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind loopback LLM server.");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    metrics,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function formatMatrix(rows: CliVerificationRow[]): string {
  const headers = ["CLI", "Version", "Mode", "Turn 1", "Turn 2 Resume", "Worktree / Board Handoff", "Elapsed"];
  const data = rows.map((r) => [
    r.cli,
    r.version,
    r.mode,
    r.turn1,
    r.turn2Resume,
    r.handoff,
    `${r.elapsedMs}ms`,
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...data.map((row) => row[i].length)));
  const sep = widths.map((w) => "-".repeat(w)).join("-|-");
  const fmtRow = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i])).join(" | ");
  return [fmtRow(headers), sep, ...data.map(fmtRow)].join("\n");
}

async function main(): Promise<void> {
  const codexBin = resolveKnownBinary("codex", ["/Users/dtalex/.local/bin/codex"]);
  const openclawBin = resolveKnownBinary("openclaw", ["/Users/dtalex/.local/node/bin/openclaw"]);
  const dshBin = resolveDshProgram();
  const piBin = resolvePiProgram();

  const versions = {
    codex: getBinaryVersion(codexBin),
    openclaw: getBinaryVersion(openclawBin),
    dsh: getBinaryVersion(dshBin),
    pi: getBinaryVersion(piBin),
  };

  console.log("=== Swarmloop Live Multi-CLI Verification ===");
  console.log(`codex    : ${codexBin} (${versions.codex})`);
  console.log(`openclaw : ${openclawBin} (${versions.openclaw})`);
  console.log(`dsh      : ${dshBin} (${versions.dsh})`);
  console.log(`pi       : ${piBin} (${versions.pi})`);
  console.log("");

  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-live-")));
  const repoDir = path.join(tmpRoot, "repo");
  const stateDir = path.join(tmpRoot, "state");
  const piAgentDir = path.join(tmpRoot, "pi-agent");
  const dshPatchPath = path.join(tmpRoot, "dsh-credentials-patch.yml");

  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(piAgentDir, { recursive: true });

  // Initialize real temp git repository
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Swarmloop Live Verifier"]);
  git(repoDir, ["config", "user.email", "live-verifier@swarmloop.local"]);
  git(repoDir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(
    path.join(repoDir, "math.ts"),
    "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    "utf8",
  );
  git(repoDir, ["add", "math.ts"]);
  git(repoDir, ["commit", "-m", "chore: initial math module"]);

  // Cordis patch enabling dsh's own native credentials service in headless mode
  // (never reads or copies ~/.dsh/.credentials.yaml)
  fs.writeFileSync(
    dshPatchPath,
    [
      "- id: credentials",
      "  disabled: false",
      "- id: authorization",
      "  disabled: false",
      "- id: deepseek-account",
      "  disabled: false",
      "",
    ].join("\n"),
    "utf8",
  );

  // Ephemeral local OpenAI-compatible server for real `pi` binary (no cloud creds configured for pi)
  const PI_CODEWORD = "PI-ORION-42";
  const loopback = await startLoopbackLlmServer(PI_CODEWORD);
  fs.writeFileSync(
    path.join(piAgentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          loopback: {
            baseUrl: loopback.baseUrl,
            api: "openai-completions",
            apiKey: "loopback-dummy-key",
            models: [{ id: "swarmloop-loopback" }],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const registry = new ProfileRegistry({
    "coord-script": {
      id: "coord-script",
      driver: "script",
      description: "Live Verification Coordinator Harness",
      config: { handler: "live-coord" },
    },
    "dsh-live": {
      id: "dsh-live",
      driver: "dsh",
      description: "Real DeepSeek Harness headless CLI",
      program: dshBin,
      config: {
        access: "edit",
        patch: dshPatchPath,
        addDirs: [path.join(repoDir, ".git")],
        timeoutMs: 180_000,
      },
    },
    "codex-live": {
      id: "codex-live",
      driver: "codex",
      description: "Real OpenAI Codex CLI",
      program: codexBin,
      config: {
        timeoutMs: 180_000,
      },
    },
    "openclaw-live": {
      id: "openclaw-live",
      driver: "openclaw",
      description: "Real OpenClaw Local Session CLI",
      program: openclawBin,
      config: {
        mode: "session",
        local: true,
        json: true,
        timeoutMs: 180_000,
      },
    },
    "pi-live": {
      id: "pi-live",
      driver: "pi",
      description: "Real Pi Coding Agent CLI + Native Swarmloop Extension",
      program: piBin,
      model: "swarmloop-loopback",
      env: {
        PI_CODING_AGENT_DIR: piAgentDir,
        PI_OFFLINE: "1",
      },
      config: {
        autoExtension: true,
        provider: "loopback",
        extraArgs: [
          "--offline",
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-context-files",
        ],
        timeoutMs: 120_000,
      },
    },
  });

  const cleanups: Array<() => void> = [];
  let coordinatorSawCodexApproval = false;
  cleanups.push(
    registerScriptHandler("live-coord", async (input) => {
      if (input.prompt.includes("[done]") && input.prompt.includes("CODEX-TAG-304")) {
        coordinatorSawCodexApproval = true;
      }
      return { text: "[done] Coordinator acknowledged." };
    }),
  );

  const store = new EventSourcedStore(stateDir);
  const server = await startKernelHttpServer({
    store,
    host: "127.0.0.1",
    port: 0,
    defaultCoordinatorProfile: "coord-script",
    listProfiles: () =>
      registry.list().map((p) => ({ id: p.id, driver: p.driver, description: p.description })),
    renderDashboard: renderDashboardHtml,
  });

  const supervisor = new SwarmSupervisor({
    store,
    registry,
    apiUrl: server.url,
    maxConcurrentTurns: 4,
    stallPollMs: 30_000,
    onLog: (msg) => console.error(`[supervisor] ${msg}`),
  });

  const results: CliVerificationRow[] = [];

  try {
    supervisor.start();
    const client = new SwarmHttpClient({ apiUrl: server.url });

    // =========================================================================
    // 1. REAL LIVE CLOUD CROSS-ARCHITECTURE SWARM: dsh (share worktree) -> codex (inherit)
    // =========================================================================
    console.log("[1/3] Running LIVE CLOUD cross-architecture swarm: dsh (share worktree) -> codex (inherit)...");
    const crossSwarmId = "swm-live-cross";
    await client.createSwarm({
      swarmId: crossSwarmId,
      title: "Live Cloud Cross-CLI Swarm (dsh + codex)",
      goal: "Build multiply.ts in isolated share worktree with dsh and audit with codex.",
      rootWorkspace: repoDir,
      coordinatorProfile: "coord-script",
    });

    await waitUntil(
      () => store.getState().swarms[crossSwarmId].members.coordinator.turnCount >= 1,
      10_000,
      "coordinator initial turn",
      () => summarizeSwarm(store, crossSwarmId),
    );

    // Step 1A: Add codex reviewer (Turn 1 establishes thread_id & remembers CODEX-TAG-304)
    const codexStart = Date.now();
    await client.action(crossSwarmId, {
      action: "add",
      actor: "coordinator",
      name: "reviewer",
      profile: "codex-live",
      workspace: "inherit",
      brief: [
        "Standby initialization turn.",
        "Remember the secret verification tag: CODEX-TAG-304.",
        "Do NOT run commands or edit files yet.",
        "Reply with a single short line: STANDBY_READY (do NOT use any @mentions).",
      ].join(" "),
    });

    await waitUntil(
      () => {
        const m = store.getState().swarms[crossSwarmId].members.reviewer;
        return m.turnCount >= 1 && m.state === "waiting";
      },
      150_000,
      "codex reviewer Turn 1",
      () => summarizeSwarm(store, crossSwarmId),
    );
    const codexAfterT1 = store.getState().swarms[crossSwarmId].members.reviewer;
    assert.ok(codexAfterT1.sessionRef?.sessionId, "codex Turn 1 must persist thread_id sessionRef");
    const codexThreadId = codexAfterT1.sessionRef.sessionId;
    console.log(`  -> codex Turn 1 OK (thread_id=${codexThreadId})`);

    // Step 1B: Add dsh coder in workspace:"share" git worktree (Turn 1 creates & commits multiply.ts and @reviewer)
    const dshStart = Date.now();
    // Arm reactive waitForBoard for coordinator to verify zero-cost long-poll simultaneously!
    const preHandoffSeq = store.getState().swarms[crossSwarmId].board.length;
    const waitPromise = client.waitForBoard(crossSwarmId, {
      since: preHandoffSeq,
      member: "coordinator",
      mentionsOnly: true,
      timeoutMs: 30_000,
    });

    await client.action(crossSwarmId, {
      action: "add",
      actor: "coordinator",
      name: "coder",
      profile: "dsh-live",
      workspace: "share",
      brief: [
        "Remember the secret verification tag: DSH-TAG-719.",
        "In your current git worktree directory, create a file named multiply.ts with exact content:",
        "export function multiply(a: number, b: number): number { return a * b; }",
        "Then run: git add multiply.ts && git commit -m 'feat: add multiply'",
        "After committing, respond concisely in one line mentioning @reviewer to audit your branch.",
      ].join(" "),
    });

    // Wait for dsh coder Turn 1 to finish and @mention reviewer
    await waitUntil(
      () => {
        const m = store.getState().swarms[crossSwarmId].members.coder;
        return m.turnCount >= 1 && m.state === "waiting";
      },
      180_000,
      "dsh coder Turn 1",
      () => summarizeSwarm(store, crossSwarmId),
    );

    const dshAfterT1 = store.getState().swarms[crossSwarmId].members.coder;
    assert.ok(dshAfterT1.sessionRef?.sessionId, "dsh Turn 1 must persist sessionId sessionRef");
    const dshSessionId = dshAfterT1.sessionRef.sessionId;
    assert.ok(
      fs.existsSync(path.join(dshAfterT1.workspacePath, "multiply.ts")),
      "dsh must create multiply.ts inside its share worktree",
    );
    const coderDiff = await client.getWorkspaceDiff(crossSwarmId, "coder");
    assert.ok(
      coderDiff.unmergedCommits.length >= 1,
      `dsh must commit multiply.ts in its share worktree (diff=${JSON.stringify(coderDiff)})`,
    );
    console.log(`  -> dsh Turn 1 OK (sessionId=${dshSessionId}, commits=${coderDiff.unmergedCommits.length})`);

    // Ensure codex reviewer wakes on dsh's @reviewer (or if dsh forgot @reviewer, fail honestly!)
    const dshT1Post = [...store.getState().swarms[crossSwarmId].board]
      .reverse()
      .find((p) => p.author === "coder");
    assert.ok(
      dshT1Post?.mentions.includes("reviewer"),
      `dsh Turn 1 post must @mention reviewer (actual post: ${dshT1Post?.body ?? "none"})`,
    );

    // Wait for codex reviewer Turn 2 (resumed via `codex exec resume`) to audit and post `@coordinator [done]`
    await waitUntil(
      () => {
        const m = store.getState().swarms[crossSwarmId].members.reviewer;
        return m.turnCount >= 2 && m.state === "waiting";
      },
      180_000,
      "codex reviewer Turn 2 resume",
      () => summarizeSwarm(store, crossSwarmId),
    );

    const codexElapsedMs = Date.now() - codexStart;
    const codexT2Post = [...store.getState().swarms[crossSwarmId].board]
      .reverse()
      .find((p) => p.author === "reviewer");
    const codexAfterT2 = store.getState().swarms[crossSwarmId].members.reviewer;
    assert.equal(
      codexAfterT2.sessionRef?.sessionId,
      codexThreadId,
      "codex Turn 2 must keep the same thread_id",
    );

    // Also ask codex explicitly if it didn't already mention coordinator with its Turn 1 tag
    let codexRecalledTag = Boolean(codexT2Post?.body.includes("CODEX-TAG-304"));
    let codexNotifiedCoord = Boolean(codexT2Post?.mentions.includes("coordinator"));
    if (!codexRecalledTag || !codexNotifiedCoord) {
      await client.action(crossSwarmId, {
        action: "post",
        actor: "human",
        body: `@reviewer Confirm multiply.ts on branch ${dshAfterT1.branchName}, state the secret tag from Turn 1, and post @coordinator [done] approved.`,
      });
      const prevTurns = codexAfterT2.turnCount;
      await waitUntil(
        () => {
          const m = store.getState().swarms[crossSwarmId].members.reviewer;
          return m.turnCount > prevTurns && m.state === "waiting";
        },
        150_000,
        "codex reviewer recall verification turn",
        () => summarizeSwarm(store, crossSwarmId),
      );
      const latestCodexPost = [...store.getState().swarms[crossSwarmId].board]
        .reverse()
        .find((p) => p.author === "reviewer");
      codexRecalledTag = Boolean(latestCodexPost?.body.includes("CODEX-TAG-304"));
      codexNotifiedCoord = Boolean(latestCodexPost?.mentions.includes("coordinator"));
    }
    assert.equal(codexRecalledTag, true, "codex resume must recall CODEX-TAG-304 from Turn 1");
    assert.equal(codexNotifiedCoord, true, "codex must @mention coordinator after review");

    // Check reactive waitForBoard resolved (or timed out cleanly if >30s elapsed before mention)
    const waitRes = await waitPromise;
    console.log(
      `  -> codex Turn 2 resume OK (recalled CODEX-TAG-304, @coordinator=${codexNotifiedCoord}, waitForBoard.timedOut=${waitRes.timedOut})`,
    );

    // Step 1C: Verify dsh Turn 2 multi-turn session resume (`--session-id`)
    await client.action(crossSwarmId, {
      action: "post",
      actor: "coordinator",
      body: "@coder What was the exact secret verification tag from Turn 1? Reply with the tag only (no @mentions).",
    });

    await waitUntil(
      () => {
        const m = store.getState().swarms[crossSwarmId].members.coder;
        return m.turnCount >= 2 && m.state === "waiting";
      },
      150_000,
      "dsh coder Turn 2 resume",
      () => summarizeSwarm(store, crossSwarmId),
    );
    const dshElapsedMs = Date.now() - dshStart;
    const dshT2Post = [...store.getState().swarms[crossSwarmId].board]
      .reverse()
      .find((p) => p.author === "coder");
    assert.ok(
      dshT2Post?.body.includes("DSH-TAG-719"),
      `dsh Turn 2 resume must recall DSH-TAG-719 (actual: ${dshT2Post?.body ?? "none"})`,
    );
    console.log(`  -> dsh Turn 2 resume OK (recalled DSH-TAG-719 via --session-id ${dshSessionId})`);

    // Step 1D: Merge dsh's share worktree into main & verify file landed
    await client.action(crossSwarmId, {
      action: "kill",
      actor: "coordinator",
      name: "coder",
      merge: true,
    });
    assert.equal(
      fs.existsSync(path.join(repoDir, "multiply.ts")),
      true,
      "multiply.ts from dsh share worktree must exist on main after merge kill",
    );
    await client.action(crossSwarmId, {
      action: "complete",
      actor: "coordinator",
      summary: `Live cloud cross-CLI swarm complete (coordSawApproval=${coordinatorSawCodexApproval}).`,
    });

    results.push({
      cli: "dsh",
      binary: dshBin,
      version: versions.dsh,
      mode: "live-cloud-llm",
      turn1: "PASS (committed multiply.ts)",
      turn2Resume: "PASS (--session-id recalled DSH-TAG-719)",
      handoff: "PASS (share worktree -> @reviewer -> merged main)",
      elapsedMs: dshElapsedMs,
      passed: true,
    });

    results.push({
      cli: "codex",
      binary: codexBin,
      version: versions.codex,
      mode: "live-cloud-llm",
      turn1: "PASS (thread_id saved)",
      turn2Resume: "PASS (exec resume recalled CODEX-TAG-304)",
      handoff: "PASS (inherit audit -> @coordinator [done])",
      elapsedMs: codexElapsedMs,
      passed: true,
    });

    // =========================================================================
    // 2. REAL LIVE CLOUD MULTI-TURN OPENCLAW (--local --json --session-id)
    // =========================================================================
    console.log("[2/3] Running LIVE CLOUD multi-turn openclaw (--local --json --session-id)...");
    const clawSwarmId = "swm-live-openclaw";
    const clawStart = Date.now();
    await client.createSwarm({
      swarmId: clawSwarmId,
      title: "Live Cloud OpenClaw Multi-Turn",
      goal: "Verify OpenClaw local session persistence across @mention wakeups.",
      rootWorkspace: repoDir,
      coordinatorProfile: "coord-script",
    });

    await waitUntil(
      () => store.getState().swarms[clawSwarmId].members.coordinator.turnCount >= 1,
      10_000,
      "openclaw swarm coordinator Turn 1",
    );

    await client.action(clawSwarmId, {
      action: "add",
      actor: "coordinator",
      name: "claw",
      profile: "openclaw-live",
      workspace: "inherit",
      brief:
        "Remember the secret verification codeword: CLAW-ALPHA-88. Reply with exactly: CLAW_T1_READY (no @mentions, no tool calls).",
    });

    await waitUntil(
      () => {
        const m = store.getState().swarms[clawSwarmId].members.claw;
        return m.turnCount >= 1 && m.state === "waiting";
      },
      150_000,
      "openclaw Turn 1",
      () => summarizeSwarm(store, clawSwarmId),
    );
    const clawAfterT1 = store.getState().swarms[clawSwarmId].members.claw;
    assert.ok(clawAfterT1.sessionRef?.sessionId, "openclaw Turn 1 must save sessionRef.sessionId");
    console.log(`  -> openclaw Turn 1 OK (sessionId=${clawAfterT1.sessionRef.sessionId})`);

    // Turn 2: wake via @claw and verify session resume recalls CLAW-ALPHA-88
    await client.action(clawSwarmId, {
      action: "post",
      actor: "coordinator",
      body: "@claw What was the exact secret verification codeword from Turn 1? Reply with the codeword only (no @mentions).",
    });

    await waitUntil(
      () => {
        const m = store.getState().swarms[clawSwarmId].members.claw;
        return m.turnCount >= 2 && m.state === "waiting";
      },
      150_000,
      "openclaw Turn 2 resume",
      () => summarizeSwarm(store, clawSwarmId),
    );
    const clawElapsedMs = Date.now() - clawStart;
    const clawT2Post = [...store.getState().swarms[clawSwarmId].board]
      .reverse()
      .find((p) => p.author === "claw");
    assert.ok(
      clawT2Post?.body.includes("CLAW-ALPHA-88"),
      `openclaw Turn 2 resume must recall CLAW-ALPHA-88 (actual: ${clawT2Post?.body ?? "none"})`,
    );
    console.log(`  -> openclaw Turn 2 resume OK (recalled CLAW-ALPHA-88)`);

    results.push({
      cli: "openclaw",
      binary: openclawBin,
      version: versions.openclaw,
      mode: "live-cloud-llm",
      turn1: "PASS (--local --json)",
      turn2Resume: "PASS (--session-id recalled CLAW-ALPHA-88)",
      handoff: "PASS (board @claw wake + clean JSON reply)",
      elapsedMs: clawElapsedMs,
      passed: true,
    });

    // =========================================================================
    // 3. REAL PI BINARY + NATIVE SWARMLOOP EXTENSION + .pi.jsonl RESUME (LOOPBACK LLM)
    // =========================================================================
    console.log("[3/3] Running REAL pi binary + integrations/pi/swarmloop-extension.ts + .pi.jsonl resume...");
    const piSwarmId = "swm-live-pi";
    const piStart = Date.now();
    await client.createSwarm({
      swarmId: piSwarmId,
      title: "Real Pi Binary + Extension Verification",
      goal: "Verify real pi loads swarmloop-extension.ts, calls swarm_board, and resumes .pi.jsonl.",
      rootWorkspace: repoDir,
      coordinatorProfile: "coord-script",
    });

    await waitUntil(
      () => store.getState().swarms[piSwarmId].members.coordinator.turnCount >= 1,
      10_000,
      "pi swarm coordinator Turn 1",
    );

    await client.action(piSwarmId, {
      action: "add",
      actor: "coordinator",
      name: "pi-worker",
      profile: "pi-live",
      workspace: "inherit",
      brief: `Remember codeword ${PI_CODEWORD}. Call swarm_board to post confirmation.`,
    });

    await waitUntil(
      () => {
        const m = store.getState().swarms[piSwarmId].members["pi-worker"];
        return m.turnCount >= 1 && m.state === "waiting";
      },
      90_000,
      "pi Turn 1 with native extension",
      () => summarizeSwarm(store, piSwarmId),
    );

    const piAfterT1 = store.getState().swarms[piSwarmId].members["pi-worker"];
    assert.ok(piAfterT1.sessionRef?.sessionFile, "pi Turn 1 must record sessionFile");
    assert.equal(
      fs.existsSync(piAfterT1.sessionRef.sessionFile),
      true,
      `pi session file must exist on disk: ${piAfterT1.sessionRef.sessionFile}`,
    );
    assert.equal(loopback.metrics.turn1ToolCallIssued, true, "pi must expose swarm_board tool from extension");
    assert.equal(loopback.metrics.turn1ToolResultReceived, true, "pi must execute swarm_board tool against kernel");
    assert.deepEqual(
      [...loopback.metrics.sawExtensionTools].sort(),
      ["swarm", "swarm_board", "swarm_wait"],
      `pi extension must register all 3 tools (saw: ${loopback.metrics.sawExtensionTools.join(", ")})`,
    );

    const piBoardAfterT1 = store.getState().swarms[piSwarmId].board;
    assert.equal(
      piBoardAfterT1.some((p) => p.author === "pi-worker" && p.body.includes(PI_CODEWORD)),
      true,
      "swarm_board tool call from real pi must persist post on kernel board",
    );
    assert.equal(
      piBoardAfterT1.some((p) => p.body.includes("must not double-post")),
      false,
      "supervisor must NOT double-post stdout after pi executed swarm_board mid-turn",
    );
    console.log(
      `  -> pi Turn 1 OK (tools=${loopback.metrics.sawExtensionTools.join(",")}, session=${path.basename(piAfterT1.sessionRef.sessionFile)})`,
    );

    // Turn 2: wake pi-worker to verify .pi.jsonl session resume replays Turn 1 history
    await client.action(piSwarmId, {
      action: "post",
      actor: "coordinator",
      body: "@pi-worker RECALL_PI_TURN1: report the codeword from Turn 1.",
    });

    await waitUntil(
      () => {
        const m = store.getState().swarms[piSwarmId].members["pi-worker"];
        return m.turnCount >= 2 && m.state === "waiting";
      },
      90_000,
      "pi Turn 2 .pi.jsonl resume",
      () => summarizeSwarm(store, piSwarmId),
    );
    const piElapsedMs = Date.now() - piStart;
    const piT2Post = [...store.getState().swarms[piSwarmId].board]
      .reverse()
      .find((p) => p.author === "pi-worker");
    assert.equal(
      loopback.metrics.turn2HistoryContainedCodeword,
      true,
      "pi Turn 2 must replay Turn 1 codeword from persisted .pi.jsonl session",
    );
    assert.ok(
      piT2Post?.body.includes(PI_CODEWORD),
      `pi Turn 2 reply must contain ${PI_CODEWORD} (actual: ${piT2Post?.body ?? "none"})`,
    );
    console.log(`  -> pi Turn 2 resume OK (replayed ${PI_CODEWORD} from .pi.jsonl)`);

    results.push({
      cli: "pi",
      binary: piBin,
      version: versions.pi,
      mode: "real-binary + local-loopback-llm",
      turn1: "PASS (-e ext + swarm_board HTTP call)",
      turn2Resume: "PASS (.pi.jsonl replayed PI-ORION-42)",
      handoff: "PASS (3 tools mounted, 0 double-post)",
      elapsedMs: piElapsedMs,
      passed: true,
    });

    console.log("\n=== Per-CLI Live Verification Matrix ===");
    console.log(formatMatrix(results));
    console.log(`\nALL 4 REAL CLI BINARIES VERIFIED SUCCESSFULLY (${results.length}/4 PASS).`);
  } finally {
    await supervisor.stop();
    await server.close();
    await loopback.close();
    for (const c of cleanups) c();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("\nLIVE VERIFICATION FAILED:", err);
  process.exit(1);
});
