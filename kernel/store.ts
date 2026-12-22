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

export const CURRENT_SCHEMA_VERSION = 2;
export const SNAPSHOT_VERSION = CURRENT_SCHEMA_VERSION;
export const DEFAULT_SNAPSHOT_INTERVAL_EVENTS = 100;

export class SchemaVersionError extends Error {
  readonly code = "SCHEMA_VERSION_UNSUPPORTED";

  constructor(message: string) {
    super(message);
    this.name = "SchemaVersionError";
  }
}

export interface SchemaMetadata {
  schemaVersion: number;
}

export interface StoreSnapshot {
  version: number;
  snapshotSeq: number;
  state: StoreState;
  idempotencyKeys: string[];
}

export interface EventSourcedStoreOptions {
  snapshotIntervalEvents?: number;
}

export interface StoreLoadStats {
  loadedFromSnapshot: boolean;
  snapshotSeq: number;
  replayedLedgerEvents: number;
  fallbackReason?: string;
  truncatedTrailingBytes?: number;
}

interface LedgerBootRead {
  exists: boolean;
  rawComplete: string;
  truncateToBytes: number | null;
  truncatedTrailingBytes: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidLedgerEventShape(value: unknown): value is LedgerEvent {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.seq === "number" &&
    Number.isInteger(value.seq) &&
    value.seq >= 1 &&
    typeof value.eventId === "string" &&
    typeof value.timestampMs === "number" &&
    Number.isFinite(value.timestampMs) &&
    typeof value.swarmId === "string" &&
    typeof value.type === "string" &&
    isPlainObject(value.payload)
  );
}

