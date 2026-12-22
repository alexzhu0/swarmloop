#!/usr/bin/env node
import assert from "node:assert/strict";
import { runDeterministicSimulation, type SimulationStats } from "./simulator.ts";

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1] !== undefined) {
    return args[idx + 1];
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  if (prefixed) {
    return prefixed.slice(flag.length + 1);
  }
  return undefined;
}

function parseIntFlag(
  args: string[],
  flag: string,
  fallback: number,
  options?: { min?: number },
): number {
  const raw = getFlagValue(args, flag);
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new Error(`Invalid integer for ${flag}: '${raw}'`);
    }
    const val = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(val) || (options?.min !== undefined && val < options.min)) {
      throw new Error(
        `Invalid value for ${flag}: '${raw}'${options?.min !== undefined ? ` (expected >= ${options.min})` : ""}`,
      );
    }
    return val;
  }
  return fallback;
}

function parseSeedsFlag(args: string[]): number[] | null {
  const raw = getFlagValue(args, "--seeds");
  if (raw === undefined) return null;
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) {
    throw new Error(`Invalid --seeds list: '${raw}'`);
  }
  const seeds = parts.map((part) => {
    if (!/^-?\d+$/.test(part)) {
      throw new Error(`Invalid seed '${part}' in --seeds '${raw}'`);
    }
    const n = Number.parseInt(part, 10);
    if (!Number.isSafeInteger(n)) {
      throw new Error(`Out-of-range seed '${part}' in --seeds '${raw}'`);
    }
    return n;
  });
  return seeds;
}

const argv = process.argv.slice(2);
const multiSeeds = parseSeedsFlag(argv);
const steps = parseIntFlag(argv, "--steps", multiSeeds ? 10_000 : 25_000, { min: 1 });
const numSwarms = parseIntFlag(argv, "--swarms", 3, { min: 1 });
const epochSteps = parseIntFlag(argv, "--epoch-steps", 2_500, { min: 1 });
const checkDeterminism = argv.includes("--check-determinism");

const started = performance.now();

if (multiSeeds) {
  const runs: SimulationStats[] = [];
  for (const seed of multiSeeds) {
    runs.push(
      runDeterministicSimulation({
        seed,
        steps,
        numSwarms,
        epochSteps,
      }),
    );
  }

  let determinismVerified = false;
  if (checkDeterminism) {
    const first = runs[0];
    const replay = runDeterministicSimulation({
      seed: first.seed,
      steps,
      numSwarms,
      epochSteps,
    });
    assert.equal(
      replay.finalStateHash,
      first.finalStateHash,
      `Determinism check failed for seed ${first.seed}: state hash mismatch`,
    );
    assert.equal(
      replay.totalEvents,
      first.totalEvents,
      `Determinism check failed for seed ${first.seed}: event count mismatch`,
    );
    assert.deepEqual(
      replay.commandsExecuted,
      first.commandsExecuted,
      `Determinism check failed for seed ${first.seed}: command counts mismatch`,
    );
    determinismVerified = true;
  }

  const distinctHashes = new Set(runs.map((r) => r.finalStateHash));
  assert.equal(
    distinctHashes.size,
    new Set(multiSeeds).size,
    "Expected distinct seeds to produce distinct state hashes",
  );

  const sum = (pick: (r: SimulationStats) => number) =>
    runs.reduce((acc, r) => acc + pick(r), 0);

  const elapsedMs = Math.round(performance.now() - started);
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: "multi-seed-stress",
        seeds: multiSeeds,
        stepsPerSeed: steps,
        totalSteps: sum((r) => r.steps),
        totalEvents: sum((r) => r.totalEvents),
        elapsedMs,
        determinismVerified,
        totals: {
          illegalOwnershipRejected: sum((r) => r.illegalOwnershipRejected),
          circuitBreakerTrips: sum((r) => r.circuitBreakerTrips),
          stallNotices: sum((r) => r.stallNotices),
          leaseExpirations: sum((r) => r.leaseExpirations),
          rateLimitRewinds: sum((r) => r.rateLimitRewinds),
          failovers: sum((r) => r.failovers),
          sessionRotations: sum((r) => r.sessionRotations),
          crashRestarts: sum((r) => r.crashRestarts),
          replayChecks: sum((r) => r.replayChecks),
          groupMentions: sum((r) => r.groupMentions),
          groupKills: sum((r) => r.groupKills),
          channelScopedPosts: sum((r) => r.channelScopedPosts),
          channelWakeups: sum((r) => r.channelWakeups),
          archivedChannelRejected: sum((r) => r.archivedChannelRejected),
          tombstoneReuseRejected: sum((r) => r.tombstoneReuseRejected),
          diskSnapshotChecks: sum((r) => r.diskSnapshotChecks),
          corruptedSnapshotFallbacks: sum((r) => r.corruptedSnapshotFallbacks),
          midLeaseCrashRecoveries: sum((r) => r.midLeaseCrashRecoveries),
        },
        perSeed: runs.map((r) => ({
          seed: r.seed,
          steps: r.steps,
          totalEvents: r.totalEvents,
          finalStateHash: r.finalStateHash,
        })),
      },
      null,
      2,
    ),
  );
} else {
  const seed = parseIntFlag(argv, "--seed", 42);
  const stats = runDeterministicSimulation({ seed, steps, numSwarms, epochSteps });
  let determinismVerified = false;
  if (checkDeterminism) {
    const replay = runDeterministicSimulation({ seed, steps, numSwarms, epochSteps });
    assert.equal(replay.finalStateHash, stats.finalStateHash);
    assert.equal(replay.totalEvents, stats.totalEvents);
    assert.deepEqual(replay.commandsExecuted, stats.commandsExecuted);
    determinismVerified = true;
  }
  const elapsedMs = Math.round(performance.now() - started);

  console.log(
    JSON.stringify(
      {
        ok: true,
        elapsedMs,
        ...(checkDeterminism ? { determinismVerified } : {}),
        ...stats,
      },
      null,
      2,
    ),
  );
}
