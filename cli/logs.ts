import { stripVTControlCharacters } from "node:util";
import type {
  ApprovalCard,
  BoardPost,
  LedgerEvent,
  StoreState,
  SwarmState,
  TurnRecord,
  TurnStreamEvent,
} from "../kernel/types.ts";

export interface LogsOptions {
  swarmId: string;
  apiUrl?: string;
  operatorToken?: string;
  lines?: number | string;
  follow?: boolean;
  signal?: AbortSignal;
  /** Receives one formatted line at a time, without the trailing newline. */
  write?: (line: string) => void;
}

function formatLine(timestampMs: number, message: string): string {
  // Board posts and worker output may contain terminal escapes or embedded newlines.
  const text = stripVTControlCharacters(message).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trimEnd();
  const timestamp = new Date(timestampMs).toJSON() ?? "invalid-time";
  return `${timestamp} ${text}`;
}

function boardText(post: BoardPost): string {
  return `[board #${post.seq} #${post.channel} ${post.kind}] @${post.author} ${post.body}`;
}

function turnText(
  turn: Pick<TurnRecord, "memberName" | "turnId">,
  status: TurnRecord["status"],
  detail?: string,
): string {
  return `[turn ${turn.turnId} ${status}] @${turn.memberName}${detail ? " " + detail : ""}`;
}

function cardAskedText(card: ApprovalCard): string {
  return `[card ${card.cardId} asked] @${card.memberName} ${card.title}`;
}

function cardAnsweredText(card: Pick<ApprovalCard, "cardId" | "answeredBy" | "selectedOption">): string {
  return `[card ${card.cardId} answered] @${card.answeredBy} ${card.selectedOption}`;
}

export function formatLedgerEvent(event: LedgerEvent): string | undefined {
  const { timestampMs, type, payload } = event;
  switch (type) {
    case "BoardPosted":
      return formatLine(timestampMs, boardText(payload.post));
    case "TurnClaimed":
      return formatLine(timestampMs, turnText(payload.turn, "claimed", payload.turn.profile));
    case "TurnCompleted":
      return formatLine(timestampMs, turnText(payload, "completed", payload.summary));
    case "TurnFailed":
      return formatLine(timestampMs, turnText(payload, "failed", payload.error));
    case "CardAsked":
      return formatLine(timestampMs, cardAskedText(payload.card));
    case "CardAnswered":
      return formatLine(timestampMs, cardAnsweredText(payload));
  }
}

export function formatTurnStream(event: TurnStreamEvent): string {
  const phase = event.phase ? ` ${event.phase}` : "";
  return formatLine(
    event.timestampMs,
    `[stream ${event.turnId} ${event.kind}${phase}] @${event.memberName} ${event.text}`,
  );
}

// The swarm endpoint exposes state, not ledger entries. Reconstruct both ends
// of each turn/card, including transitions since the initial GET when following.
export function formatLogHistory(swarm: SwarmState, lines = 20, previous?: SwarmState): string[] {
  if (lines === 0) return [];
  const entries: { time: number; text: string }[] = [];
  for (const turn of Object.values(swarm.turns)) {
    const old = previous?.turns[turn.turnId];
    if (!old) {
      entries.push({ time: turn.startedAtMs, text: turnText(turn, "claimed", turn.profile) });
    }
    if (turn.finishedAtMs !== undefined && old?.finishedAtMs === undefined) {
      entries.push({ time: turn.finishedAtMs, text: turnText(turn, turn.status, turn.error ?? turn.summary) });
    }
  }
  for (const card of Object.values(swarm.cards)) {
    const old = previous?.cards[card.cardId];
    if (!old) entries.push({ time: card.createdAtMs, text: cardAskedText(card) });
    if (card.answeredAtMs !== undefined && old?.answeredAtMs === undefined) {
      entries.push({ time: card.answeredAtMs, text: cardAnsweredText(card) });
    }
  }
  for (const post of swarm.board.slice(previous?.board.length ?? 0)) {
    entries.push({ time: post.timestampMs, text: boardText(post) });
  }
  return entries
    .sort((a, b) => a.time - b.time)
    .slice(-lines)
    .map(({ time, text }) => formatLine(time, text));
}

export async function* readSseFrames(chunks: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder();
  let pending = "";
  let event = "";
  let data: string[] = [];
  for await (const chunk of chunks) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
    pending = lines.pop()!;
    for (const line of lines) {
      if (line === "") {
        if (data.length) yield { event, data: data.join("\n") };
        event = "";
        data = [];
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }
  }
}

export async function runLogsCommand(options: LogsOptions): Promise<void> {
  const swarmId = options.swarmId;
  if (!swarmId?.trim()) throw new Error("Missing --swarm");
  const rawLines = String(options.lines ?? 20).trim();
  const lines = Number(rawLines);
  if (!/^\d+$/.test(rawLines) || !Number.isSafeInteger(lines)) {
    throw new Error("--lines must be a non-negative integer.");
  }
  const apiUrl = options.apiUrl ?? process.env.SWARMLOOP_API_URL ?? "http://127.0.0.1:7788";
  const token = (options.operatorToken ?? process.env.SWARMLOOP_OPERATOR_TOKEN)?.trim();
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const interrupt = () => controller.abort();
  const write = (line: string) => {
    signal.throwIfAborted();
    (options.write ?? console.log)(line);
  };

  async function get(path: string, accept: string) {
    const headers: Record<string, string> = { accept };
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetch(new URL(path, apiUrl), { headers, signal });
    if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status} ${response.statusText}`);
    return response;
  }

  process.once("SIGINT", interrupt);
  try {
    const response = await get(`/v1/swarms/${encodeURIComponent(swarmId)}`, "application/json");
    const history = (await response.json()) as SwarmState;
    for (const line of formatLogHistory(history, lines)) write(line);
    if (options.follow === false || signal.aborted) return;

    const stream = await get("/v1/events/stream", "text/event-stream");
    if (!stream.body) throw new Error("Missing event stream body.");
    for await (const frame of readSseFrames(stream.body)) {
      if (signal.aborted) return;
      if (frame.event === "snapshot") {
        // Cover events between the history request and subscription without
        // replaying old entries (even when --lines is zero).
        const current = (JSON.parse(frame.data) as StoreState).swarms[swarmId];
        if (current) {
          for (const line of formatLogHistory(current, Infinity, history)) write(line);
        }
      } else if (frame.event === "ledger") {
        for (const event of JSON.parse(frame.data) as LedgerEvent[]) {
          if (event.swarmId !== swarmId) continue;
          const line = formatLedgerEvent(event);
          if (line) write(line);
        }
      } else if (frame.event === "turn_stream") {
        const event = JSON.parse(frame.data) as TurnStreamEvent;
        if (event.swarmId === swarmId) write(formatTurnStream(event));
      }
    }
    if (!signal.aborted) throw new Error("Event stream disconnected.");
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    process.off("SIGINT", interrupt);
    controller.abort();
  }
}
