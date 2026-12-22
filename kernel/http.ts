import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { expandMemberNames, isGroupMemberMatch } from "./mentions.ts";
import { explainWhy, getMemberByTurnTokenHash, isPostVisibleToMember } from "./query.ts";
import { EventSourcedStore, hashTurnToken } from "./store.ts";
import {
  KernelDecisionError,
  type AddMemberProvisionedSpec,
  type BoardPost,
  type ChannelOp,
  type LedgerEvent,
  type MemberState,
  type SwarmState,
  type WorkspaceMode,
} from "./types.ts";
import {
  isRecord,
  optionalBoolean,
  optionalPositiveInt,
  optionalString,
  optionalStringArray,
  parseWorkspaceMode,
  requireString,
  ValidationError,
} from "../protocol/schema.ts";
import { writeUntrustedDataFile } from "../protocol/receipt.ts";
import {
  inspectWorkspaceLanding,
  provisionWorkspace,
  teardownWorkspace,
  WorkspaceError,
} from "../workspace/git-worktree.ts";

export interface ProfileSummary {
  id: string;
  driver: string;
  description: string;
}

export interface KernelHttpOptions {
  store: EventSourcedStore;
  host?: string;
  port?: number;
  defaultCoordinatorProfile?: string;
  listProfiles?: () => ProfileSummary[];
  renderDashboard?: () => string;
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

function sendError(res: ServerResponse, statusCode: number, code: string, message: string): void {
  sendJson(res, statusCode, { ok: false, error: { code, message } });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      throw new ValidationError("Request payload exceeds 2 MB limit.");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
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
  const sseClients = new Set<ServerResponse>();
  const waitCleanups = new Set<() => void>();

  const unsubscribe = store.subscribe((events: LedgerEvent[]) => {
    if (sseClients.size === 0) return;
    const payload = `event: ledger\ndata: ${JSON.stringify(events)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  });

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", `http://${host}:${port}`);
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

      if (method === "GET" && pathname === "/v1/state") {
        sendJson(res, 200, store.getState());
        return;
      }

      if (method === "GET" && pathname === "/v1/profiles") {
        sendJson(res, 200, {
          profiles: options.listProfiles?.() ?? [],
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/events/stream") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(`event: snapshot\ndata: ${JSON.stringify(store.getState())}\n\n`);
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/swarms") {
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
        const initialMessage = optionalString(body, "initialMessage");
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

      const swarmMatch = /^\/v1\/swarms\/([^/]+)$/.exec(pathname);
      if (method === "GET" && swarmMatch) {
        const swarmId = decodeURIComponent(swarmMatch[1]);
        const swarm = store.getState().swarms[swarmId];
        if (!swarm) {
          sendError(res, 404, "SWARM_NOT_FOUND", `Swarm '${swarmId}' not found.`);
          return;
        }
        sendJson(res, 200, swarm);
        return;
      }

      const waitMatch = /^\/v1\/swarms\/([^/]+)\/wait$/.exec(pathname);
      if (method === "GET" && waitMatch) {
        const swarmId = decodeURIComponent(waitMatch[1]);
        const swarm = store.getState().swarms[swarmId];
        if (!swarm) {
          sendError(res, 404, "SWARM_NOT_FOUND", `Swarm '${swarmId}' not found.`);
          return;
        }

        const sinceParam = parsedUrl.searchParams.get("since");
        const since = sinceParam !== null ? Number.parseInt(sinceParam, 10) : 0;
        if (!Number.isInteger(since) || since < 0) {
          throw new ValidationError("Query parameter 'since' must be a non-negative integer.");
        }

        let memberName = parsedUrl.searchParams.get("member")?.trim() || undefined;
        if (!memberName) {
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
        if (!swarm) {
          sendError(res, 404, "SWARM_NOT_FOUND", `Swarm '${swarmId}' not found.`);
          return;
        }

        const body = await readJsonBody(req);
        const action = requireString(body, "action");
        const idempotencyKey = optionalString(body, "idempotencyKey");
        const auth = resolveActorFromRequest(req, swarm, optionalString(body, "actor"));

        switch (action) {
          case "add": {
            const baseName = requireString(body, "name");
            const brief = requireString(body, "brief");
            const profile =
              optionalString(body, "profile") ??
              swarm.members[auth.actor]?.profile ??
              swarm.members.coordinator.profile;
            const model = optionalString(body, "model");
            const workspaceMode: WorkspaceMode = parseWorkspaceMode(body.workspace);
            const forkFrom = optionalString(body, "fork");
            const channels = optionalStringArray(body, "channels");
            const n = optionalPositiveInt(body, "n");
            const tasks = optionalStringArray(body, "tasks");

            const expanded = expandMemberNames(baseName, { n, tasks });
            const parentWs =
              auth.actor === "human"
                ? swarm.rootWorkspace
                : (swarm.members[auth.actor]?.workspacePath ?? swarm.rootWorkspace);

            const provisioned: AddMemberProvisionedSpec[] = expanded.names.map((name, idx) => {
              const ws = provisionWorkspace({
                stateDir: store.stateDir,
                rootWorkspace: swarm.rootWorkspace,
                parentWorkspace: parentWs,
                swarmId,
                memberName: name,
                mode: workspaceMode,
              });
              return {
                name,
                workspaceMode: ws.workspaceMode,
                workspacePath: ws.workspacePath,
                branchName: ws.branchName,
                taskSlice: expanded.slices[idx],
              };
            });

            const events = store.dispatch(
              {
                type: "AddMembers",
                swarmId,
                actor: auth.actor,
                actorTurnId: auth.turnId,
                baseName,
                profile,
                model,
                brief,
                workspaceMode,
                forkFrom,
                channels,
                n,
                tasks,
                provisioned,
              },
              { idempotencyKey },
            );
            sendJson(res, 200, { ok: true, events, result: { added: expanded.names } });
            return;
          }

          case "post": {
            const text = requireString(body, "body");
            const channel = optionalString(body, "channel");
            const explicitMentions = optionalStringArray(body, "mentions");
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

              const teardown = teardownWorkspace({
                rootWorkspace: swarm.rootWorkspace,
                workspacePath: exact.workspacePath,
                branchName: exact.branchName,
                mode: exact.workspaceMode,
                merge,
                discard,
                memberName: exact.name,
              });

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
              sendJson(res, 200, { ok: true, events, result: { ...teardown, killed: [exact.name] } });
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

            const teardowns: Record<string, ReturnType<typeof teardownWorkspace>> = {};
            for (const target of permitted) {
              teardowns[target.name] = teardownWorkspace({
                rootWorkspace: swarm.rootWorkspace,
                workspacePath: target.workspacePath,
                branchName: target.branchName,
                mode: target.workspaceMode,
                merge,
                discard,
                memberName: target.name,
              });
            }

            const events = store.dispatch(
              {
                type: "KillMember",
                swarmId,
                actor: auth.actor,
                targetName,
                reason: reason ?? (merge ? "merged group workspaces" : discard ? "discarded group workspaces" : "group teardown"),
              },
              { idempotencyKey },
            );
            sendJson(res, 200, {
              ok: true,
              events,
              result: { killed: permitted.map((m) => m.name), teardowns },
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
        sendError(res, 409, err.code, err.message);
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
  const url = `http://${host}:${actualPort}`;

  return {
    server,
    host,
    port: actualPort,
    url,
    close: async () => {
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
