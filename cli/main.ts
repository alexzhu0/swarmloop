import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadDefaultRegistry } from "../adapters/agents/registry.ts";
import { DesktopChannel, type ChannelNotifier } from "../adapters/channels/desktop.ts";
import { WebhookChannel, type WebhookTemplate } from "../adapters/channels/webhook.ts";
import { parseCardCallbackPayload } from "../adapters/channels/webhook-callback.ts";
import { isLoopbackHost, startKernelHttpServer } from "../kernel/http.ts";
import { EventSourcedStore } from "../kernel/store.ts";
import type { MemberArchetype, WorkspaceMode } from "../kernel/types.ts";
import { SwarmHttpClient } from "../protocol/client.ts";
import { renderDashboardHtml } from "../ui/dashboard.ts";
import { SwarmPullWorker } from "../worker/pull-worker.ts";
import { SwarmSupervisor } from "../worker/supervisor.ts";
import { parseSandboxMode } from "../workspace/sandbox.ts";
import { runDemo } from "./demo.ts";
import { formatDoctorReport, runDoctor } from "./doctor.ts";
import { runLogsCommand } from "./logs.ts";
import { startMcpStdioServer } from "./mcp.ts";

interface ParsedFlags {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

function parseArgs(argv: string[]): ParsedFlags {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      const key = arg.slice(2, eqIdx);
      const val = arg.slice(eqIdx + 1);
      addFlag(flags, key, val);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      addFlag(flags, key, next);
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { positionals, flags };
}

function addFlag(
  flags: Record<string, string | boolean | string[]>,
  key: string,
  value: string,
): void {
  const prev = flags[key];
  if (prev === undefined) {
    flags[key] = value;
  } else if (Array.isArray(prev)) {
    prev.push(value);
  } else if (typeof prev === "string") {
    flags[key] = [prev, value];
  } else {
    flags[key] = value;
  }
}

function getStr(flags: ParsedFlags["flags"], key: string): string | undefined {
  const val = flags[key];
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[val.length - 1];
  return undefined;
}

function optionValue(flags: ParsedFlags["flags"], key: string): string | undefined {
  const value = getStr(flags, key);
  if (flags[key] !== undefined && !value?.trim()) {
    throw new Error(`Missing value for --${key}.`);
  }
  return value;
}

function getArr(flags: ParsedFlags["flags"], key: string): string[] | undefined {
  const val = flags[key];
  if (Array.isArray(val)) return val;
  if (typeof val === "string") return [val];
  return undefined;
}

function printHelp(): void {
  console.log(`swarmloop — Cross-Architecture Portable Multi-Agent Swarm Kernel

Usage:
  swarmloop up [--host 127.0.0.1] [--port 7788] [--operator-token <tok>] [--webhook-secret <secret>] [--state-dir ~/.swarmloop] [--profiles profiles.json] [--sandbox auto|strict|off] [--snapshot-interval 100] [--no-supervisor] [--watchdog-ms 1000]
    Set SWARMLOOP_WEBHOOK_SECRET or --webhook-secret to enable signed POST /v1/webhooks/cards callbacks.
  swarmloop worker --api <url> [--operator-token <tok>] [--worker-id <id>] [--swarm <id>] [--member <name>] [--profile <p>] [--profiles profiles.json] [--state-dir <dir>] [--sandbox auto|strict|off] [--concurrency 4] [--lease-ms 60000] [--heartbeat-ms 20000] [--poll-ms 250]
  swarmloop doctor [--json]
  swarmloop demo
  swarmloop init --title "..." --goal "..." [--workspace .] [--coordinator pi|openclaw|claude|codex|dsh] [--max-session-tokens <N>] [--verify-command "<cmd>"]
  swarmloop add --swarm <id> --name <worker> --profile <profile> --brief "..." [--archetype author|verifier|coordinator] [--workspace inherit|share|branch] [--fork <member>] [--channel <ch>] [--owns "<glob>"] [--n 2] [--tasks "slice 1" --tasks "slice 2"]
  swarmloop post --swarm <id> [--as human|coordinator] [--channel main] "Message mentioning @member"
  swarmloop ask --swarm <id> --key <k> --title "..." --text "..." --options "Opt A" --options "Opt B"
  swarmloop answer --swarm <id> --card <cardId> --option "Opt A"
  swarmloop model --swarm <id> --name <worker|group|all> --profile <newProfile> [--model <m>] [--reason "..."]
  swarmloop kill --swarm <id> --name <worker|group> [--merge | --discard] [--verify-command "<cmd>"]
  swarmloop complete --swarm <id> --summary "..."
  swarmloop status [--swarm <id>]
  swarmloop board --swarm <id> [--since 0]
  swarmloop logs --swarm <id> [--lines 20] [--no-follow | --follow] [--api <url>] [--operator-token <tok>]
    Show recent events and follow live output until Ctrl+C. Use --no-follow for history only.
    Defaults to SWARMLOOP_API_URL and SWARMLOOP_OPERATOR_TOKEN when set.
  swarmloop wait --swarm <id> [--since 0] [--as <member>] [--all] [--timeout 30000]
  swarmloop why <swarmId> [turnId]
  swarmloop mcp
`);
}

export function loadOrCreateOperatorToken(stateDir: string): {
  token: string;
  tokenPath: string;
  created: boolean;
} {
  const resolvedStateDir = path.resolve(stateDir);
  const tokenPath = path.join(resolvedStateDir, "operator.token");
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length > 0) {
      try {
        fs.chmodSync(tokenPath, 0o600);
      } catch {
        // best-effort permission tightening
      }
      return { token: existing, tokenPath, created: false };
    }
  }
  fs.mkdirSync(resolvedStateDir, { recursive: true });
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tokenPath, 0o600);
  } catch {
    // best-effort permission tightening
  }
  return { token, tokenPath, created: true };
}

