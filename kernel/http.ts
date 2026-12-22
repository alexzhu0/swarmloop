import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { expandMemberNames, isGroupMemberMatch, isValidMemberName } from "./mentions.ts";
import {
  explainWhy,
  findClaimedTurnById,
  getMemberByTurnTokenHash,
  isPostVisibleToMember,
  listReadyMembers,
} from "./query.ts";
import { type EventSourcedStore, hashTurnToken } from "./store.ts";
import {
  KernelDecisionError,
  type AddMemberProvisionedSpec,
  type BoardPost,
  type ChannelOp,
  type LedgerEvent,
  type MemberState,
  type SessionRef,
  type SwarmLimits,
  type SwarmState,
  type TokenUsage,
  type TurnErrorKind,
  type TurnRecord,
  type TurnStreamEvent,
  type TurnStreamKind,
  type WorkspaceMode,
} from "./types.ts";
import {
  isRecord,
  optionalBoolean,
  optionalPositiveInt,
  optionalString,
  optionalStringArray,
  parseOptionalMemberArchetype,
  parseWorkspaceMode,
  requireString,
  ValidationError,
} from "../protocol/schema.ts";
import { writeUntrustedDataFile } from "../protocol/receipt.ts";
import {
  cleanupWorkspaceFiles,
  inspectWorkspaceLanding,
  provisionWorkspace,
  resolveRealPath,
  teardownWorkspaceAsync,
  WorkspaceError,
} from "../workspace/git-worktree.ts";
import { evaluateTurnStopHooks, isDoneClaimText } from "../worker/stop-hooks.ts";

export interface ProfileSummary {
  id: string;
  driver: string;
  description: string;
}

export interface WebhookCardCallbackPayload {
  swarmId: string;
  cardId: string;
  selectedOption: string;
  answeredBy?: string;
  comment?: string;
}

export interface KernelHttpOptions {
  store: EventSourcedStore;
  host?: string;
  port?: number;
  operatorToken?: string;
  defaultCoordinatorProfile?: string;
  listProfiles?: () => ProfileSummary[];
  renderDashboard?: () => string;
  maxStreamEventsPerSwarm?: number;
  watchdogIntervalMs?: number;
  webhookSecret?: string;
  parseWebhookCardCallback?: (
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ) => WebhookCardCallbackPayload;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "localhost" ||
    normalized === "::ffff:127.0.0.1"
  ) {
    return true;
  }
  const ipv4Match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (ipv4Match) {
    return ipv4Match.slice(1).every((part) => Number.parseInt(part, 10) <= 255);
  }
  return false;
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return undefined;
  }
  const raw = authHeader.slice("Bearer ".length).trim();
  return raw.length > 0 ? raw : undefined;
}

function isValidOperatorToken(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const providedDigest = crypto.createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function formatHttpHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export interface RunningKernelServer {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendError(
  res: ServerResponse,
  statusCode: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): void {
  sendJson(res, statusCode, { ok: false, error: { code, message }, ...(extra ?? {}) });
}

function postMergeGateHandoff(
  store: EventSourcedStore,
  swarmId: string,
  target: MemberState,
  actor: string,
  err: WorkspaceError,
): void {
  const replyTo = actor === "human" ? "coordinator" : actor;
  const details = err.details ?? {};
  let body: string;
  if (err.code === "MERGE_CONFLICT") {
    const files = Array.isArray(details.conflictedFiles)
      ? (details.conflictedFiles as string[]).join(", ")
      : "";
    body = `@${target.name} [MERGE GATE REJECTED · MERGE_CONFLICT] Merging branch '${target.branchName ?? target.name}' into main conflicted${files ? ` on: ${files}` : ""}. The root workspace merge was cleanly aborted and remains untouched. Rebase your worktree onto main, resolve the conflicts, commit, and notify '${replyTo}' when ready to merge again.`;
  } else {
    const cmd = typeof details.verifyCommand === "string" ? details.verifyCommand : "verifyCommand";
    const output = typeof details.output === "string" ? details.output : "";
    body = `@${target.name} [MERGE GATE REJECTED · VERIFY_FAILED] Integration check '${cmd}' failed after merging '${target.branchName ?? target.name}'. The root workspace was rolled back cleanly. Fix the failure in your worktree, commit, and notify '${replyTo}' when ready.${output ? `\nVerification output:\n${output}` : ""}`;
  }
  store.dispatch({
    type: "PostMessage",
    swarmId,
    actor: "kernel",
    body,
    kind: "system_notice",
  });
}

function sendStopHookRejection(
  res: ServerResponse,
  violations: ReturnType<typeof evaluateTurnStopHooks>["violations"],
): void {
  const msg = violations.map((v) => `[${v.code}] ${v.message}`).join(" | ");
  sendJson(res, 409, {
    ok: false,
    error: {
      code: "STOP_HOOK_REJECTED",
      message: msg,
      details: { violations },
    },
  });
}

function enforceStopHooksOrSend409(
  res: ServerResponse,
  params: {
    swarm: SwarmState;
    member: MemberState;
    turn: TurnRecord;
    claimsDone: boolean;
  },
): boolean {
  const { swarm, member, turn, claimsDone } = params;
  if (member.state === "killed" || swarm.status !== "active") {
    return true;
  }
  const hasOpenApprovalCard = Object.values(swarm.cards).some(
    (c) => c.status === "open" && c.memberName === member.name,
  );
  const hookEval = evaluateTurnStopHooks({
    swarm,
    member,
    turn,
    claimsDone,
    hasOpenApprovalCard,
  });
  if (!hookEval.ok) {
    sendStopHookRejection(res, hookEval.violations);
    return false;
  }
  return true;
}

function parseOptionalSessionRef(raw: unknown): SessionRef | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isRecord(raw)) {
    throw new ValidationError("Field 'sessionRef' must be null or an object.");
  }
  const profile = requireString(raw, "profile");
  const sessionId = requireString(raw, "sessionId");
  const sessionFile = optionalString(raw, "sessionFile");
  return {
    profile,
    sessionId,
    ...(sessionFile ? { sessionFile } : {}),
  };
}

function parseOptionalFinalPost(
  raw: unknown,
): { body: string; channel?: string; mentions?: string[] } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new ValidationError("Field 'finalPost' must be an object.");
  }
  const body = requireString(raw, "body");
  const channel = optionalString(raw, "channel");
  const mentions = optionalStringArray(raw, "mentions");
  return { body, channel, mentions };
}

function parseOptionalUsage(raw: unknown): TokenUsage | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new ValidationError("Field 'usage' must be an object.");
  }
  const inRaw = raw.inputTokens;
  const outRaw = raw.outputTokens;
  const costRaw = raw.costUsd;
  const ctxRaw = raw.contextInputTokens;
  if (inRaw !== undefined && (typeof inRaw !== "number" || !Number.isFinite(inRaw) || inRaw < 0)) {
    throw new ValidationError("Field 'usage.inputTokens' must be a non-negative number.");
  }
  if (outRaw !== undefined && (typeof outRaw !== "number" || !Number.isFinite(outRaw) || outRaw < 0)) {
    throw new ValidationError("Field 'usage.outputTokens' must be a non-negative number.");
  }
  if (costRaw !== undefined && (typeof costRaw !== "number" || !Number.isFinite(costRaw) || costRaw < 0)) {
    throw new ValidationError("Field 'usage.costUsd' must be a non-negative number.");
  }
  if (ctxRaw !== undefined && (typeof ctxRaw !== "number" || !Number.isFinite(ctxRaw) || ctxRaw < 0)) {
    throw new ValidationError("Field 'usage.contextInputTokens' must be a non-negative number.");
  }
  return {
    inputTokens: inRaw !== undefined ? Math.floor(inRaw) : 0,
    outputTokens: outRaw !== undefined ? Math.floor(outRaw) : 0,
    ...(costRaw !== undefined ? { costUsd: costRaw } : {}),
    ...(ctxRaw !== undefined ? { contextInputTokens: Math.floor(ctxRaw) } : {}),
  };
}