function parseLedgerEventLine(trimmed: string, lineNumber: number): LedgerEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Corrupted ledger.jsonl at line ${lineNumber}: ${msg}`);
  }
  if (!isValidLedgerEventShape(parsed)) {
    throw new Error(`Corrupted ledger.jsonl at line ${lineNumber}: invalid LedgerEvent structure`);
  }
  return parsed;
}

function validateSnapshot(
  raw: unknown,
):
  | { ok: true; snapshot: StoreSnapshot; migratedFromVersion?: number }
  | { ok: false; reason: string; unsupportedFutureVersion?: number } {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "snapshot root is not a JSON object" };
  }
  if (typeof raw.version === "number" && Number.isFinite(raw.version) && raw.version > CURRENT_SCHEMA_VERSION) {
    return {
      ok: false,
      unsupportedFutureVersion: raw.version,
      reason: `SCHEMA_VERSION_UNSUPPORTED: snapshot version ${raw.version} is newer than supported version ${CURRENT_SCHEMA_VERSION}`,
    };
  }
  if (raw.version !== 1 && raw.version !== CURRENT_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: `unsupported snapshot version '${String(raw.version)}' (expected 1 or ${CURRENT_SCHEMA_VERSION})`,
    };
  }
  if (typeof raw.snapshotSeq !== "number" || !Number.isInteger(raw.snapshotSeq) || raw.snapshotSeq < 0) {
    return { ok: false, reason: "snapshotSeq must be a non-negative integer" };
  }
  if (!isPlainObject(raw.state)) {
    return { ok: false, reason: "snapshot state is not an object" };
  }
  if (
    typeof raw.state.lastSeq !== "number" ||
    !Number.isInteger(raw.state.lastSeq) ||
    raw.state.lastSeq !== raw.snapshotSeq
  ) {
    return {
      ok: false,
      reason: `snapshot state.lastSeq (${String(raw.state.lastSeq)}) does not match snapshotSeq (${raw.snapshotSeq})`,
    };
  }
  if (!isPlainObject(raw.state.swarms)) {
    return { ok: false, reason: "snapshot state.swarms is not an object" };
  }
  const validStatuses = new Set(["active", "paused_circuit_breaker", "completed", "archived"]);
  for (const [swarmId, sw] of Object.entries(raw.state.swarms)) {
    if (
      !isPlainObject(sw) ||
      sw.swarmId !== swarmId ||
      typeof sw.title !== "string" ||
      typeof sw.goal !== "string" ||
      typeof sw.rootWorkspace !== "string" ||
      typeof sw.status !== "string" ||
      !validStatuses.has(sw.status) ||
      typeof sw.createdAtMs !== "number" ||
      !Number.isFinite(sw.createdAtMs) ||
      typeof sw.updatedAtMs !== "number" ||
      !Number.isFinite(sw.updatedAtMs) ||
      typeof sw.lastActivityAtMs !== "number" ||
      !Number.isFinite(sw.lastActivityAtMs) ||
      typeof sw.consecutiveStallNotifications !== "number" ||
      !Number.isFinite(sw.consecutiveStallNotifications) ||
      !isPlainObject(sw.limits) ||
      typeof sw.limits.maxCausalHops !== "number" ||
      typeof sw.limits.maxPairPingPong !== "number" ||
      typeof sw.limits.maxTotalTurns !== "number" ||
      typeof sw.limits.stallGraceMs !== "number" ||
      typeof sw.limits.maxSessionInputTokens !== "number" ||
      !isPlainObject(sw.channels) ||
      !isPlainObject(sw.members) ||
      !Array.isArray(sw.board) ||
      !isPlainObject(sw.cards) ||
      !isPlainObject(sw.turns)
    ) {
      return { ok: false, reason: `snapshot swarm '${swarmId}' has invalid structure` };
    }
  }
  if (!Array.isArray(raw.idempotencyKeys) || !raw.idempotencyKeys.every((k) => typeof k === "string")) {
    return { ok: false, reason: "snapshot idempotencyKeys must be an array of strings" };
  }
  const migratedFromVersion = raw.version < CURRENT_SCHEMA_VERSION ? raw.version : undefined;
  return {
    ok: true,
    ...(migratedFromVersion !== undefined ? { migratedFromVersion } : {}),
    snapshot: {
      version: CURRENT_SCHEMA_VERSION,
      snapshotSeq: raw.snapshotSeq,
      state: raw.state as unknown as StoreState,
      idempotencyKeys: raw.idempotencyKeys.slice(),
    },
  };
}

export class EventSourcedStore {
  readonly stateDir: string;
  readonly ledgerPath: string;
  readonly snapshotPath: string;
  readonly schemaPath: string;
  readonly snapshotIntervalEvents: number;
  private schemaVersion: number;
  private state: StoreState;
  private events: LedgerEvent[];
  private eventsHydratedFromStart: boolean;
  private idempotencyIndex: Set<string>;
  private listeners: Set<LedgerListener>;
  private idCounter: number;
  private lastSnapshotSeq: number;
  private eventsSinceSnapshot: number;
  private loadStats: StoreLoadStats;

  constructor(stateDir: string, options?: EventSourcedStoreOptions) {
    this.stateDir = path.resolve(stateDir);
    this.ledgerPath = path.join(this.stateDir, "ledger.jsonl");
    this.snapshotPath = path.join(this.stateDir, "snapshot.json");
    this.schemaPath = path.join(this.stateDir, "schema.json");
    const rawInterval = options?.snapshotIntervalEvents;
    this.snapshotIntervalEvents =
      typeof rawInterval === "number" && Number.isFinite(rawInterval) && rawInterval >= 0
        ? Math.floor(rawInterval)
        : DEFAULT_SNAPSHOT_INTERVAL_EVENTS;
    this.schemaVersion = CURRENT_SCHEMA_VERSION;
    this.state = createInitialStoreState();
    this.events = [];
    this.eventsHydratedFromStart = true;
    this.idempotencyIndex = new Set();
    this.listeners = new Set();
    this.idCounter = 0;
    this.lastSnapshotSeq = 0;
    this.eventsSinceSnapshot = 0;
    this.loadStats = {
      loadedFromSnapshot: false,
      snapshotSeq: 0,
      replayedLedgerEvents: 0,
    };

    fs.mkdirSync(this.stateDir, { recursive: true });
    this.loadFromDisk();
  }

  private writeAtomicJsonFile(targetPath: string, tmpPrefix: string, data: unknown): void {
    const payload = JSON.stringify(data);
    const tmpPath = path.join(
      this.stateDir,
      `.${tmpPrefix}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
    );

    try {
      const fd = fs.openSync(tmpPath, "w");
      try {
        fs.writeSync(fd, payload, null, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, targetPath);
      try {
        const dirFd = fs.openSync(this.stateDir, "r");
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      } catch {
        // Directory fsync is best-effort on filesystems/platforms that disallow it
      }
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }

  private validateOnDiskSchemaFile(): { needsWrite: boolean } {
    if (!fs.existsSync(this.schemaPath)) {
      return { needsWrite: true };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.schemaPath, "utf8")) as unknown;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Corrupted schema.json: ${msg}`);
    }
    if (
      !isPlainObject(parsed) ||
      typeof parsed.schemaVersion !== "number" ||
      !Number.isInteger(parsed.schemaVersion) ||
      parsed.schemaVersion < 1
    ) {
      throw new Error("Corrupted schema.json: schemaVersion must be a positive integer");
    }
    if (parsed.schemaVersion > CURRENT_SCHEMA_VERSION) {
      throw new SchemaVersionError(
        `SCHEMA_VERSION_UNSUPPORTED: state directory schemaVersion ${parsed.schemaVersion} exceeds supported version ${CURRENT_SCHEMA_VERSION}`,
      );
    }
    return { needsWrite: parsed.schemaVersion < CURRENT_SCHEMA_VERSION };
  }

  private persistSchemaVersion(): void {
    this.schemaVersion = CURRENT_SCHEMA_VERSION;
    this.writeAtomicJsonFile(this.schemaPath, "schema.json", {
      schemaVersion: CURRENT_SCHEMA_VERSION,
    } satisfies SchemaMetadata);
  }

  getSchemaVersion(): number {
    return this.schemaVersion;
  }

  private readLedgerForBoot(): LedgerBootRead {
    if (!fs.existsSync(this.ledgerPath)) {
      return { exists: false, rawComplete: "", truncateToBytes: null, truncatedTrailingBytes: 0 };
    }
    const buf = fs.readFileSync(this.ledgerPath);
    if (buf.length === 0) {
      return { exists: true, rawComplete: "", truncateToBytes: null, truncatedTrailingBytes: 0 };
    }

    // Every committed appendEventsSync write terminates with '\n' (0x0a).
    // Bytes after the last '\n' indicate a power-loss/crash-truncated partial trailing write.
    if (buf[buf.length - 1] !== 0x0a) {
      const lastNl = buf.lastIndexOf(0x0a);
      const validPrefixEnd = lastNl === -1 ? 0 : lastNl + 1;
      return {
        exists: true,
        rawComplete: buf.subarray(0, validPrefixEnd).toString("utf8"),
        truncateToBytes: validPrefixEnd,
        truncatedTrailingBytes: buf.length - validPrefixEnd,
      };
    }

    return {
      exists: true,
      rawComplete: buf.toString("utf8"),
      truncateToBytes: null,
      truncatedTrailingBytes: 0,
    };
  }

  private truncateLedgerSync(byteLength: number): void {
    const fd = fs.openSync(this.ledgerPath, "r+");
    try {
      fs.ftruncateSync(fd, byteLength);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  private replayFullLedger(fallbackReason?: string, preRead?: LedgerBootRead): void {
    this.state = createInitialStoreState();
    this.events = [];
    this.eventsHydratedFromStart = true;
    this.idempotencyIndex = new Set();
    this.lastSnapshotSeq = 0;
    this.eventsSinceSnapshot = 0;

    let replayed = 0;
    const ledger = preRead ?? this.readLedgerForBoot();
    if (ledger.rawComplete.length > 0) {
      const lines = ledger.rawComplete.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const trimmed = lines[idx].trim();
        if (!trimmed) continue;
        const event = parseLedgerEventLine(trimmed, idx + 1);
        this.events.push(event);
        if (event.idempotencyKey) {
          this.idempotencyIndex.add(event.idempotencyKey);
        }
        this.state = evolve(this.state, event);
        replayed += 1;
      }
    }

    if (ledger.truncateToBytes !== null) {
      this.truncateLedgerSync(ledger.truncateToBytes);
    }

    this.eventsSinceSnapshot = replayed;
    this.loadStats = {
      loadedFromSnapshot: false,
      snapshotSeq: 0,
      replayedLedgerEvents: replayed,
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(ledger.truncatedTrailingBytes > 0
        ? { truncatedTrailingBytes: ledger.truncatedTrailingBytes }
        : {}),
    };
  }

  private loadFromDisk(): void {
    const schemaCheck = this.validateOnDiskSchemaFile();
    const ledger = this.readLedgerForBoot();

    if (!fs.existsSync(this.snapshotPath)) {
      this.replayFullLedger(undefined, ledger);
      if (schemaCheck.needsWrite) {
        this.persistSchemaVersion();
      }
      return;
    }

    let snapshot: StoreSnapshot;
    try {
      const rawSnap = fs.readFileSync(this.snapshotPath, "utf8");
      const parsed = JSON.parse(rawSnap) as unknown;
      const validated = validateSnapshot(parsed);
      if (!validated.ok) {
        if (validated.unsupportedFutureVersion !== undefined) {
          throw new SchemaVersionError(validated.reason);
        }
        this.replayFullLedger(`invalid snapshot.json: ${validated.reason}`, ledger);
        if (schemaCheck.needsWrite) {
          this.persistSchemaVersion();
        }
        return;
      }
      snapshot = validated.snapshot;
    } catch (err) {
      if (err instanceof SchemaVersionError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.replayFullLedger(`failed to read/parse snapshot.json: ${msg}`, ledger);
      if (schemaCheck.needsWrite) {
        this.persistSchemaVersion();
      }
      return;
    }

    // Boot from snapshot state and replay only tail ledger events with seq > snapshotSeq
    this.state = snapshot.state;
    this.events = [];
    this.eventsHydratedFromStart = snapshot.snapshotSeq === 0;
    this.idempotencyIndex = new Set(snapshot.idempotencyKeys);
    this.lastSnapshotSeq = snapshot.snapshotSeq;

    let tailReplayed = 0;
    let maxLedgerSeq = 0;

    if (ledger.rawComplete.length > 0) {
      const lines = ledger.rawComplete.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const trimmed = lines[idx].trim();
        if (!trimmed) continue;

        // Validate every complete ledger line (even pre-snapshot) so mid-file corruption
        // is never silently masked by snapshot.json or mutated before throwing.
        const event = parseLedgerEventLine(trimmed, idx + 1);
        if (event.seq > maxLedgerSeq) {
          maxLedgerSeq = event.seq;
        }
        if (event.seq <= snapshot.snapshotSeq) {
          continue;
        }
        if (event.seq !== this.state.lastSeq + 1) {
          this.replayFullLedger(
            `snapshotSeq ${snapshot.snapshotSeq} inconsistent with tail event seq ${event.seq} (expected ${this.state.lastSeq + 1})`,
            ledger,
          );
          if (schemaCheck.needsWrite) {
            this.persistSchemaVersion();
          }
          return;
        }
        this.events.push(event);
        if (event.idempotencyKey) {
          this.idempotencyIndex.add(event.idempotencyKey);
        }
        try {
          this.state = evolve(this.state, event);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.replayFullLedger(`tail evolve failed on seq ${event.seq} from snapshot: ${msg}`, ledger);
          if (schemaCheck.needsWrite) {
            this.persistSchemaVersion();
          }
          return;
        }
        tailReplayed += 1;
      }
    }

    if (ledger.exists && maxLedgerSeq < snapshot.snapshotSeq) {
      this.replayFullLedger(
        `snapshotSeq ${snapshot.snapshotSeq} exceeds ledger max seq ${maxLedgerSeq}`,
        ledger,
      );
      if (schemaCheck.needsWrite) {
        this.persistSchemaVersion();
      }
      return;
    }

    if (ledger.truncateToBytes !== null) {
      this.truncateLedgerSync(ledger.truncateToBytes);
    }

    if (schemaCheck.needsWrite) {
      this.persistSchemaVersion();
    }

    this.eventsSinceSnapshot = tailReplayed;
    this.loadStats = {
      loadedFromSnapshot: true,
      snapshotSeq: snapshot.snapshotSeq,
      replayedLedgerEvents: tailReplayed,
      ...(ledger.truncatedTrailingBytes > 0
        ? { truncatedTrailingBytes: ledger.truncatedTrailingBytes }
        : {}),
    };
  }

  getLoadStats(): StoreLoadStats {
    return { ...this.loadStats };
  }

  getState(): StoreState {
    return this.state;
  }

  getEvents(): readonly LedgerEvent[] {
    if (!this.eventsHydratedFromStart && fs.existsSync(this.ledgerPath)) {
      const fullEvents: LedgerEvent[] = [];
      const raw = fs.readFileSync(this.ledgerPath, "utf8");
      const lines = raw.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const trimmed = lines[idx].trim();
        if (!trimmed) continue;
        fullEvents.push(parseLedgerEventLine(trimmed, idx + 1));
      }
      this.events = fullEvents;
      this.eventsHydratedFromStart = true;
    }
    return this.events;
  }

  writeSnapshot(): StoreSnapshot {
    const snapshot: StoreSnapshot = {
      version: SNAPSHOT_VERSION,
      snapshotSeq: this.state.lastSeq,
      state: this.state,
      idempotencyKeys: Array.from(this.idempotencyIndex),
    };
    this.writeAtomicJsonFile(this.snapshotPath, "snapshot.json", snapshot);
    this.lastSnapshotSeq = snapshot.snapshotSeq;
    this.eventsSinceSnapshot = 0;
    return snapshot;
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

    this.eventsSinceSnapshot += produced.length;
    if (
      this.snapshotIntervalEvents > 0 &&
      this.eventsSinceSnapshot >= this.snapshotIntervalEvents &&
      this.state.lastSeq > this.lastSnapshotSeq
    ) {
      try {
        this.writeSnapshot();
      } catch {
        // Auto-snapshot compaction is best-effort; ledger.jsonl is already durably committed
      }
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
