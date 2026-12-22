import http from "node:http";
import https from "node:https";
import type {
  BoardPost,
  HandoffMode,
  MemberArchetype,
  SessionRef,
  StoreState,
  SwarmLimits,
  SwarmState,
  TokenUsage,
  TurnErrorKind,
  TurnStreamEvent,
  TurnStreamKind,
  WorkspaceMode,
} from "../kernel/types.ts";

export interface SwarmClientOptions {
  apiUrl: string;
  token?: string;
  operatorToken?: string;
}

export interface WaitBoardOptions {
  since: number;
  member?: string;
  mentionsOnly?: boolean;
  timeoutMs?: number;
}

export interface WaitBoardResponse {
  ok: boolean;
  timedOut: boolean;
  posts: BoardPost[];
  latestSeq: number;
}

export interface ActionResponse {
  ok: boolean;
  events?: unknown[];
  result?: Record<string, unknown>;
  handoffPosted?: boolean;
  error?: { code: string; message: string; details?: Record<string, unknown> };
}

export interface ClaimedJob {
  jobId: string;
  turnId: string;
  swarmId: string;
  memberName: string;
  role?: "coordinator" | "worker";
  archetype?: MemberArchetype;
  profile: string;
  model?: string;
  workspaceMode: WorkspaceMode;
  workspacePath: string;
  branchName?: string;
  owns?: string[];
  sessionRef?: SessionRef | null;
  sessionRotationCount?: number;
  turnToken: string;
  leaseExpiresAtMs: number;
  handoffMode: HandoffMode;
  triggerPostSeqs: number[];
  unreadPosts: BoardPost[];
}

export interface StreamChunkInput {
  kind?: TurnStreamKind;
  phase?: string;
  text: string;
  timestampMs?: number;
}

export interface SwarmStreamsResponse {
  ok: boolean;
  swarmId: string;
  events: TurnStreamEvent[];
  latestStreamSeq: number;
}

export interface ClaimJobResponse {
  ok: boolean;
  job: ClaimedJob | null;
}

export class SwarmHttpClient {
  readonly apiUrl: string;
  readonly token?: string;

  constructor(options: SwarmClientOptions) {
    this.apiUrl = options.apiUrl.replace(/\/+$/, "");
    this.token = options.token ?? options.operatorToken;
  }