function parseOptionalLimits(raw: unknown): Partial<SwarmLimits> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new ValidationError("Field 'limits' must be an object.");
  }
  const parsed: Partial<SwarmLimits> = {};
  const maxCausalHops = optionalPositiveInt(raw, "maxCausalHops");
  if (maxCausalHops !== undefined) parsed.maxCausalHops = maxCausalHops;
  const maxPairPingPong = optionalPositiveInt(raw, "maxPairPingPong");
  if (maxPairPingPong !== undefined) parsed.maxPairPingPong = maxPairPingPong;
  const maxTotalTurns = optionalPositiveInt(raw, "maxTotalTurns");
  if (maxTotalTurns !== undefined) parsed.maxTotalTurns = maxTotalTurns;
  const stallGraceMs = optionalPositiveInt(raw, "stallGraceMs");
  if (stallGraceMs !== undefined) parsed.stallGraceMs = stallGraceMs;
  const maxSessionInputTokens = optionalPositiveInt(raw, "maxSessionInputTokens");
  if (maxSessionInputTokens !== undefined) parsed.maxSessionInputTokens = maxSessionInputTokens;
  return parsed;
}

const VALID_STREAM_KINDS = new Set<TurnStreamKind>([
  "status",
  "step",
  "tool",
  "delta",
  "stdout",
  "stderr",
]);

function parseStreamKind(raw: unknown): TurnStreamKind {
  if (raw === undefined || raw === null || raw === "") return "delta";
  if (typeof raw === "string" && VALID_STREAM_KINDS.has(raw as TurnStreamKind)) {
    return raw as TurnStreamKind;
  }
  throw new ValidationError(
    `Invalid stream kind '${String(raw)}': expected status, step, tool, delta, stdout, or stderr.`,
  );
}

interface ParsedStreamChunk {
  kind: TurnStreamKind;
  phase?: string;
  text: string;
  timestampMs?: number;
}

function parseStreamChunkItem(raw: unknown, indexLabel: string): ParsedStreamChunk {
  if (!isRecord(raw)) {
    throw new ValidationError(`Stream chunk ${indexLabel} must be an object.`);
  }
  if (typeof raw.text !== "string" || raw.text.length === 0) {
    throw new ValidationError(`Field '${indexLabel}.text' must be a non-empty string.`);
  }
  const kind = parseStreamKind(raw.kind);
  const rawPhase = optionalString(raw, "phase");
  const phase = rawPhase && rawPhase.length > 120 ? rawPhase.slice(0, 120) : rawPhase;
  const timestampMs =
    typeof raw.timestampMs === "number" && Number.isFinite(raw.timestampMs) && raw.timestampMs > 0
      ? Math.floor(raw.timestampMs)
      : undefined;
  const text = raw.text.length > 4000 ? raw.text.slice(0, 4000) : raw.text;
  return { kind, phase, text, timestampMs };
}

function parseStreamPayload(body: Record<string, unknown>): ParsedStreamChunk[] {
  if (body.chunks !== undefined) {
    if (!Array.isArray(body.chunks) || body.chunks.length === 0) {
      throw new ValidationError("Field 'chunks' must be a non-empty array.");
    }
    if (body.chunks.length > 50) {
      throw new ValidationError("Field 'chunks' cannot exceed 50 items per request.");
    }
    return body.chunks.map((item, idx) => parseStreamChunkItem(item, `chunks[${idx}]`));
  }
  return [parseStreamChunkItem(body, "body")];
}

function verifyJobAuth(
  req: IncomingMessage,
  turn: { turnTokenHash: string; workerId?: string },
  bodyWorkerId?: string,
): void {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const rawToken = authHeader.slice("Bearer ".length).trim();
    if (!rawToken || hashTurnToken(rawToken) !== turn.turnTokenHash) {
      throw new KernelDecisionError("INVALID_TURN_TOKEN", "Invalid or expired turn capability token.");
    }
    return;
  }
  if (turn.workerId && bodyWorkerId === turn.workerId) {
    return;
  }
  throw new KernelDecisionError(
    "FORBIDDEN_ACTION",
    turn.workerId
      ? `Job lease is owned by worker '${turn.workerId}'. Provide matching workerId or Bearer turn token.`
      : "Job endpoint requires Bearer turn token authentication.",
  );
}

const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new ValidationError("Request payload exceeds 2 MB limit.");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req)).trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ValidationError("Invalid JSON request body.");
  }
  if (!isRecord(parsed)) {
    throw new ValidationError("Request body must be a JSON object.");
  }
  return parsed;
}

function extractHeaderValues(value: string | string[] | undefined): string[] {
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.length > 0);
  }
  return [];
}

function parseWebhookSignatureHex(signatureHeader: string): Buffer | null {
  const trimmed = signatureHeader.trim();
  if (!trimmed) return null;
  let hex = trimmed;
  if (/^sha256=/i.test(hex)) {
    hex = hex.slice("sha256=".length).trim();
  }
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return Buffer.from(hex, "hex");
}

function verifyWebhookHmac(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !secret) return false;
  const provided = parseWebhookSignatureHex(signatureHeader);
  if (!provided) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest();
  if (provided.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(provided, expected);
  } catch {
    return false;
  }
}

function normalizeWebhookCardCallback(raw: unknown): WebhookCardCallbackPayload {
  if (!isRecord(raw)) {
    throw new ValidationError("Webhook card callback payload must be an object.");
  }
  const swarmId = requireString(raw, "swarmId");
  const cardId = requireString(raw, "cardId");
  const selectedOption = requireString(raw, "selectedOption");
  const answeredBy = optionalString(raw, "answeredBy");
  const comment = optionalString(raw, "comment");
  return {
    swarmId,
    cardId,
    selectedOption,
    ...(answeredBy ? { answeredBy } : {}),
    ...(comment ? { comment } : {}),
  };
}

function parseGenericWebhookCardCallback(rawBody: string): WebhookCardCallbackPayload {
  const raw = rawBody.trim();
  if (!raw) {
    throw new ValidationError("Webhook card callback payload must not be empty.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ValidationError("Invalid JSON webhook card callback payload.");
  }
  return normalizeWebhookCardCallback(parsed);
}

function resolveActorFromRequest(
  req: IncomingMessage,
  swarm: SwarmState,
  requestedActor?: string,
): { actor: string; turnId?: string; isTurnAuthenticated: boolean } {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const rawToken = authHeader.slice("Bearer ".length).trim();
    if (rawToken) {
      const hash = hashTurnToken(rawToken);
      const match = getMemberByTurnTokenHash(swarm, hash);
      if (!match) {
        throw new KernelDecisionError("INVALID_TURN_TOKEN", "Invalid or expired turn capability token.");
      }
      return {
        actor: match.member.name,
        turnId: match.turn.turnId,
        isTurnAuthenticated: true,
      };
    }
  }
  return {
    actor: requestedActor ?? "human",
    isTurnAuthenticated: false,
  };
}

