import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { decide } from "./decide.ts";
import { evolve } from "./evolve.ts";
import {
  createInitialStoreState,
  type CommandMeta,
  type KernelCommand,
  type LedgerEvent,
  type StoreState,
} from "./types.ts";

export type LedgerListener = (events: LedgerEvent[], state: StoreState) => void;

export class EventSourcedStore {
  readonly stateDir: string;
  readonly ledgerPath: string;
  private state: StoreState;
  private events: LedgerEvent[];
  private idempotencyIndex: Set<string>;
  private listeners: Set<LedgerListener>;
  private idCounter: number;

  constructor(stateDir: string) {
    this.stateDir = path.resolve(stateDir);
    this.ledgerPath = path.join(this.stateDir, "ledger.jsonl");
    this.state = createInitialStoreState();
    this.events = [];
    this.idempotencyIndex = new Set();
    this.listeners = new Set();
    this.idCounter = 0;

    fs.mkdirSync(this.stateDir, { recursive: true });
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.ledgerPath)) {
      return;
    }
    const raw = fs.readFileSync(this.ledgerPath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const event = JSON.parse(trimmed) as LedgerEvent;
      this.events.push(event);
      if (event.idempotencyKey) {
        this.idempotencyIndex.add(event.idempotencyKey);
      }
      this.state = evolve(this.state, event);
    }
  }

  getState(): StoreState {
    return this.state;
  }

  getEvents(): readonly LedgerEvent[] {
    return this.events;
  }

  subscribe(listener: LedgerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private makeSeed(): string {
    this.idCounter += 1;
    const rand = crypto.randomBytes(3).toString("hex");
    return `${this.state.lastSeq + 1}-${this.idCounter}-${rand}`;
  }

  dispatch(command: KernelCommand, options?: { nowMs?: number; idempotencyKey?: string; idSeed?: string }): LedgerEvent[] {
    const idempotencyKey = options?.idempotencyKey;
    if (idempotencyKey && this.idempotencyIndex.has(idempotencyKey)) {
      return [];
    }

    const meta: CommandMeta = {
      nowMs: options?.nowMs ?? Date.now(),
      idSeed: options?.idSeed ?? this.makeSeed(),
      idempotencyKey,
    };

    const produced = decide(this.state, command, meta);
    if (produced.length === 0) {
      return [];
    }

    this.appendEventsSync(produced);

    for (const ev of produced) {
      this.events.push(ev);
      if (ev.idempotencyKey) {
        this.idempotencyIndex.add(ev.idempotencyKey);
      }
      this.state = evolve(this.state, ev);
    }

    for (const listener of this.listeners) {
      listener(produced, this.state);
    }
    return produced;
  }

  recoverOrphanedTurns(nowMs?: number): LedgerEvent[] {
    const recovered: LedgerEvent[] = [];
    for (const swarm of Object.values(this.state.swarms)) {
      for (const member of Object.values(swarm.members)) {
        if (member.state === "working" && member.activeTurnId) {
          const evs = this.dispatch(
            {
              type: "FailTurn",
              swarmId: swarm.swarmId,
              turnId: member.activeTurnId,
              memberName: member.name,
              error: "daemon_restart_recovery",
              resetState: "stopped",
              rewindCursor: true,
            },
            { nowMs },
          );
          recovered.push(...evs);
        }
      }
    }
    return recovered;
  }

  private appendEventsSync(events: readonly LedgerEvent[]): void {
    const payload = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const fd = fs.openSync(this.ledgerPath, "a");
    try {
      fs.writeSync(fd, payload, null, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
}

export function hashTurnToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}
