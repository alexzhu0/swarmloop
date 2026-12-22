import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runDeterministicSimulation } from "../sim/simulator.ts";

describe("Deterministic Seeded Fault-Injection Simulator", () => {
  it("verifies core invariants across 25,000 randomized fault-injection steps", () => {
    const stats = runDeterministicSimulation({
      seed: 42,
      steps: 25_000,
      numSwarms: 3,
      epochSteps: 2_500,
      crashInterval: 600,
      replayCheckInterval: 1_250,
    });

    assert.equal(stats.steps, 25_000);
    assert.ok(stats.totalEvents >= 15_000, `expected >= 15,000 events, got ${stats.totalEvents}`);
    assert.ok(stats.illegalOwnershipRejected > 100, "expected ownership probes to be exercised");
    assert.ok(stats.leaseExpirations > 100, "expected lease expirations to be exercised");
    assert.ok(stats.rateLimitRewinds > 100, "expected rate-limit cursor rewinds to be exercised");
    assert.ok(stats.failovers > 50, "expected cross-profile failovers to be exercised");
    assert.ok(stats.sessionRotations > 20, "expected session compaction rotations to be exercised");
    assert.ok(stats.circuitBreakerTrips > 0, "expected circuit breakers to be exercised");
    assert.ok(stats.crashRestarts >= 20, "expected simulated crash restarts to be exercised");
    assert.ok(stats.replayChecks >= 40, "expected full JSONL crash-replay checks to be exercised");
  });

  it("is 100% deterministic for identical seeds and clean on alternate seeds", () => {
    const runA = runDeterministicSimulation({ seed: 1337, steps: 3_000, epochSteps: 1_500 });
    const runB = runDeterministicSimulation({ seed: 1337, steps: 3_000, epochSteps: 1_500 });
    assert.equal(runA.finalStateHash, runB.finalStateHash);
    assert.equal(runA.totalEvents, runB.totalEvents);
    assert.deepEqual(runA.commandsExecuted, runB.commandsExecuted);

    const alt = runDeterministicSimulation({ seed: 9001, steps: 5_000, epochSteps: 2_500 });
    assert.notEqual(alt.finalStateHash, runA.finalStateHash);
    assert.ok(alt.totalEvents > 2_000);
  });
});