export async function startKernelHttpServer(
  options: KernelHttpOptions,
): Promise<RunningKernelServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 7788;
  const store = options.store;
  const operatorToken = options.operatorToken?.trim() || undefined;
  const webhookSecret =
    typeof options.webhookSecret === "string" && options.webhookSecret.length > 0
      ? options.webhookSecret
      : undefined;
  const sseClients = new Set<ServerResponse>();
  const waitCleanups = new Set<() => void>();

  const sendUnauthorized = (res: ServerResponse, message = "Missing or invalid bearer token."): void => {
    res.setHeader("www-authenticate", 'Bearer realm="swarmloop"');
    sendError(res, 401, "UNAUTHORIZED", message);
  };

  const requireOperatorAuth = (
    req: IncomingMessage,
    res: ServerResponse,
    queryUrl?: URL,
  ): boolean => {
    if (!operatorToken) return true;
    const bearer = extractBearerToken(req);
    if (isValidOperatorToken(bearer, operatorToken)) {
      return true;
    }
    if (queryUrl) {
      const queryTok = queryUrl.searchParams.get("token")?.trim() || undefined;
      if (isValidOperatorToken(queryTok, operatorToken)) {
        return true;
      }
    }
    sendUnauthorized(res);
    return false;
  };

  const authenticateJobRequest = (
    req: IncomingMessage,
    res: ServerResponse,
    jobId: string,
    bodyWorkerId?: string,
  ): ReturnType<typeof findClaimedTurnById> | null => {
    if (!operatorToken) {
      const found = findClaimedTurnById(store.getState(), jobId);
      if (!found) {
        sendError(res, 404, "TURN_NOT_FOUND", `Active job '${jobId}' not found.`);
        return null;
      }
      verifyJobAuth(req, found.turn, bodyWorkerId);
      return found;
    }

    const bearer = extractBearerToken(req);
    if (!bearer) {
      sendUnauthorized(res);
      return null;
    }
    const isOperator = isValidOperatorToken(bearer, operatorToken);
    const found = findClaimedTurnById(store.getState(), jobId);
    if (!found) {
      if (isOperator) {
        sendError(res, 404, "TURN_NOT_FOUND", `Active job '${jobId}' not found.`);
      } else {
        sendUnauthorized(res);
      }
      return null;
    }
    if (isOperator || hashTurnToken(bearer) === found.turn.turnTokenHash) {
      return found;
    }
    sendUnauthorized(res);
    return null;
  };
  const maxStreamEventsPerSwarm =
    typeof options.maxStreamEventsPerSwarm === "number" &&
    Number.isFinite(options.maxStreamEventsPerSwarm) &&
    options.maxStreamEventsPerSwarm > 0
      ? Math.floor(options.maxStreamEventsPerSwarm)
      : 200;
  const streamBuffers = new Map<string, TurnStreamEvent[]>();
  const streamSeqBySwarm = new Map<string, number>();

  const broadcastSse = (eventName: string, data: unknown): void => {
    if (sseClients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of Array.from(sseClients)) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const appendTurnStreamEvents = (
    swarmId: string,
    turnId: string,
    memberName: string,
    chunks: ParsedStreamChunk[],
  ): { emitted: TurnStreamEvent[]; latestStreamSeq: number } => {
    let buf = streamBuffers.get(swarmId);
    if (!buf) {
      buf = [];
      streamBuffers.set(swarmId, buf);
    }
    let seq = streamSeqBySwarm.get(swarmId) ?? 0;
    const nowMs = Date.now();
    const emitted: TurnStreamEvent[] = [];

    for (const chunk of chunks) {
      seq += 1;
      const ev: TurnStreamEvent = {
        seq,
        swarmId,
        turnId,
        memberName,
        timestampMs: chunk.timestampMs ?? nowMs,
        kind: chunk.kind,
        ...(chunk.phase ? { phase: chunk.phase } : {}),
        text: chunk.text,
      };
      buf.push(ev);
      emitted.push(ev);
    }

    if (buf.length > maxStreamEventsPerSwarm) {
      buf.splice(0, buf.length - maxStreamEventsPerSwarm);
    }
    streamSeqBySwarm.set(swarmId, seq);

    for (const ev of emitted) {
      broadcastSse("turn_stream", ev);
    }

    return { emitted, latestStreamSeq: seq };
  };

  const unsubscribe = store.subscribe((events: LedgerEvent[]) => {
    broadcastSse("ledger", events);
  });

  let watchdogTimer: ReturnType<typeof setInterval> | undefined;
  const watchdogIntervalMs =
    typeof options.watchdogIntervalMs === "number" &&
    Number.isFinite(options.watchdogIntervalMs) &&
    options.watchdogIntervalMs > 0
      ? Math.floor(options.watchdogIntervalMs)
      : 0;
  if (watchdogIntervalMs > 0) {
    watchdogTimer = setInterval(() => {
      const nowMs = Date.now();
      const swarmIds = Object.keys(store.getState().swarms);
      for (const swarmId of swarmIds) {
        try {
          store.dispatch({ type: "ExpireStaleLeases", swarmId }, { nowMs });
          const fresh = store.getState().swarms[swarmId];
          if (fresh && fresh.status === "active") {
            store.dispatch({ type: "CheckQuiescenceStall", swarmId }, { nowMs });
          }
        } catch {
          // Watchdog tick on one swarm must never crash the HTTP host or starve other swarms
        }
      }
    }, watchdogIntervalMs);
    watchdogTimer.unref?.();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", `http://${formatHttpHostForUrl(host)}:${port}`);
      const pathname = parsedUrl.pathname;

      if (method === "GET" && pathname === "/") {
        const html =
          options.renderDashboard?.() ??
          "<!doctype html><html><body><h1>Swarmloop Kernel API</h1></body></html>";
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/v1/health") {
        sendJson(res, 200, {
          ok: true,
          swarms: Object.keys(store.getState().swarms).length,
          lastSeq: store.getState().lastSeq,
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/webhooks/cards") {
        if (!webhookSecret) {
          sendError(res, 503, "WEBHOOK_NOT_CONFIGURED", "Webhook callback endpoint is not configured.");
          return;
        }
        const rawBody = await readRawBody(req);
        const signatureCandidates = [
          ...extractHeaderValues(req.headers["x-swarmloop-signature"]),
          ...extractHeaderValues(req.headers["x-hub-signature-256"]),
        ];
        const hasValidSignature = signatureCandidates.some((candidate) =>
          verifyWebhookHmac(rawBody, candidate, webhookSecret),
        );
        if (!hasValidSignature) {
          sendError(res, 401, "INVALID_SIGNATURE", "Missing or invalid webhook signature.");
          return;
        }

        let payload: WebhookCardCallbackPayload;
        if (options.parseWebhookCardCallback) {
          let parsedPayload: unknown;
          try {
            parsedPayload = options.parseWebhookCardCallback(
              rawBody,
              req.headers as Record<string, string | string[] | undefined>,
            );
          } catch (err) {
            if (err instanceof ValidationError) throw err;
            throw new ValidationError(
              err instanceof Error ? err.message : "Invalid webhook card callback payload.",
            );
          }
          payload = normalizeWebhookCardCallback(parsedPayload);
        } else {
          payload = parseGenericWebhookCardCallback(rawBody);
        }

        const events = store.dispatch({
          type: "AnswerHumanCard",
          swarmId: payload.swarmId,
          cardId: payload.cardId,
          selectedOption: payload.selectedOption,
          answeredBy: payload.answeredBy ?? "human",
          ...(payload.comment ? { comment: payload.comment } : {}),
        });
        sendJson(res, 200, { ok: true, events });
        return;
      }

      if (method === "GET" && pathname === "/v1/state") {
        if (!requireOperatorAuth(req, res)) return;
        sendJson(res, 200, store.getState());
        return;
      }

      if (method === "GET" && pathname === "/v1/profiles") {
        if (!requireOperatorAuth(req, res)) return;
        sendJson(res, 200, {
          profiles: options.listProfiles?.() ?? [],
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/events/stream") {
        if (!requireOperatorAuth(req, res, parsedUrl)) return;
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const cleanupClient = () => {
          sseClients.delete(res);
        };
        res.on("error", cleanupClient);
        res.on("close", cleanupClient);
        req.on("close", cleanupClient);
        res.write(`event: snapshot\ndata: ${JSON.stringify(store.getState())}\n\n`);
        if (!res.writableEnded && !res.destroyed) {
          sseClients.add(res);
        }
        return;
      }

      if (method === "POST" && pathname === "/v1/swarms") {
        if (!requireOperatorAuth(req, res)) return;
        const body = await readJsonBody(req);
        const swarmId =
          optionalString(body, "swarmId") ?? `swm-${crypto.randomBytes(3).toString("hex")}`;
        const title = optionalString(body, "title") ?? swarmId;
        const goal = requireString(body, "goal");
        const rootWorkspace = requireString(body, "rootWorkspace");
        const coordinatorProfile =
          optionalString(body, "coordinatorProfile") ??
          options.defaultCoordinatorProfile ??
          "command";
        const coordinatorModel = optionalString(body, "coordinatorModel");
        const verifyCommand = optionalString(body, "verifyCommand");
        const initialMessage = optionalString(body, "initialMessage");
        const limits = parseOptionalLimits(body.limits);
        const idempotencyKey = optionalString(body, "idempotencyKey");

        store.dispatch(
          {
            type: "CreateSwarm",
            swarmId,
            title,
            goal,
            rootWorkspace,
            coordinatorProfile,
            coordinatorModel,
            verifyCommand,
            limits,
            initialMessage,
          },
          { idempotencyKey },
        );
        sendJson(res, 201, {
          ok: true,
          swarmId,
          swarm: store.getState().swarms[swarmId],
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/jobs/claim") {
        if (!requireOperatorAuth(req, res)) return;
        const body = await readJsonBody(req);
        const workerId = optionalString(body, "workerId");
        const filterSwarmId = optionalString(body, "swarmId");
        const filterMemberName = optionalString(body, "memberName");
        const filterProfiles = optionalStringArray(body, "profiles");
        const requestedLeaseMs = optionalPositiveInt(body, "leaseMs") ?? 60_000;
        const leaseMs = Math.min(600_000, Math.max(1_000, requestedLeaseMs));
        const sameProfileForkSupported = optionalBoolean(body, "sameProfileForkSupported") ?? false;
        const nowMs = Date.now();

        const currentState = store.getState();
        const candidateSwarms = filterSwarmId
          ? currentState.swarms[filterSwarmId]
            ? [currentState.swarms[filterSwarmId]]
            : []
          : Object.values(currentState.swarms);

        for (const sw of candidateSwarms) {
          store.dispatch({ type: "ExpireStaleLeases", swarmId: sw.swarmId }, { nowMs });
        }

        const freshState = store.getState();
        const swarmsToScan = filterSwarmId
          ? freshState.swarms[filterSwarmId]
            ? [freshState.swarms[filterSwarmId]]
            : []
          : Object.values(freshState.swarms);

        for (const sw of swarmsToScan) {
          if (sw.status !== "active") continue;
          const ready = listReadyMembers(sw, nowMs);
          for (const candidateName of ready) {
            if (filterMemberName && candidateName !== filterMemberName) continue;
            const member = sw.members[candidateName];
            if (!member) continue;
            if (filterProfiles && filterProfiles.length > 0 && !filterProfiles.includes(member.profile)) {
              continue;
            }

            const turnToken = crypto.randomBytes(24).toString("hex");
            const turnTokenHash = hashTurnToken(turnToken);
            const events = store.dispatch(
              {
                type: "ClaimNextTurn",
                swarmId: sw.swarmId,
                memberName: candidateName,
                turnTokenHash,
                sameProfileForkSupported,
                leaseMs,
                workerId,
              },
              { nowMs },
            );
            const claimedEv = events.find((e) => e.type === "TurnClaimed");
            if (!claimedEv || claimedEv.type !== "TurnClaimed") {
              continue;
            }
            const turn = claimedEv.payload.turn;
            const updatedSwarm = store.getState().swarms[sw.swarmId];
            const unreadPosts = updatedSwarm
              ? updatedSwarm.board.filter(
                  (p) =>
                    p.seq > turn.boardCursorStart &&
                    p.seq <= turn.boardCursorEnd &&
                    isPostVisibleToMember(p, member),
                )
              : [];
            sendJson(res, 200, {
              ok: true,
              job: {
                jobId: turn.turnId,
                turnId: turn.turnId,
                swarmId: sw.swarmId,
                memberName: member.name,
                role: member.role,
                archetype: member.archetype,
                profile: member.profile,
                model: member.model,
                workspaceMode: member.workspaceMode,
                workspacePath: member.workspacePath,
                branchName: member.branchName,
                owns: member.owns,
                sessionRef: member.sessionRef,
                sessionRotationCount: member.sessionRotationCount ?? 0,
                turnToken,
                leaseExpiresAtMs: turn.leaseExpiresAtMs ?? nowMs + leaseMs,
                handoffMode: turn.handoffMode,
                triggerPostSeqs: turn.triggerPostSeqs,
                unreadPosts,
              },
            });
            return;
          }
        }

        sendJson(res, 200, { ok: true, job: null });
        return;
      }

      const jobHeartbeatMatch = /^\/v1\/jobs\/([^/]+)\/heartbeat$/.exec(pathname);
      if (method === "POST" && jobHeartbeatMatch) {
        const jobId = decodeURIComponent(jobHeartbeatMatch[1]);
        const body = await readJsonBody(req);
        const workerId = optionalString(body, "workerId");
        const found = authenticateJobRequest(req, res, jobId, workerId);
        if (!found) return;
        const requestedLeaseMs = optionalPositiveInt(body, "leaseMs") ?? 60_000;
        const leaseMs = Math.min(600_000, Math.max(1_000, requestedLeaseMs));
        const events = store.dispatch({
          type: "HeartbeatTurn",
          swarmId: found.swarm.swarmId,
          turnId: found.turn.turnId,
          memberName: found.turn.memberName,
          leaseMs,
          workerId,
        });
        const hbEv = events.find((e) => e.type === "TurnHeartbeat");
        const leaseExpiresAtMs =
          hbEv && hbEv.type === "TurnHeartbeat" ? hbEv.payload.leaseExpiresAtMs : Date.now() + leaseMs;
        sendJson(res, 200, {
          ok: true,
          jobId: found.turn.turnId,
          leaseExpiresAtMs,
        });
        return;
      }

      const jobStreamMatch = /^\/v1\/jobs\/([^/]+)\/stream$/.exec(pathname);
      if (method === "POST" && jobStreamMatch) {
        const jobId = decodeURIComponent(jobStreamMatch[1]);
        const body = await readJsonBody(req);
        const workerId = optionalString(body, "workerId");
        const found = authenticateJobRequest(req, res, jobId, workerId);
        if (!found) return;
        const chunks = parseStreamPayload(body);
        const { emitted, latestStreamSeq } = appendTurnStreamEvents(
          found.swarm.swarmId,
          found.turn.turnId,
          found.turn.memberName,
          chunks,
        );
        sendJson(res, 200, {
          ok: true,
          jobId: found.turn.turnId,
          accepted: emitted.length,
          latestStreamSeq,
        });
        return;
      }

      const jobCompleteMatch = /^\/v1\/jobs\/([^/]+)\/complete$/.exec(pathname);
      if (method === "POST" && jobCompleteMatch) {
        const jobId = decodeURIComponent(jobCompleteMatch[1]);
        const body = await readJsonBody(req);
        const workerId = optionalString(body, "workerId");
        const found = authenticateJobRequest(req, res, jobId, workerId);
        if (!found) return;
        const summary = optionalString(body, "summary");
        const sessionRef = parseOptionalSessionRef(body.sessionRef);
        const usage = parseOptionalUsage(body.usage);
        const finalPost = parseOptionalFinalPost(body.finalPost);
        const completeSwarmSummary = optionalString(body, "completeSwarmSummary");
        const authoredDonePost = found.swarm.board.some(
          (p) => p.triggerTurnId === found.turn.turnId && isDoneClaimText(p.body),
        );
        const claimsDone =
          authoredDonePost ||
          Boolean(completeSwarmSummary) ||
          Boolean(finalPost && isDoneClaimText(finalPost.body)) ||
          Boolean(summary && isDoneClaimText(summary));
        if (
          !enforceStopHooksOrSend409(res, {
            swarm: found.swarm,
            member: found.member,
            turn: found.turn,
            claimsDone,
          })
        ) {
          return;
        }
        const allEvents: LedgerEvent[] = [];
        if (finalPost) {
          allEvents.push(
            ...store.dispatch({
              type: "PostMessage",
              swarmId: found.swarm.swarmId,
              actor: found.member.name,
              actorTurnId: found.turn.turnId,
              body: finalPost.body,
              channel: finalPost.channel,
              explicitMentions: finalPost.mentions,
            }),
          );
        }
        if (completeSwarmSummary) {
          allEvents.push(
            ...store.dispatch({
              type: "CompleteSwarm",
              swarmId: found.swarm.swarmId,
              actor: found.member.name,
              summary: completeSwarmSummary,
            }),
          );
        }
        allEvents.push(
          ...store.dispatch({
            type: "CompleteTurn",
            swarmId: found.swarm.swarmId,
            turnId: found.turn.turnId,
            memberName: found.turn.memberName,
            summary,
            sessionRef,
            usage,
          }),
        );
        sendJson(res, 200, { ok: true, events: allEvents });
        return;
      }

      const jobFailMatch = /^\/v1\/jobs\/([^/]+)\/fail$/.exec(pathname);
      if (method === "POST" && jobFailMatch) {
        const jobId = decodeURIComponent(jobFailMatch[1]);
        const body = await readJsonBody(req);
        const workerId = optionalString(body, "workerId");
        const found = authenticateJobRequest(req, res, jobId, workerId);
        if (!found) return;
        const errorMsg = requireString(body, "error");
        const rawKind = optionalString(body, "errorKind");
        const errorKind: TurnErrorKind | undefined =
          rawKind === "rate_limit" ||
          rawKind === "quota_exhausted" ||
          rawKind === "timeout" ||
          rawKind === "fatal_crash"
            ? rawKind
            : undefined;
        const rewindCursor = optionalBoolean(body, "rewindCursor") ?? true;
        const limitedUntilMs =
          typeof body.limitedUntilMs === "number" && Number.isFinite(body.limitedUntilMs)
            ? body.limitedUntilMs
            : undefined;
        const rawReset = optionalString(body, "resetState");
        const resetState: "waiting" | "stopped" = rawReset === "stopped" ? "stopped" : "waiting";
        const events = store.dispatch({
          type: "FailTurn",
          swarmId: found.swarm.swarmId,
          turnId: found.turn.turnId,
          memberName: found.turn.memberName,
          error: errorMsg,
          errorKind,
          rewindCursor,
          limitedUntilMs,
          resetState,
        });
        const allEvents = events.slice();
        const memberAfterFail = store.getState().swarms[found.swarm.swarmId]?.members[found.member.name];
        if (
          resetState === "stopped" &&
          found.member.role !== "coordinator" &&
          found.swarm.status === "active" &&
          events.some((e) => e.type === "TurnFailed") &&
          memberAfterFail?.state === "stopped"
        ) {
          const isStopHook = errorMsg.startsWith("STOP_HOOK_REJECTED");
          const escalationBody = isStopHook
            ? `@coordinator [STOP-HOOK ESCALATION] Member '${found.member.name}' stopped after failing Stop-Hook verification: ${errorMsg}. Please inspect, intervene, or discard/reassign.`
            : `@coordinator [MEMBER FAILURE] Member '${found.member.name}' stopped after failing turn ${found.turn.turnId}${errorKind ? ` [${errorKind}]` : ""}: ${errorMsg}. Switch profile, retry, or reassign.`;
          allEvents.push(
            ...store.dispatch({
              type: "PostMessage",
              swarmId: found.swarm.swarmId,
              actor: "kernel",
              body: escalationBody,
              kind: "system_notice",
            }),
          );
        }
        sendJson(res, 200, { ok: true, events: allEvents });
        return;
      }

      const swarmMatch = /^\/v1\/swarms\/([^/]+)$/.exec(pathname);
      if (method === "GET" && swarmMatch) {
        const swarmId = decodeURIComponent(swarmMatch[1]);
        const swarm = store.getState().swarms[swarmId];
        if (operatorToken) {
          const bearer = extractBearerToken(req);
          if (!bearer) {
            sendUnauthorized(res);
            return;
          }
          const isOperator = isValidOperatorToken(bearer, operatorToken);
          if (!isOperator) {
            const turnMatch = swarm
              ? getMemberByTurnTokenHash(swarm, hashTurnToken(bearer))
              : null;
            if (!turnMatch) {
              sendUnauthorized(res);
              return;
            }
          }
        }
        if (!swarm) {
          sendError(res, 404, "SWARM_NOT_FOUND", `Swarm '${swarmId}' not found.`);
          return;
        }
        sendJson(res, 200, swarm);
        return;
      }

      const streamsMatch = /^\/v1\/swarms\/([^/]+)\/streams$/.exec(pathname);
      if (method === "GET" && streamsMatch) {
        if (!requireOperatorAuth(req, res)) return;
        const swarmId = decodeURIComponent(streamsMatch[1]);
        const swarm = store.getState().swarms[swarmId];
        if (!swarm) {
          sendError(res, 404, "SWARM_NOT_FOUND", `Swarm '${swarmId}' not found.`);
          return;
        }
        const sinceParam = parsedUrl.searchParams.get("since");
        let since = 0;
        if (sinceParam !== null) {
          const trimmed = sinceParam.trim();
          if (!/^\d+$/.test(trimmed)) {
            throw new ValidationError("Query parameter 'since' must be a non-negative integer.");
          }
          since = Number.parseInt(trimmed, 10);
        }
        const limitParam = parsedUrl.searchParams.get("limit");
        let limit: number | undefined;
        if (limitParam !== null) {
          const trimmed = limitParam.trim();
          if (!/^\d+$/.test(trimmed)) {
            throw new ValidationError("Query parameter 'limit' must be a positive integer.");
          }
          limit = Number.parseInt(trimmed, 10);
          if (limit < 1) {
            throw new ValidationError("Query parameter 'limit' must be a positive integer.");
          }
        }
        const turnIdFilter = parsedUrl.searchParams.get("turnId")?.trim() || undefined;
        const memberFilter = parsedUrl.searchParams.get("member")?.trim() || undefined;

        const all = streamBuffers.get(swarmId) ?? [];
        let filtered = all.filter((ev) => {
          if (ev.seq <= since) return false;
          if (turnIdFilter && ev.turnId !== turnIdFilter) return false;
          if (memberFilter && ev.memberName !== memberFilter) return false;
          return true;
        });
        if (limit !== undefined && filtered.length > limit) {
          filtered = filtered.slice(filtered.length - limit);
        }
        sendJson(res, 200, {
          ok: true,
          swarmId,
          events: filtered,
          latestStreamSeq: streamSeqBySwarm.get(swarmId) ?? 0,
        });
        return;
      }

      const waitMatch = /^\/v1\/swarms\/([^/]+)\/wait$/.exec(pathname);
      if (method === "GET" && waitMatch) {
        const swarmId = decodeURIComponent(waitMatch[1]);
        const swarm = store.getState().swarms[swarmId];
        let turnAuthActor: string | undefined;
        if (operatorToken) {
          const bearer = extractBearerToken(req);
          if (!bearer) {
            sendUnauthorized(res);
            return;
          }
          if (!isValidOperatorToken(bearer, operatorToken)) {
            const turnMatch = swarm
              ? getMemberByTurnTokenHash(swarm, hashTurnToken(bearer))
              : null;
            if (!turnMatch) {
              sendUnauthorized(res);
              return;
            }
            turnAuthActor = turnMatch.member.name;
          }
        }
        if (!swarm) {
          sendError(res, 404, "SWARM_NOT_FOUND", `Swarm '${swarmId}' not found.`);
          return;
        }

        const sinceParam = parsedUrl.searchParams.get("since");
        const since = sinceParam !== null ? Number.parseInt(sinceParam, 10) : 0;
        if (!Number.isInteger(since) || since < 0) {
          throw new ValidationError("Query parameter 'since' must be a non-negative integer.");
        }

        let memberName = parsedUrl.searchParams.get("member")?.trim() || turnAuthActor || undefined;
        if (!memberName && !operatorToken) {
          const authHeader = req.headers.authorization;
          if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
            const auth = resolveActorFromRequest(req, swarm);
            if (auth.isTurnAuthenticated) {
              memberName = auth.actor;
            }
          }
        }

        const mentionsOnlyParam = parsedUrl.searchParams.get("mentionsOnly");
        const mentionsOnly =
          mentionsOnlyParam === "false"
            ? false
            : mentionsOnlyParam === "true"
              ? true
              : Boolean(memberName);

        const timeoutParam = parsedUrl.searchParams.get("timeoutMs");
        const parsedTimeout = timeoutParam !== null ? Number.parseInt(timeoutParam, 10) : 30000;
        if (timeoutParam !== null && (!Number.isInteger(parsedTimeout) || parsedTimeout < 0)) {
          throw new ValidationError("Query parameter 'timeoutMs' must be a non-negative integer.");
        }
        const timeoutMs = Math.min(30000, Math.max(0, parsedTimeout));

        const findMatchingPosts = (targetSwarm: SwarmState): BoardPost[] => {
          const memberObj = memberName ? targetSwarm.members[memberName] : undefined;
          return targetSwarm.board.filter((p) => {
            if (p.seq <= since) return false;
            if (memberName) {
              if (memberObj && !isPostVisibleToMember(p, memberObj)) return false;
              if (mentionsOnly) {
                return p.mentions.includes(memberName);
              }
              return true;
            }
            if (mentionsOnly) {
              return p.mentions.length > 0;
            }
            return true;
          });
        };

        const initialMatches = findMatchingPosts(swarm);
        if (initialMatches.length > 0) {
          sendJson(res, 200, {
            ok: true,
            timedOut: false,
            posts: initialMatches,
            latestSeq: swarm.board.length,
          });
          return;
        }

        if (timeoutMs === 0) {
          sendJson(res, 200, {
            ok: true,
            timedOut: true,
            posts: [],
            latestSeq: swarm.board.length,
          });
          return;
        }

        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let unsubWait: (() => void) | undefined;

        const cleanup = () => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          if (unsubWait) {
            unsubWait();
            unsubWait = undefined;
          }
          waitCleanups.delete(abortOnServerClose);
        };

        const abortOnServerClose = () => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            if (!res.writableEnded) {
              sendJson(res, 200, {
                ok: true,
                timedOut: true,
                posts: [],
                latestSeq: store.getState().swarms[swarmId]?.board.length ?? 0,
              });
            }
          } catch {
            // ignore
          }
        };

        waitCleanups.add(abortOnServerClose);

        unsubWait = store.subscribe((_events, nextState) => {
          if (settled) return;
          const curSwarm = nextState.swarms[swarmId];
          if (!curSwarm) {
            settled = true;
            cleanup();
            sendJson(res, 200, { ok: true, timedOut: true, posts: [], latestSeq: 0 });
            return;
          }
          const matches = findMatchingPosts(curSwarm);
          if (matches.length > 0) {
            settled = true;
            cleanup();
            sendJson(res, 200, {
              ok: true,
              timedOut: false,
              posts: matches,
              latestSeq: curSwarm.board.length,
            });
          }
        });

        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          const curSwarm = store.getState().swarms[swarmId];
          sendJson(res, 200, {
            ok: true,
            timedOut: true,
            posts: [],
            latestSeq: curSwarm ? curSwarm.board.length : 0,
          });
        }, timeoutMs);
        timer.unref?.();

        req.on("close", () => {
          if (settled) return;
          settled = true;
          cleanup();
        });
        return;
      }

      const whyMatch = /^\/v1\/swarms\/([^/]+)\/why$/.exec(pathname);
      if (method === "GET" && whyMatch) {
        if (!requireOperatorAuth(req, res)) return;
        const swarmId = decodeURIComponent(whyMatch[1]);
        const swarm = store.getState().swarms[swarmId];
        if (!swarm) {
          sendError(res, 404, "SWARM_NOT_FOUND", `Swarm '${swarmId}' not found.`);
          return;
        }
        const turnId = parsedUrl.searchParams.get("turnId") ?? undefined;
        sendJson(res, 200, {
          ok: true,
          text: explainWhy(swarm, store.getEvents(), turnId),
        });
        return;
      }

      const diffMatch = /^\/v1\/swarms\/([^/]+)\/workspaces\/([^/]+)\/diff$/.exec(pathname);
      if (method === "GET" && diffMatch) {
        if (!requireOperatorAuth(req, res)) return;
        const swarmId = decodeURIComponent(diffMatch[1]);
        const memberName = decodeURIComponent(diffMatch[2]);
        const swarm = store.getState().swarms[swarmId];
        if (!swarm || !swarm.members[memberName]) {
          sendError(res, 404, "MEMBER_NOT_FOUND", `Member '${memberName}' not found.`);
          return;
        }
        const member = swarm.members[memberName];
        const status = inspectWorkspaceLanding({
          rootWorkspace: swarm.rootWorkspace,
          workspacePath: member.workspacePath,
          branchName: member.branchName,
          mode: member.workspaceMode,
        });
        sendJson(res, 200, status);
        return;
      }

      const actionMatch = /^\/v1\/swarms\/([^/]+)\/actions$/.exec(pathname);
      if (method === "POST" && actionMatch) {
        const swarmId = decodeURIComponent(actionMatch[1]);
        const swarm = store.getState().swarms[swarmId];
        let preAuth: { actor?: string; turnId?: string; isTurnAuthenticated: boolean } | undefined;
        if (operatorToken) {
          const bearer = extractBearerToken(req);
          if (!bearer) {
            sendUnauthorized(res);
            return;
          }
          if (isValidOperatorToken(bearer, operatorToken)) {
            preAuth = { isTurnAuthenticated: false };
          } else {
            const match = swarm ? getMemberByTurnTokenHash(swarm, hashTurnToken(bearer)) : null;
            if (!match) {
              sendUnauthorized(res);
              return;
            }
            preAuth = {
              actor: match.member.name,
              turnId: match.turn.turnId,
              isTurnAuthenticated: true,
            };
          }
        }
        if (!swarm) {
          sendError(res, 404, "SWARM_NOT_FOUND", `Swarm '${swarmId}' not found.`);
          return;
        }

        const body = await readJsonBody(req);
        const action = requireString(body, "action");
        const idempotencyKey = optionalString(body, "idempotencyKey");
        const auth = preAuth
          ? {
              actor: preAuth.isTurnAuthenticated
                ? preAuth.actor!
                : (optionalString(body, "actor") ?? "human"),
              turnId: preAuth.turnId,
              isTurnAuthenticated: preAuth.isTurnAuthenticated,
            }
          : resolveActorFromRequest(req, swarm, optionalString(body, "actor"));

        switch (action) {
          case "add": {
            const baseName = requireString(body, "name");
            const brief = requireString(body, "brief");
            const archetype = parseOptionalMemberArchetype(body.archetype);
            const profile =
              optionalString(body, "profile") ??
              swarm.members[auth.actor]?.profile ??
              swarm.members.coordinator.profile;
            const model = optionalString(body, "model");
            const workspaceMode: WorkspaceMode = parseWorkspaceMode(body.workspace);
            const forkFrom = optionalString(body, "fork");
            const channels = optionalStringArray(body, "channels");
            const owns = optionalStringArray(body, "owns");
            const n = optionalPositiveInt(body, "n");
            const tasks = optionalStringArray(body, "tasks");

            const expanded = expandMemberNames(baseName, { n, tasks });

            // Validate member-addition preconditions BEFORE touching git worktrees on disk
            if (swarm.status !== "active") {
              throw new KernelDecisionError(
                "SWARM_NOT_ACTIVE",
                `Cannot add members while swarm status is '${swarm.status}'.`,
              );
            }
            if (auth.actor !== "human" && !swarm.members[auth.actor]) {
              throw new KernelDecisionError("UNKNOWN_ACTOR", `Unknown actor '${auth.actor}'.`);
            }
            if (auth.actor !== "human" && swarm.members[auth.actor].state === "killed") {
              throw new KernelDecisionError(
                "ACTOR_KILLED",
                `Killed member '${auth.actor}' cannot add workers.`,
              );
            }
            if (forkFrom && !swarm.members[forkFrom]) {
              throw new KernelDecisionError(
                "UNKNOWN_FORK_SOURCE",
                `Cannot fork from unknown member '${forkFrom}'.`,
              );
            }
            const seenNewNames = new Set<string>();
            for (const name of expanded.names) {
              if (!isValidMemberName(name)) {
                throw new KernelDecisionError(
                  "INVALID_MEMBER_NAME",
                  `Invalid member name '${name}'. Must match ^[a-z0-9][a-z0-9_-]{0,23}$ and not be reserved.`,
                );
              }
              const existing = swarm.members[name];
              if (existing) {
                throw new KernelDecisionError(
                  "MEMBER_ALREADY_EXISTS",
                  existing.state === "killed"
                    ? `Member '${name}' was previously killed in swarm '${swarm.swarmId}' and its name cannot be reused.`
                    : `Member '${name}' already exists in swarm '${swarm.swarmId}'.`,
                );
              }
              if (seenNewNames.has(name)) {
                throw new KernelDecisionError(
                  "INVALID_INPUT",
                  `Duplicate member name '${name}' in add request.`,
                );
              }
              seenNewNames.add(name);
            }

            const parentWs =
              auth.actor === "human"
                ? swarm.rootWorkspace
                : (swarm.members[auth.actor]?.workspacePath ?? swarm.rootWorkspace);

            const provisioned: AddMemberProvisionedSpec[] = [];
            try {
              for (let idx = 0; idx < expanded.names.length; idx++) {
                const name = expanded.names[idx];
                const ws = provisionWorkspace({
                  stateDir: store.stateDir,
                  rootWorkspace: swarm.rootWorkspace,
                  parentWorkspace: parentWs,
                  swarmId,
                  memberName: name,
                  mode: workspaceMode,
                });
                provisioned.push({
                  name,
                  archetype,
                  workspaceMode: ws.workspaceMode,
                  workspacePath: ws.workspacePath,
                  branchName: ws.branchName,
                  taskSlice: expanded.slices[idx],
                  owns,
                });
              }

              const events = store.dispatch(
                {
                  type: "AddMembers",
                  swarmId,
                  actor: auth.actor,
                  actorTurnId: auth.turnId,
                  baseName,
                  archetype,
                  profile,
                  model,
                  brief,
                  workspaceMode,
                  forkFrom,
                  channels,
                  owns,
                  n,
                  tasks,
                  provisioned,
                },
                { idempotencyKey },
              );
              sendJson(res, 200, { ok: true, events, result: { added: expanded.names } });
              return;
            } catch (err) {
              const rootReal = resolveRealPath(swarm.rootWorkspace);
              for (const spec of provisioned) {
                if (spec.workspaceMode === "share" || spec.workspaceMode === "branch") {
                  try {
                    cleanupWorkspaceFiles(rootReal, spec.workspacePath, spec.workspaceMode, spec.branchName);
                  } catch {
                    // best effort rollback
                  }
                }
              }
              throw err;
            }
          }

          case "post": {
            const text = requireString(body, "body");
            const channel = optionalString(body, "channel");
            const explicitMentions = optionalStringArray(body, "mentions");
            if (auth.isTurnAuthenticated && auth.turnId && isDoneClaimText(text)) {
              const turn = swarm.turns[auth.turnId];
              const member = swarm.members[auth.actor];
              if (
                turn &&
                member &&
                !enforceStopHooksOrSend409(res, {
                  swarm,
                  member,
                  turn,
                  claimsDone: true,
                })
              ) {
                return;
              }
            }
            const events = store.dispatch(
              {
                type: "PostMessage",
                swarmId,
                actor: auth.actor,
                actorTurnId: auth.turnId,
                body: text,
                channel,
                explicitMentions,
              },
              { idempotencyKey },
            );
            sendJson(res, 200, { ok: true, events });
            return;
          }

          case "model": {
            const targetName = optionalString(body, "name") ?? auth.actor;
            const profile = requireString(body, "profile");
            const model = optionalString(body, "model");
            const reason = optionalString(body, "reason");
            const events = store.dispatch(
              {
                type: "SwitchModel",
                swarmId,
                actor: auth.actor,
                targetName,
                profile,
                model,
                reason,
              },
              { idempotencyKey },
            );
            sendJson(res, 200, { ok: true, events });
            return;
          }

          case "kill": {
            const targetName = requireString(body, "name");
            const merge = optionalBoolean(body, "merge") ?? false;
            const discard = optionalBoolean(body, "discard") ?? false;
            const reason = optionalString(body, "reason");
            const verifyCommand = optionalString(body, "verifyCommand") ?? swarm.verifyCommand;
            const exact = swarm.members[targetName];
            const canKill = (m: MemberState) =>
              m.role !== "coordinator" &&
              (auth.actor === "human" || auth.actor === "coordinator" || m.parentName === auth.actor);

            if (exact) {
              if (exact.role === "coordinator") {
                sendError(res, 403, "FORBIDDEN_ACTION", "Cannot kill the coordinator.");
                return;
              }
              if (!canKill(exact)) {
                sendError(
                  res,
                  403,
                  "FORBIDDEN_OWNERSHIP",
                  `Actor '${auth.actor}' cannot kill '${targetName}'.`,
                );
                return;
              }
              if (exact.state === "killed") {
                sendJson(res, 200, { ok: true, events: [], result: { killed: [] } });
                return;
              }

              let teardown: Awaited<ReturnType<typeof teardownWorkspaceAsync>>;
              try {
                teardown = await teardownWorkspaceAsync({
                  rootWorkspace: swarm.rootWorkspace,
                  workspacePath: exact.workspacePath,
                  branchName: exact.branchName,
                  mode: exact.workspaceMode,
                  merge,
                  discard,
                  memberName: exact.name,
                  verifyCommand,
                });
              } catch (err) {
                if (
                  err instanceof WorkspaceError &&
                  (err.code === "MERGE_CONFLICT" || err.code === "MERGE_VERIFY_FAILED")
                ) {
                  postMergeGateHandoff(store, swarmId, exact, auth.actor, err);
                  sendJson(res, 409, {
                    ok: false,
                    handoffPosted: true,
                    error: {
                      code: err.code,
                      message: err.message,
                      details: err.details,
                    },
                  });
                  return;
                }
                throw err;
              }

              const events = store.dispatch(
                {
                  type: "KillMember",
                  swarmId,
                  actor: auth.actor,
                  targetName,
                  reason:
                    reason ??
                    (teardown.merged
                      ? `merged ${teardown.commitsMerged} commit(s)`
                      : discard
                        ? "discarded workspace"
                        : "clean teardown"),
                },
                { idempotencyKey },
              );
              const didKill = events.some((e) => e.type === "MemberKilled");
              sendJson(res, 200, {
                ok: true,
                events,
                result: { ...teardown, killed: didKill ? [exact.name] : [] },
              });
              return;
            }

            const groupMatches = Object.values(swarm.members).filter(
              (m) => m.role !== "coordinator" && m.state !== "killed" && isGroupMemberMatch(m.name, targetName),
            );
            if (groupMatches.length === 0) {
              sendError(res, 404, "MEMBER_NOT_FOUND", `Member '${targetName}' not found.`);
              return;
            }
            const permitted = groupMatches.filter(canKill);
            if (permitted.length === 0) {
              sendError(
                res,
                403,
                "FORBIDDEN_OWNERSHIP",
                `Actor '${auth.actor}' cannot kill group '${targetName}'.`,
              );
              return;
            }

            const teardowns: Record<string, Awaited<ReturnType<typeof teardownWorkspaceAsync>>> = {};
            const killedNames: string[] = [];
            const allEvents: LedgerEvent[] = [];
            for (const target of permitted) {
              const latestTarget = store.getState().swarms[swarmId]?.members[target.name];
              if (!latestTarget || latestTarget.state === "killed") {
                continue;
              }
              try {
                teardowns[target.name] = await teardownWorkspaceAsync({
                  rootWorkspace: swarm.rootWorkspace,
                  workspacePath: latestTarget.workspacePath,
                  branchName: latestTarget.branchName,
                  mode: latestTarget.workspaceMode,
                  merge,
                  discard,
                  memberName: latestTarget.name,
                  verifyCommand,
                });
              } catch (err) {
                if (
                  err instanceof WorkspaceError &&
                  (err.code === "MERGE_CONFLICT" || err.code === "MERGE_VERIFY_FAILED")
                ) {
                  postMergeGateHandoff(store, swarmId, latestTarget, auth.actor, err);
                  sendJson(res, 409, {
                    ok: false,
                    handoffPosted: true,
                    result: { killed: killedNames, teardowns },
                    error: {
                      code: err.code,
                      message: err.message,
                      details: err.details,
                    },
                  });
                  return;
                }
                throw err;
              }
              const killEvs = store.dispatch(
                {
                  type: "KillMember",
                  swarmId,
                  actor: auth.actor,
                  targetName: latestTarget.name,
                  reason:
                    reason ??
                    (merge
                      ? "merged group workspace"
                      : discard
                        ? "discarded group workspace"
                        : "group teardown"),
                },
                { idempotencyKey: idempotencyKey ? `${idempotencyKey}:${latestTarget.name}` : undefined },
              );
              allEvents.push(...killEvs);
              if (killEvs.some((e) => e.type === "MemberKilled")) {
                killedNames.push(latestTarget.name);
              }
            }

            sendJson(res, 200, {
              ok: true,
              events: allEvents,
              result: { killed: killedNames, teardowns },
            });
            return;
          }

          case "channel": {
            const op = requireString(body, "op");
            if (op === "list") {
              sendJson(res, 200, {
                ok: true,
                events: [],
                result: { channels: Object.values(swarm.channels) },
              });
              return;
            }
            if (op !== "create" && op !== "subscribe" && op !== "unsubscribe" && op !== "archive") {
              throw new ValidationError(
                `Invalid channel op '${op}': expected create, subscribe, unsubscribe, archive, or list.`,
              );
            }
            const channel = optionalString(body, "channel") ?? optionalString(body, "name");
            if (!channel) {
              throw new ValidationError("Field 'channel' must be a non-empty string.");
            }
            const topic = optionalString(body, "topic");
            const memberName = optionalString(body, "member") ?? optionalString(body, "memberName");
            const events = store.dispatch(
              {
                type: "ManageChannel",
                swarmId,
                actor: auth.actor,
                op: op as ChannelOp,
                channel,
                topic,
                memberName,
              },
              { idempotencyKey },
            );
            const updatedSwarm = store.getState().swarms[swarmId];
            sendJson(res, 200, {
              ok: true,
              events,
              result: { channels: Object.values(updatedSwarm?.channels ?? {}) },
            });
            return;
          }

          case "title": {
            const title = requireString(body, "title");
            const events = store.dispatch(
              {
                type: "SetTitle",
                swarmId,
                actor: auth.actor,
                title,
              },
              { idempotencyKey },
            );
            sendJson(res, 200, { ok: true, events });
            return;
          }

          case "ask": {
            const key = requireString(body, "key");
            const title = requireString(body, "title");
            const text = requireString(body, "text");
            const optionsArr = optionalStringArray(body, "options") ?? [];
            const events = store.dispatch(
              {
                type: "AskHumanCard",
                swarmId,
                actor: auth.actor,
                actorTurnId: auth.turnId,
                key,
                title,
                text,
                options: optionsArr,
              },
              { idempotencyKey },
            );
            sendJson(res, 200, { ok: true, events });
            return;
          }

          case "answer": {
            if (auth.isTurnAuthenticated) {
              sendError(
                res,
                403,
                "FORBIDDEN_ACTION",
                "Worker turn tokens cannot self-approve human cards.",
              );
              return;
            }
            const cardId = requireString(body, "cardId");
            const selectedOption = requireString(body, "selectedOption");
            const answeredBy = optionalString(body, "answeredBy") ?? "human";
            const comment = optionalString(body, "comment");
            const events = store.dispatch(
              {
                type: "AnswerHumanCard",
                swarmId,
                cardId,
                selectedOption,
                answeredBy,
                comment,
              },
              { idempotencyKey },
            );
            sendJson(res, 200, { ok: true, events });
            return;
          }

          case "complete": {
            const summary = requireString(body, "summary");
            if (auth.isTurnAuthenticated && auth.turnId) {
              const turn = swarm.turns[auth.turnId];
              const member = swarm.members[auth.actor];
              if (
                turn &&
                member &&
                !enforceStopHooksOrSend409(res, {
                  swarm,
                  member,
                  turn,
                  claimsDone: true,
                })
              ) {
                return;
              }
            }
            const events = store.dispatch(
              {
                type: "CompleteSwarm",
                swarmId,
                actor: auth.actor,
                summary,
              },
              { idempotencyKey },
            );
            sendJson(res, 200, { ok: true, events });
            return;
          }

          case "external_event": {
            const source = requireString(body, "source");
            const summary = requireString(body, "summary");
            const targetMember = optionalString(body, "targetMember");
            const payloadLabel = optionalString(body, "payloadLabel") ?? source;
            const payloadText = requireString(body, "payloadText");
            const attachment = writeUntrustedDataFile(
              store.stateDir,
              swarmId,
              payloadLabel,
              payloadText,
            );
            const events = store.dispatch(
              {
                type: "InjectExternalEvent",
                swarmId,
                source,
                summary,
                targetMember,
                attachments: [attachment],
              },
              { idempotencyKey },
            );
            sendJson(res, 200, { ok: true, events, result: { attachment } });
            return;
          }

          default:
            sendError(res, 400, "UNKNOWN_ACTION", `Unsupported action '${action}'.`);
            return;
        }
      }

      sendError(res, 404, "NOT_FOUND", `Route '${method} ${pathname}' not found.`);
    } catch (err) {
      if (err instanceof ValidationError) {
        sendError(res, 400, err.code, err.message);
        return;
      }
      if (err instanceof KernelDecisionError) {
        const status =
          err.code === "SWARM_NOT_FOUND" || err.code === "MEMBER_NOT_FOUND" || err.code === "CARD_NOT_FOUND"
            ? 404
            : err.code === "FORBIDDEN_OWNERSHIP" ||
                err.code === "FORBIDDEN_ACTION" ||
                err.code === "INVALID_TURN_TOKEN"
              ? 403
              : 409;
        sendError(res, status, err.code, err.message);
        return;
      }
      if (err instanceof WorkspaceError) {
        sendJson(res, 409, {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
        return;
      }
      sendError(res, 500, "INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${formatHttpHostForUrl(host)}:${actualPort}`;

  return {
    server,
    host,
    port: actualPort,
    url,
    close: async () => {
      if (watchdogTimer !== undefined) {
        clearInterval(watchdogTimer);
        watchdogTimer = undefined;
      }
      unsubscribe();
      for (const cleanupWait of Array.from(waitCleanups)) {
        cleanupWait();
      }
      waitCleanups.clear();
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
