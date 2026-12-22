import type { AgentStreamChunk } from "../adapters/agents/types.ts";
import type { StreamChunkInput, SwarmHttpClient } from "../protocol/client.ts";

export interface TurnStreamPublisherOptions {
  client: SwarmHttpClient;
  jobId: string;
  workerId?: string;
  flushIntervalMs?: number;
  maxBatchSize?: number;
  maxChunkChars?: number;
  maxQueueSize?: number;
  onError?: (err: unknown) => void;
}

const COALESCEABLE_KINDS = new Set(["delta", "stdout", "stderr"]);

export class TurnStreamPublisher {
  private readonly client: SwarmHttpClient;
  private readonly jobId: string;
  private readonly workerId?: string;
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly maxChunkChars: number;
  private readonly maxQueueSize: number;
  private readonly onError?: (err: unknown) => void;

  private queue: StreamChunkInput[];
  private flushTimer?: ReturnType<typeof setTimeout>;
  private inFlight: Promise<void> | null;
  private stopped: boolean;

  constructor(options: TurnStreamPublisherOptions) {
    this.client = options.client;
    this.jobId = options.jobId;
    this.workerId = options.workerId;
    this.flushIntervalMs = Math.max(10, options.flushIntervalMs ?? 50);
    this.maxBatchSize = Math.min(50, Math.max(1, options.maxBatchSize ?? 8));
    this.maxChunkChars = Math.min(4000, Math.max(64, options.maxChunkChars ?? 2000));
    this.maxQueueSize = Math.max(this.maxBatchSize, options.maxQueueSize ?? 200);
    this.onError = options.onError;

    this.queue = [];
    this.inFlight = null;
    this.stopped = false;
  }

  push(chunk: AgentStreamChunk): void {
    if (this.stopped) return;
    if (!chunk.text) return;

    const text =
      chunk.text.length > this.maxChunkChars ? chunk.text.slice(0, this.maxChunkChars) : chunk.text;
    const timestampMs = Date.now();
    const last = this.queue[this.queue.length - 1];

    if (
      last &&
      COALESCEABLE_KINDS.has(chunk.kind) &&
      last.kind === chunk.kind &&
      last.phase === chunk.phase &&
      last.text.length + text.length <= this.maxChunkChars
    ) {
      last.text += text;
      last.timestampMs = timestampMs;
    } else {
      this.queue.push({
        kind: chunk.kind,
        ...(chunk.phase ? { phase: chunk.phase } : {}),
        text,
        timestampMs,
      });
      if (this.queue.length > this.maxQueueSize) {
        this.queue.splice(0, this.queue.length - this.maxQueueSize);
      }
    }

    if (this.queue.length >= this.maxBatchSize) {
      this.clearTimer();
      void this.drain();
      return;
    }

    if (this.flushTimer === undefined) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        void this.drain();
      }, this.flushIntervalMs);
      this.flushTimer.unref?.();
    }
  }

  private clearTimer(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  private drain(): Promise<void> {
    if (this.inFlight) {
      return this.inFlight;
    }
    if (this.queue.length === 0) {
      return Promise.resolve();
    }

    const run = async (): Promise<void> => {
      while (this.queue.length > 0 && !this.stopped) {
        const batch = this.queue.splice(0, this.maxBatchSize);
        if (batch.length === 0) break;
        try {
          await this.client.streamJob(this.jobId, {
            workerId: this.workerId,
            chunks: batch,
          });
        } catch (err) {
          this.onError?.(err);
          const status =
            err && typeof err === "object" && "statusCode" in err
              ? (err as { statusCode?: unknown }).statusCode
              : undefined;
          const code =
            err && typeof err === "object" && "code" in err
              ? (err as { code?: unknown }).code
              : undefined;
          // Stop permanently if the turn closed or auth was revoked
          if (
            this.stopped ||
            status === 404 ||
            status === 403 ||
            code === "TURN_NOT_FOUND" ||
            code === "INVALID_TURN_TOKEN" ||
            code === "FORBIDDEN_ACTION"
          ) {
            this.stop();
            break;
          }
        }
      }
    };

    this.inFlight = run().finally(() => {
      this.inFlight = null;
      if (this.queue.length > 0 && !this.stopped && this.flushTimer === undefined) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = undefined;
          void this.drain();
        }, this.flushIntervalMs);
        this.flushTimer.unref?.();
      }
    });

    return this.inFlight;
  }

  async flush(): Promise<void> {
    this.clearTimer();
    if (this.inFlight) {
      await this.inFlight;
    }
    if (this.queue.length > 0 && !this.stopped) {
      await this.drain();
    }
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.queue.length = 0;
  }
}