function makeClient(flags: ParsedFlags["flags"]): SwarmHttpClient {
  const apiUrl = getStr(flags, "api") ?? process.env.SWARMLOOP_API_URL ?? "http://127.0.0.1:7788";
  const token =
    getStr(flags, "token") ??
    getStr(flags, "operator-token") ??
    process.env.SWARMLOOP_TOKEN ??
    process.env.SWARMLOOP_OPERATOR_TOKEN;
  return new SwarmHttpClient({ apiUrl, token });
}

export async function runCli(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  const parsed = parseArgs(rest);
  const { flags, positionals } = parsed;

  switch (cmd) {
    case "doctor": {
      const report = runDoctor();
      if (flags.json === true) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReport(report));
      }
      if (!report.ok) {
        process.exitCode = 1;
      }
      return;
    }

    case "demo": {
      await runDemo();
      return;
    }

    case "mcp": {
      startMcpStdioServer({
        apiUrl: getStr(flags, "api"),
        token:
          getStr(flags, "token") ??
          getStr(flags, "operator-token") ??
          process.env.SWARMLOOP_TOKEN ??
          process.env.SWARMLOOP_OPERATOR_TOKEN,
        swarmId: getStr(flags, "swarm"),
      });
      return;
    }

    case "logs": {
      for (const key of ["follow", "no-follow"]) {
        if (flags[key] !== undefined && flags[key] !== true) {
          throw new Error(`--${key} does not take a value.`);
        }
      }
      if (flags.follow && flags["no-follow"]) {
        throw new Error("Choose either --follow or --no-follow.");
      }
      await runLogsCommand({
        swarmId: optionValue(flags, "swarm") ?? "",
        lines: optionValue(flags, "lines"),
        follow: flags["no-follow"] !== true,
        apiUrl: optionValue(flags, "api"),
        operatorToken: optionValue(flags, "operator-token"),
      });
      return;
    }

    case "up": {
      const host = getStr(flags, "host") ?? "127.0.0.1";
      const port = Number.parseInt(getStr(flags, "port") ?? process.env.SWARMLOOP_PORT ?? "7788", 10);
      const stateDir =
        getStr(flags, "state-dir") ??
        process.env.SWARMLOOP_STATE_DIR ??
        path.join(os.homedir(), ".swarmloop");
      const profilesFile = getStr(flags, "profiles");
      const defaultCoordinator = getStr(flags, "coordinator") ?? "pi";
      const webhookSecret = optionValue(flags, "webhook-secret") ?? process.env.SWARMLOOP_WEBHOOK_SECRET;
      // Agent subprocesses inherit the environment and must not receive the signing key.
      delete process.env.SWARMLOOP_WEBHOOK_SECRET;
      if (flags["operator-token"] === true) {
        throw new Error("Missing value for --operator-token.");
      }
      if (flags.sandbox === true) {
        throw new Error("Missing value for --sandbox (expected off, auto, or strict).");
      }
      if (flags["snapshot-interval"] === true) {
        throw new Error("Missing integer value for --snapshot-interval.");
      }
      if (flags["watchdog-ms"] === true) {
        throw new Error("Missing integer value for --watchdog-ms.");
      }
      const sandboxMode = parseSandboxMode(
        getStr(flags, "sandbox") ?? process.env.SWARMLOOP_SANDBOX_MODE,
        "auto",
      );
      const snapshotIntervalRaw =
        getStr(flags, "snapshot-interval") ?? process.env.SWARMLOOP_SNAPSHOT_INTERVAL;
      let snapshotIntervalEvents: number | undefined;
      if (snapshotIntervalRaw !== undefined) {
        const trimmed = snapshotIntervalRaw.trim();
        if (!/^\d+$/.test(trimmed)) {
          throw new Error(`Invalid integer value for --snapshot-interval: '${snapshotIntervalRaw}'`);
        }
        snapshotIntervalEvents = Number.parseInt(trimmed, 10);
      }
      const noSupervisor = flags["no-supervisor"] === true;
      const watchdogRaw = getStr(flags, "watchdog-ms") ?? process.env.SWARMLOOP_WATCHDOG_MS;
      let watchdogIntervalMs: number;
      if (watchdogRaw !== undefined) {
        const trimmed = watchdogRaw.trim();
        if (!/^\d+$/.test(trimmed)) {
          throw new Error(`Invalid integer value for --watchdog-ms: '${watchdogRaw}'`);
        }
        watchdogIntervalMs = Number.parseInt(trimmed, 10);
      } else {
        watchdogIntervalMs = noSupervisor ? 1000 : 0;
      }

      const registry = loadDefaultRegistry(stateDir, profilesFile);
      const store = new EventSourcedStore(stateDir, { snapshotIntervalEvents });
      const channels: ChannelNotifier[] = [
        new DesktopChannel({ enabled: flags["no-desktop"] !== true }),
      ];
      const webhookUrl = getStr(flags, "webhook-url") ?? process.env.SWARMLOOP_WEBHOOK_URL;
      if (webhookUrl) {
        const template = (getStr(flags, "webhook-template") ?? "generic") as WebhookTemplate;
        channels.push(new WebhookChannel({ url: webhookUrl, template }));
      }

      const explicitOperatorToken = (
        getStr(flags, "operator-token") ?? process.env.SWARMLOOP_OPERATOR_TOKEN
      )?.trim();
      let operatorToken: string | undefined;
      let operatorTokenPath: string | undefined;
      if (explicitOperatorToken) {
        operatorToken = explicitOperatorToken;
      } else if (!isLoopbackHost(host)) {
        const persisted = loadOrCreateOperatorToken(stateDir);
        operatorToken = persisted.token;
        operatorTokenPath = persisted.tokenPath;
      }

      const server = await startKernelHttpServer({
        store,
        host,
        port,
        operatorToken,
        webhookSecret: webhookSecret?.trim() ? webhookSecret : undefined,
        parseWebhookCardCallback: parseCardCallbackPayload,
        defaultCoordinatorProfile: defaultCoordinator,
        listProfiles: () =>
          registry.list().map((p) => ({
            id: p.id,
            driver: p.driver,
            description: p.description,
          })),
        renderDashboard: renderDashboardHtml,
        watchdogIntervalMs,
      });

      const supervisor = noSupervisor
        ? null
        : new SwarmSupervisor({
            store,
            registry,
            apiUrl: server.url,
            sandboxMode,
            channels,
            onLog: (msg) => console.error(`[swarmloop] ${msg}`),
          });
      supervisor?.start();

      console.log(`Swarmloop kernel + dashboard running at ${server.url}`);
      if (operatorToken) {
        const authenticatedUrl = `${server.url}/?token=${encodeURIComponent(operatorToken)}`;
        console.log(`Dashboard URL: ${authenticatedUrl}`);
        console.log(
          `Operator auth: enabled${operatorTokenPath ? ` (token file: ${operatorTokenPath})` : " (explicit token)"}`,
        );
      }
      console.log(`State ledger : ${store.ledgerPath}`);
      console.log(`Profiles     : ${registry.list().map((p) => p.id).join(", ")}`);
      console.log(`Sandbox mode : ${sandboxMode}`);
      if (!supervisor) {
        console.log(`Supervisor   : disabled (connect remote workers via 'swarmloop worker --api ${server.url}')`);
        console.log(
          `Watchdog     : ${watchdogIntervalMs > 0 ? `enabled (${watchdogIntervalMs}ms interval)` : "disabled"}`,
        );
      } else if (watchdogIntervalMs > 0) {
        console.log(`Watchdog     : enabled (${watchdogIntervalMs}ms interval)`);
      }

      const shutdown = async () => {
        console.log("\nShutting down swarmloop...");
        await supervisor?.stop();
        await server.close();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
      return;
    }

    case "worker": {
      const apiUrl = getStr(flags, "api") ?? process.env.SWARMLOOP_API_URL;
      if (!apiUrl) {
        throw new Error("Missing --api <url> (or SWARMLOOP_API_URL)");
      }
      let parsedApi: URL;
      try {
        parsedApi = new URL(apiUrl);
      } catch {
        throw new Error(`Invalid --api URL: '${apiUrl}'`);
      }
      if (parsedApi.protocol !== "http:" && parsedApi.protocol !== "https:") {
        throw new Error(`Unsupported --api URL protocol '${parsedApi.protocol}': expected http: or https:`);
      }
      const stateDir =
        getStr(flags, "state-dir") ??
        process.env.SWARMLOOP_STATE_DIR ??
        path.join(os.homedir(), ".swarmloop");
      const profilesFile = getStr(flags, "profiles");
      const registry = loadDefaultRegistry(stateDir, profilesFile);

      const parseOptionalInt = (key: string, minValue: number): number | undefined => {
        const raw = getStr(flags, key);
        if (raw === undefined) return undefined;
        const trimmed = raw.trim();
        if (!/^\d+$/.test(trimmed)) {
          throw new Error(`Invalid integer value for --${key}: '${raw}'`);
        }
        const n = Number.parseInt(trimmed, 10);
        if (!Number.isSafeInteger(n) || n < minValue) {
          throw new Error(`Flag --${key} must be an integer >= ${minValue} (got '${raw}')`);
        }
        return n;
      };

      if (flags.sandbox === true) {
        throw new Error("Missing value for --sandbox (expected off, auto, or strict).");
      }
      const sandboxMode = parseSandboxMode(
        getStr(flags, "sandbox") ?? process.env.SWARMLOOP_SANDBOX_MODE,
        "auto",
      );

      if (flags["operator-token"] === true) {
        throw new Error("Missing value for --operator-token.");
      }
      const workerToken = (
        getStr(flags, "operator-token") ??
        getStr(flags, "token") ??
        process.env.SWARMLOOP_OPERATOR_TOKEN ??
        process.env.SWARMLOOP_TOKEN
      )?.trim();

      const worker = new SwarmPullWorker({
        apiUrl,
        token: workerToken || undefined,
        registry,
        workerId: getStr(flags, "worker-id"),
        stateDir,
        swarmId: getStr(flags, "swarm") ?? process.env.SWARMLOOP_SWARM_ID,
        memberName: getStr(flags, "member"),
        profiles: getArr(flags, "profiles-filter") ?? getArr(flags, "profile"),
        maxConcurrentJobs: parseOptionalInt("concurrency", 1),
        pollIntervalMs: parseOptionalInt("poll-ms", 1),
        leaseMs: parseOptionalInt("lease-ms", 1),
        heartbeatIntervalMs: parseOptionalInt("heartbeat-ms", 0),
        sandboxMode,
        keepProcessAlive: true,
        onLog: (msg) => console.error(`[swarmloop-worker] ${msg}`),
      });

      worker.start();
      console.log(`Swarmloop HTTP pull-worker '${worker.workerId}' connected to ${apiUrl}`);
      console.log(`Profiles     : ${registry.list().map((p) => p.id).join(", ")}`);
      console.log(`Sandbox mode : ${sandboxMode}`);

      const shutdown = async () => {
        console.log(`\nShutting down pull-worker '${worker.workerId}'...`);
        await worker.stop();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
      return;
    }

    case "init": {
      const client = makeClient(flags);
      const goal = getStr(flags, "goal") ?? positionals.join(" ");
      if (!goal) throw new Error("Missing --goal");
      const title = getStr(flags, "title") ?? goal.slice(0, 48);
      const rootWorkspace = path.resolve(getStr(flags, "workspace") ?? process.cwd());
      const coordinatorProfile = getStr(flags, "coordinator") ?? "pi";
      const coordinatorModel = getStr(flags, "model");
      if (flags["max-session-tokens"] === true) {
        throw new Error("Missing integer value for --max-session-tokens.");
      }
      const maxSessionTokensRaw = getStr(flags, "max-session-tokens");
      let limits: { maxSessionInputTokens?: number } | undefined;
      if (maxSessionTokensRaw !== undefined) {
        const trimmed = maxSessionTokensRaw.trim();
        if (!/^\d+$/.test(trimmed) || Number.parseInt(trimmed, 10) < 1) {
          throw new Error(`Invalid --max-session-tokens value: '${maxSessionTokensRaw}'`);
        }
        limits = { maxSessionInputTokens: Number.parseInt(trimmed, 10) };
      }
      const res = await client.createSwarm({
        swarmId: getStr(flags, "swarm"),
        title,
        goal,
        rootWorkspace,
        coordinatorProfile,
        coordinatorModel,
        verifyCommand: getStr(flags, "verify-command"),
        limits,
      });
      console.log(JSON.stringify({ swarmId: res.swarmId, title: res.swarm.title, status: res.swarm.status }, null, 2));
      return;
    }

    case "add": {
      const client = makeClient(flags);
      const swarmId = getStr(flags, "swarm") ?? process.env.SWARMLOOP_SWARM_ID;
      if (!swarmId) throw new Error("Missing --swarm");
      const name = getStr(flags, "name");
      const brief = getStr(flags, "brief");
      if (!name || !brief) throw new Error("Missing --name or --brief");
      const nStr = getStr(flags, "n");
      const res = await client.action(swarmId, {
        action: "add",
        actor: getStr(flags, "as"),
        name,
        archetype: getStr(flags, "archetype") as MemberArchetype | undefined,
        brief,
        profile: getStr(flags, "profile"),
        model: getStr(flags, "model"),
        workspace: (getStr(flags, "workspace") as WorkspaceMode | undefined) ?? "inherit",
        fork: getStr(flags, "fork"),
        channels: getArr(flags, "channels") ?? getArr(flags, "channel"),
        owns: getArr(flags, "owns"),
        n: nStr ? Number.parseInt(nStr, 10) : undefined,
        tasks: getArr(flags, "tasks"),
      });
      console.log(JSON.stringify(res.result ?? { ok: true }, null, 2));
      return;
    }

    case "post": {
      const client = makeClient(flags);
      const swarmId = getStr(flags, "swarm") ?? process.env.SWARMLOOP_SWARM_ID;
      if (!swarmId) throw new Error("Missing --swarm");
      const body = getStr(flags, "message") ?? positionals.join(" ");
      if (!body) throw new Error("Missing message body");
      const res = await client.action(swarmId, {
        action: "post",
        actor: getStr(flags, "as"),
        body,
        channel: getStr(flags, "channel"),
      });
      console.log(JSON.stringify({ ok: res.ok }, null, 2));
      return;
    }

    case "ask": {
      const client = makeClient(flags);
      const swarmId = getStr(flags, "swarm") ?? process.env.SWARMLOOP_SWARM_ID;
      if (!swarmId) throw new Error("Missing --swarm");
      const res = await client.action(swarmId, {
        action: "ask",
        actor: getStr(flags, "as"),
        key: getStr(flags, "key") ?? "decision",
        title: getStr(flags, "title") ?? "Decision Needed",
        text: getStr(flags, "text") ?? "",
        options: getArr(flags, "options") ?? [],
      });
      console.log(JSON.stringify({ ok: res.ok }, null, 2));
      return;
    }

    case "answer": {
      const client = makeClient(flags);
      const swarmId = getStr(flags, "swarm") ?? process.env.SWARMLOOP_SWARM_ID;
      const cardId = getStr(flags, "card");
      const selectedOption = getStr(flags, "option");
      if (!swarmId || !cardId || !selectedOption) {
        throw new Error("Missing --swarm, --card, or --option");
      }
      const res = await client.action(swarmId, {
        action: "answer",
        cardId,
        selectedOption,
        answeredBy: getStr(flags, "by") ?? "human",
        comment: getStr(flags, "comment"),
      });
      console.log(JSON.stringify({ ok: res.ok }, null, 2));
      return;
    }

    case "model": {
      const client = makeClient(flags);
      const swarmId = getStr(flags, "swarm") ?? process.env.SWARMLOOP_SWARM_ID;
      const name = getStr(flags, "name");
      const profile = getStr(flags, "profile");
      if (!swarmId || !name || !profile) throw new Error("Missing --swarm, --name, or --profile");
      const res = await client.action(swarmId, {
        action: "model",
        actor: getStr(flags, "as"),
        name,
        profile,
        model: getStr(flags, "model"),
        reason: getStr(flags, "reason"),
      });
      console.log(JSON.stringify({ ok: res.ok }, null, 2));
      return;
    }

    case "kill": {
      const client = makeClient(flags);
      const swarmId = getStr(flags, "swarm") ?? process.env.SWARMLOOP_SWARM_ID;
      const name = getStr(flags, "name");
      if (!swarmId || !name) throw new Error("Missing --swarm or --name");
      const res = await client.action(swarmId, {
        action: "kill",
        actor: getStr(flags, "as"),
        name,
        merge: flags.merge === true,
        discard: flags.discard === true,
        reason: getStr(flags, "reason"),
        verifyCommand: getStr(flags, "verify-command"),
      });
      console.log(JSON.stringify(res.result ?? { ok: true }, null, 2));
      return;
    }

    case "complete": {
      const client = makeClient(flags);
      const swarmId = getStr(flags, "swarm") ?? process.env.SWARMLOOP_SWARM_ID;
      if (!swarmId) throw new Error("Missing --swarm");
      const summary = getStr(flags, "summary") ?? (positionals.join(" ").trim() || "Completed");
      const res = await client.action(swarmId, {
        action: "complete",
        actor: getStr(flags, "as"),
        summary,
      });
      console.log(JSON.stringify({ ok: res.ok }, null, 2));
      return;
    }

    case "status": {
      const client = makeClient(flags);
      const swarmId = getStr(flags, "swarm") ?? positionals[0] ?? process.env.SWARMLOOP_SWARM_ID;
      if (swarmId) {
        const swarm = await client.getSwarm(swarmId);
        console.log(JSON.stringify(swarm, null, 2));
      } else {
        const state = await client.getState();
        const summary = Object.values(state.swarms).map((s) => ({
          swarmId: s.swarmId,
          title: s.title,
          status: s.status,
          members: Object.keys(s.members).length,
          posts: s.board.length,
          openCards: Object.values(s.cards).filter((c) => c.status === "open").length,
        }));
        console.log(JSON.stringify(summary, null, 2));
      }
      return;
    }

    case "board": {
      const client = makeClient(flags);
      const swarmId = getStr(flags, "swarm") ?? positionals[0] ?? process.env.SWARMLOOP_SWARM_ID;
      if (!swarmId) throw new Error("Missing --swarm");
      const since = Number.parseInt(getStr(flags, "since") ?? "0", 10);
      const swarm = await client.getSwarm(swarmId);
      for (const post of swarm.board.filter((p) => p.seq > since)) {
        const chTag = post.channel && post.channel !== "main" ? ` #${post.channel}` : "";
        console.log(`#${post.seq} [${post.author}${chTag} · ${post.kind} · hop=${post.causalHop}] ${post.body}`);
      }
      return;
    }

    case "wait": {
      const client = makeClient(flags);
      const swarmId = getStr(flags, "swarm") ?? positionals[0] ?? process.env.SWARMLOOP_SWARM_ID;
      if (!swarmId) throw new Error("Missing --swarm");
      const since = Number.parseInt(getStr(flags, "since") ?? "0", 10);
      const member = getStr(flags, "as") ?? getStr(flags, "member");
      const timeoutStr = getStr(flags, "timeout") ?? getStr(flags, "timeout-ms");
      const timeoutMs = timeoutStr !== undefined ? Number.parseInt(timeoutStr, 10) : 30_000;
      const mentionsOnly = flags.all === true ? false : member ? true : false;
      const res = await client.waitForBoard(swarmId, {
        since,
        member,
        mentionsOnly,
        timeoutMs,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "why": {
      const client = makeClient(flags);
      const swarmId = positionals[0] ?? getStr(flags, "swarm") ?? process.env.SWARMLOOP_SWARM_ID;
      const turnId = positionals[1] ?? getStr(flags, "turn");
      if (!swarmId) throw new Error("Usage: swarmloop why <swarmId> [turnId]");
      const res = await client.getWhy(swarmId, turnId);
      console.log(res.text);
      return;
    }

    default:
      throw new Error(`Unknown command '${cmd}'. Run 'swarmloop --help' for usage.`);
  }
}