  private async request<T>(method: string, urlPath: string, body?: unknown): Promise<T> {
    const target = new URL(urlPath, this.apiUrl);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;

    return await new Promise<T>((resolve, reject) => {
      const headers: Record<string, string> = {
        accept: "application/json",
      };
      if (this.token) {
        headers.authorization = `Bearer ${this.token}`;
      }
      if (payload !== undefined) {
        headers["content-type"] = "application/json";
        headers["content-length"] = String(Buffer.byteLength(payload));
      }

      const transport = target.protocol === "https:" ? https : http;
      const req = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port,
          path: target.pathname + target.search,
          method,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed: unknown;
            try {
              parsed = raw ? JSON.parse(raw) : {};
            } catch {
              reject(new Error(`HTTP ${res.statusCode}: invalid JSON response: ${raw.slice(0, 200)}`));
              return;
            }
            if ((res.statusCode ?? 500) >= 400) {
              const errObj = parsed as {
                error?: { code?: string; message?: string; details?: Record<string, unknown> };
              };
              const msg = errObj.error?.message || raw || `HTTP ${res.statusCode}`;
              const err = new Error(msg) as Error & {
                code?: string;
                statusCode?: number;
                details?: Record<string, unknown>;
              };
              err.code = errObj.error?.code;
              err.statusCode = res.statusCode;
              err.details = errObj.error?.details;
              reject(err);
              return;
            }
            resolve(parsed as T);
          });
        },
      );

      req.on("error", reject);
      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    });
  }

  health(): Promise<{ ok: boolean; swarms: number }> {
    return this.request("GET", "/v1/health");
  }

  getState(): Promise<StoreState> {
    return this.request("GET", "/v1/state");
  }

  getProfiles(): Promise<{ profiles: Array<{ id: string; driver: string; description: string }> }> {
    return this.request("GET", "/v1/profiles");
  }

  getSwarm(swarmId: string): Promise<SwarmState> {
    return this.request("GET", `/v1/swarms/${encodeURIComponent(swarmId)}`);
  }

  getSwarmStreams(
    swarmId: string,
    options?: { turnId?: string; member?: string; since?: number; limit?: number },
  ): Promise<SwarmStreamsResponse> {
    const params = new URLSearchParams();
    if (options?.turnId) params.set("turnId", options.turnId);
    if (options?.member) params.set("member", options.member);
    if (options?.since !== undefined) params.set("since", String(options.since));
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    const qs = params.toString();
    return this.request(
      "GET",
      `/v1/swarms/${encodeURIComponent(swarmId)}/streams${qs ? `?${qs}` : ""}`,
    );
  }

  getWhy(swarmId: string, turnId?: string): Promise<{ text: string }> {
    const query = turnId ? `?turnId=${encodeURIComponent(turnId)}` : "";
    return this.request("GET", `/v1/swarms/${encodeURIComponent(swarmId)}/why${query}`);
  }

  waitForBoard(swarmId: string, options: WaitBoardOptions): Promise<WaitBoardResponse> {
    const params = new URLSearchParams();
    params.set("since", String(options.since));
    if (options.member) {
      params.set("member", options.member);
    }
    if (options.mentionsOnly !== undefined) {
      params.set("mentionsOnly", String(options.mentionsOnly));
    }
    if (options.timeoutMs !== undefined) {
      params.set("timeoutMs", String(options.timeoutMs));
    }
    return this.request(
      "GET",
      `/v1/swarms/${encodeURIComponent(swarmId)}/wait?${params.toString()}`,
    );
  }

  getWorkspaceDiff(
    swarmId: string,
    memberName: string,
  ): Promise<{
    clean: boolean;
    modifiedFiles: string[];
    unmergedCommits: string[];
    diffStat: string;
    diffPreview: string;
  }> {
    return this.request(
      "GET",
      `/v1/swarms/${encodeURIComponent(swarmId)}/workspaces/${encodeURIComponent(memberName)}/diff`,
    );
  }

  createSwarm(input: {
    swarmId?: string;
    title: string;
    goal: string;
    rootWorkspace: string;
    coordinatorProfile?: string;
    coordinatorModel?: string;
    verifyCommand?: string;
    limits?: Partial<SwarmLimits>;
    initialMessage?: string;
  }): Promise<{ swarmId: string; swarm: SwarmState }> {
    return this.request("POST", "/v1/swarms", input);
  }

  claimJob(input?: {
    workerId?: string;
    swarmId?: string;
    memberName?: string;
    profiles?: string[];
    leaseMs?: number;
    sameProfileForkSupported?: boolean;
  }): Promise<ClaimJobResponse> {
    return this.request("POST", "/v1/jobs/claim", input ?? {});
  }

  heartbeatJob(
    jobId: string,
    input?: { workerId?: string; leaseMs?: number },
  ): Promise<{ ok: boolean; jobId: string; leaseExpiresAtMs: number }> {
    return this.request("POST", `/v1/jobs/${encodeURIComponent(jobId)}/heartbeat`, input ?? {});
  }

  streamJob(
    jobId: string,
    input:
      | {
          workerId?: string;
          kind?: TurnStreamKind;
          phase?: string;
          text: string;
          timestampMs?: number;
        }
      | {
          workerId?: string;
          chunks: StreamChunkInput[];
        },
  ): Promise<{ ok: boolean; jobId: string; accepted: number; latestStreamSeq: number }> {
    return this.request("POST", `/v1/jobs/${encodeURIComponent(jobId)}/stream`, input);
  }

  completeJob(
    jobId: string,
    input?: {
      workerId?: string;
      summary?: string;
      sessionRef?: SessionRef | null;
      usage?: TokenUsage;
      finalPost?: { body: string; channel?: string; mentions?: string[] };
      completeSwarmSummary?: string;
    },
  ): Promise<{ ok: boolean; events: unknown[] }> {
    return this.request("POST", `/v1/jobs/${encodeURIComponent(jobId)}/complete`, input ?? {});
  }

  failJob(
    jobId: string,
    input: {
      workerId?: string;
      error: string;
      errorKind?: TurnErrorKind;
      rewindCursor?: boolean;
      limitedUntilMs?: number;
      resetState?: "waiting" | "stopped";
    },
  ): Promise<{ ok: boolean; events: unknown[] }> {
    return this.request("POST", `/v1/jobs/${encodeURIComponent(jobId)}/fail`, input);
  }

  action(
    swarmId: string,
    payload:
      | {
          action: "add";
          actor?: string;
          name: string;
          archetype?: MemberArchetype;
          profile?: string;
          model?: string;
          brief: string;
          workspace?: WorkspaceMode;
          fork?: string;
          channels?: string[];
          owns?: string[];
          n?: number;
          tasks?: string[];
        }
      | {
          action: "post";
          actor?: string;
          body: string;
          channel?: string;
          mentions?: string[];
        }
      | {
          action: "model";
          actor?: string;
          name: string;
          profile: string;
          model?: string;
          reason?: string;
        }
      | {
          action: "kill";
          actor?: string;
          name: string;
          merge?: boolean;
          discard?: boolean;
          reason?: string;
          verifyCommand?: string;
        }
      | {
          action: "title";
          actor?: string;
          title: string;
        }
      | {
          action: "channel";
          actor?: string;
          op: "create" | "subscribe" | "unsubscribe" | "archive" | "list";
          channel?: string;
          topic?: string;
          member?: string;
        }
      | {
          action: "ask";
          actor?: string;
          key: string;
          title: string;
          text: string;
          options: string[];
        }
      | {
          action: "answer";
          cardId: string;
          selectedOption: string;
          answeredBy?: string;
          comment?: string;
        }
      | {
          action: "complete";
          actor?: string;
          summary: string;
        }
      | {
          action: "external_event";
          source: string;
          summary: string;
          targetMember?: string;
          payloadLabel?: string;
          payloadText: string;
        },
  ): Promise<ActionResponse> {
    return this.request("POST", `/v1/swarms/${encodeURIComponent(swarmId)}/actions`, payload);
  }
}
