import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { decide } from "../kernel/decide.ts";
import { evolve, replayLedger } from "../kernel/evolve.ts";
import { extractRawMentions, isValidMemberName } from "../kernel/mentions.ts";
import { explainWhy, listReadyMembers } from "../kernel/query.ts";
import { EventSourcedStore, hashTurnToken } from "../kernel/store.ts";
import {
  createInitialStoreState,
  KernelDecisionError,
  type KernelCommand,
  type LedgerEvent,
  type StoreState,
} from "../kernel/types.ts";

function runPure(
  state: StoreState,
  cmd: KernelCommand,
  nowMs: number,
  seed: string,
): { state: StoreState; events: LedgerEvent[] } {
  const events = decide(state, cmd, { nowMs, idSeed: seed });
  return { state: replayLedger(state, events), events };
}

describe("Pure Event-Sourced Swarm Kernel", () => {
  it("validates member names and extracts @mentions accurately", () => {
    assert.equal(isValidMemberName("coder-1"), true);
    assert.equal(isValidMemberName("api_worker"), true);
    assert.equal(isValidMemberName("coordinator"), false);
    assert.equal(isValidMemberName("coordinator-1"), false);
    assert.equal(isValidMemberName("all"), false);
    assert.equal(isValidMemberName("human"), false);
    assert.equal(isValidMemberName("BadUpper"), false);

    assert.deepEqual(
      extractRawMentions("Hi @coder-1 and @reviewer, check foo@bar.com and @coder-1 again!"),
      ["coder-1", "reviewer"],
    );
  });

  it("coalesces multiple concurrent @mentions into one turn and advances boardCursor", () => {
    let st = createInitialStoreState();
    ({ state: st } = runPure(
      st,
      {
        type: "CreateSwarm",
        swarmId: "s1",
        title: "Test",
        goal: "Ship feature",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
      },
      1000,
      "c1",
    ));

    // Claim initial coordinator turn
    let events: LedgerEvent[];
    ({ state: st, events } = runPure(
      st,
      { type: "ClaimNextTurn", swarmId: "s1", memberName: "coordinator", turnTokenHash: "h1" },
      1001,
      "t1",
    ));
    const coordTurn = events.find((e) => e.type === "TurnClaimed")!;
    assert.equal(coordTurn.type, "TurnClaimed");

    // Coordinator adds sharded workers coder-1 and coder-2
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s1",
        actor: "coordinator",
        actorTurnId: coordTurn.payload.turn.turnId,
        baseName: "coder",
        profile: "prof-b",
        brief: "Build slice",
        workspaceMode: "inherit",
        tasks: ["slice-a", "slice-b"],
      },
      1002,
      "a1",
    ));

    assert.deepEqual(listReadyMembers(st.swarms.s1), ["coder-1", "coder-2"]);

    // While coordinator is still working, both coders post @coordinator
    ({ state: st } = runPure(
      st,
      { type: "PostMessage", swarmId: "s1", actor: "coder-1", body: "Slice A done @coordinator" },
      1003,
      "p1",
    ));
    ({ state: st } = runPure(
      st,
      { type: "PostMessage", swarmId: "s1", actor: "coder-2", body: "Slice B done @coordinator" },
      1004,
      "p2",
    ));

    // Complete coordinator's first turn
    ({ state: st } = runPure(
      st,
      {
        type: "CompleteTurn",
        swarmId: "s1",
        turnId: coordTurn.payload.turn.turnId,
        memberName: "coordinator",
        sessionRef: { profile: "prof-a", sessionId: "sess-coord" },
      },
      1005,
      "d1",
    ));

    // Next claim for coordinator must coalesce BOTH posts into one turn with native_resume!
    ({ state: st, events } = runPure(
      st,
      { type: "ClaimNextTurn", swarmId: "s1", memberName: "coordinator", turnTokenHash: "h2" },
      1006,
      "t2",
    ));
    const nextClaim = events.find((e) => e.type === "TurnClaimed");
    assert.ok(nextClaim && nextClaim.type === "TurnClaimed");
    assert.equal(nextClaim.payload.turn.triggerPostSeqs.length, 2);
    assert.equal(nextClaim.payload.turn.handoffMode, "native_resume");
  });

  it("enforces scoped ownership: worker manages own helpers only, never siblings", () => {
    let st = createInitialStoreState();
    ({ state: st } = runPure(
      st,
      {
        type: "CreateSwarm",
        swarmId: "s2",
        title: "Ownership",
        goal: "Check governance",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
      },
      1000,
      "c1",
    ));
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s2",
        actor: "coordinator",
        baseName: "w",
        profile: "prof-b",
        brief: "Work",
        workspaceMode: "inherit",
        n: 2,
      },
      1001,
      "a1",
    ));
    // w-1 spawns its own helper
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s2",
        actor: "w-1",
        baseName: "helper",
        profile: "prof-b",
        brief: "Help w-1",
        workspaceMode: "inherit",
      },
      1002,
      "a2",
    ));

    // w-1 CANNOT kill sibling w-2
    assert.throws(
      () =>
        decide(
          st,
          { type: "KillMember", swarmId: "s2", actor: "w-1", targetName: "w-2" },
          { nowMs: 1003, idSeed: "k1" },
        ),
      (err: unknown) => err instanceof KernelDecisionError && err.code === "FORBIDDEN_OWNERSHIP",
    );

    // w-1 CAN kill its own helper
    ({ state: st } = runPure(
      st,
      { type: "KillMember", swarmId: "s2", actor: "w-1", targetName: "helper" },
      1004,
      "k2",
    ));
    assert.equal(st.swarms.s2.members.helper.state, "killed");

    // Coordinator CAN switch group "w" (w-1, w-2) to another profile
    ({ state: st } = runPure(
      st,
      { type: "SwitchModel", swarmId: "s2", actor: "coordinator", targetName: "w", profile: "prof-c" },
      1005,
      "m1",
    ));
    assert.equal(st.swarms.s2.members["w-1"].profile, "prof-c");
    assert.equal(st.swarms.s2.members["w-2"].profile, "prof-c");
    assert.equal(st.swarms.s2.members["w-1"].previousProfile, "prof-b");
  });

  it("trips causal hop TTL breaker (>maxCausalHops) and resumes on human card answer", () => {
    let st = createInitialStoreState();
    ({ state: st } = runPure(
      st,
      {
        type: "CreateSwarm",
        swarmId: "s3",
        title: "TTL",
        goal: "Test hop breaker",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
        limits: { maxCausalHops: 2, maxPairPingPong: 10 },
      },
      1000,
      "c1",
    ));
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s3",
        actor: "human",
        baseName: "a",
        profile: "prof-a",
        brief: "Agent A",
        workspaceMode: "inherit",
      },
      1001,
      "add-a",
    ));
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s3",
        actor: "human",
        baseName: "b",
        profile: "prof-a",
        brief: "Agent B",
        workspaceMode: "inherit",
      },
      1002,
      "add-b",
    ));

    // Hop 0 -> 1 -> 2 -> 3 (exceeds maxCausalHops=2)
    let cur = "a";
    let other = "b";
    for (let step = 0; step < 3; step++) {
      const claimed = runPure(
        st,
        { type: "ClaimNextTurn", swarmId: "s3", memberName: cur, turnTokenHash: `h${step}` },
        1010 + step * 3,
        `cl-${step}`,
      );
      st = claimed.state;
      const claimEv = claimed.events.find((e) => e.type === "TurnClaimed")!;
      assert.equal(claimEv.type, "TurnClaimed");
      ({ state: st } = runPure(
        st,
        {
          type: "PostMessage",
          swarmId: "s3",
          actor: cur,
          actorTurnId: claimEv.payload.turn.turnId,
          body: `step ${step} @${other}`,
        },
        1011 + step * 3,
        `pm-${step}`,
      ));
      ({ state: st } = runPure(
        st,
        {
          type: "CompleteTurn",
          swarmId: "s3",
          turnId: claimEv.payload.turn.turnId,
          memberName: cur,
        },
        1012 + step * 3,
        `ct-${step}`,
      ));
      [cur, other] = [other, cur];
    }

    // Next claim should trip max_causal_hops circuit breaker!
    const tripRes = runPure(
      st,
      { type: "ClaimNextTurn", swarmId: "s3", memberName: cur, turnTokenHash: "h-trip" },
      1050,
      "trip",
    );
    st = tripRes.state;
    const tripped = tripRes.events.find((e) => e.type === "CircuitBreakerTripped");
    assert.ok(tripped && tripped.type === "CircuitBreakerTripped");
    assert.equal(tripped.payload.reason, "max_causal_hops");
    assert.equal(st.swarms.s3.status, "paused_circuit_breaker");

    // Human answers card to resume
    const card = Object.values(st.swarms.s3.cards).find((c) => c.status === "open")!;
    ({ state: st } = runPure(
      st,
      {
        type: "AnswerHumanCard",
        swarmId: "s3",
        cardId: card.cardId,
        selectedOption: card.options[0],
        answeredBy: "human",
      },
      1060,
      "ans",
    ));
    assert.equal(st.swarms.s3.status, "active");
    assert.equal(st.swarms.s3.cards[card.cardId].status, "answered");
  });

  it("trips pairwise A<->B ping-pong breaker even under high hop limit", () => {
    let st = createInitialStoreState();
    ({ state: st } = runPure(
      st,
      {
        type: "CreateSwarm",
        swarmId: "s4",
        title: "PingPong",
        goal: "Catch A<->B nitpicking",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
        limits: { maxCausalHops: 20, maxPairPingPong: 2 },
      },
      1000,
      "c1",
    ));
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s4",
        actor: "human",
        baseName: "alpha",
        profile: "prof-a",
        brief: "Alpha",
        workspaceMode: "inherit",
      },
      1001,
      "aa",
    ));
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s4",
        actor: "human",
        baseName: "beta",
        profile: "prof-a",
        brief: "Beta",
        workspaceMode: "inherit",
      },
      1002,
      "ab",
    ));

    // maxPairPingPong=2 => 4 alternating hops allowed, 5th alternating hop triggers breaker!
    let cur = "alpha";
    let other = "beta";
    let trippedReason: string | null = null;
    for (let step = 0; step < 8; step++) {
      const claimed = runPure(
        st,
        { type: "ClaimNextTurn", swarmId: "s4", memberName: cur, turnTokenHash: `hp${step}` },
        2000 + step * 3,
        `pp-cl-${step}`,
      );
      st = claimed.state;
      const breaker = claimed.events.find((e) => e.type === "CircuitBreakerTripped");
      if (breaker && breaker.type === "CircuitBreakerTripped") {
        trippedReason = breaker.payload.reason;
        break;
      }
      const claimEv = claimed.events.find((e) => e.type === "TurnClaimed")!;
      assert.equal(claimEv.type, "TurnClaimed");
      ({ state: st } = runPure(
        st,
        {
          type: "PostMessage",
          swarmId: "s4",
          actor: cur,
          actorTurnId: claimEv.payload.turn.turnId,
          body: `nitpick #${step} @${other}`,
        },
        2001 + step * 3,
        `pp-pm-${step}`,
      ));
      ({ state: st } = runPure(
        st,
        {
          type: "CompleteTurn",
          swarmId: "s4",
          turnId: claimEv.payload.turn.turnId,
          memberName: cur,
        },
        2002 + step * 3,
        `pp-ct-${step}`,
      ));
      [cur, other] = [other, cur];
    }

    assert.equal(trippedReason, "pair_ping_pong");
    assert.equal(st.swarms.s4.status, "paused_circuit_breaker");
  });

  it("detects quiescence stall at 0 tokens, wakes coordinator once, then escalates to human", () => {
    let st = createInitialStoreState();
    ({ state: st } = runPure(
      st,
      {
        type: "CreateSwarm",
        swarmId: "s5",
        title: "Stall",
        goal: "Test stall",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
        limits: { stallGraceMs: 1000 },
      },
      1000,
      "c1",
    ));

    // Coordinator claims and finishes without mentioning anyone or completing
    const c1 = runPure(
      st,
      { type: "ClaimNextTurn", swarmId: "s5", memberName: "coordinator", turnTokenHash: "hs1" },
      1010,
      "st-1",
    );
    st = c1.state;
    const t1 = c1.events.find((e) => e.type === "TurnClaimed")!;
    assert.equal(t1.type, "TurnClaimed");
    ({ state: st } = runPure(
      st,
      { type: "CompleteTurn", swarmId: "s5", turnId: t1.payload.turn.turnId, memberName: "coordinator" },
      1020,
      "st-2",
    ));

    // Before grace window -> no-op
    const early = runPure(st, { type: "CheckQuiescenceStall", swarmId: "s5" }, 1500, "st-early");
    assert.equal(early.events.length, 0);

    // After grace window -> wakes @coordinator deterministically!
    const stall1 = runPure(st, { type: "CheckQuiescenceStall", swarmId: "s5" }, 2500, "st-fire1");
    st = stall1.state;
    assert.ok(stall1.events.some((e) => e.type === "StallNoticeInjected" && !e.payload.escalatedToHuman));
    assert.deepEqual(listReadyMembers(st.swarms.s5), ["coordinator"]);

    // Coordinator claims stall notice and still stalls again
    const c2 = runPure(
      st,
      { type: "ClaimNextTurn", swarmId: "s5", memberName: "coordinator", turnTokenHash: "hs2" },
      2600,
      "st-3",
    );
    st = c2.state;
    const t2 = c2.events.find((e) => e.type === "TurnClaimed")!;
    assert.equal(t2.type, "TurnClaimed");
    ({ state: st } = runPure(
      st,
      { type: "CompleteTurn", swarmId: "s5", turnId: t2.payload.turn.turnId, memberName: "coordinator" },
      2700,
      "st-4",
    ));

    // Second quiescence -> escalates to human card
    const stall2 = runPure(st, { type: "CheckQuiescenceStall", swarmId: "s5" }, 4000, "st-fire2");
    st = stall2.state;
    assert.ok(stall2.events.some((e) => e.type === "StallNoticeInjected" && e.payload.escalatedToHuman));
    assert.ok(Object.values(st.swarms.s5.cards).some((c) => c.kind === "stall_escalation" && c.status === "open"));
  });

  it("persists append-only JSONL ledger, deduplicates idempotency keys, recovers crashes, and prints why trace", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-store-"));
    try {
      const store1 = new EventSourcedStore(tmpDir);
      const ev1 = store1.dispatch(
        {
          type: "CreateSwarm",
          swarmId: "s-persist",
          title: "Crash Recovery",
          goal: "Survive restart",
          rootWorkspace: "/tmp/repo",
          coordinatorProfile: "prof-a",
        },
        { idempotencyKey: "create-s-persist", nowMs: 5000 },
      );
      assert.ok(ev1.length > 0);

      // Duplicate idempotencyKey must be a no-op
      const dup = store1.dispatch(
        {
          type: "CreateSwarm",
          swarmId: "s-persist",
          title: "Crash Recovery",
          goal: "Survive restart",
          rootWorkspace: "/tmp/repo",
          coordinatorProfile: "prof-a",
        },
        { idempotencyKey: "create-s-persist", nowMs: 5001 },
      );
      assert.equal(dup.length, 0);

      // Simulate in-flight turn when process crashes
      store1.dispatch(
        {
          type: "ClaimNextTurn",
          swarmId: "s-persist",
          memberName: "coordinator",
          turnTokenHash: hashTurnToken("tok-1"),
        },
        { nowMs: 5010 },
      );
      assert.equal(store1.getState().swarms["s-persist"].members.coordinator.state, "working");

      // Reopen store from disk (simulated restart) and recover orphaned turns
      const store2 = new EventSourcedStore(tmpDir);
      assert.equal(store2.getState().swarms["s-persist"].members.coordinator.state, "working");
      const recovered = store2.recoverOrphanedTurns(6000);
      assert.equal(recovered.length, 1);

      const memberAfter = store2.getState().swarms["s-persist"].members.coordinator;
      assert.equal(memberAfter.state, "stopped");
      assert.equal(memberAfter.boardCursor, 0); // rewound so unread @coordinator re-dispatches!
      assert.deepEqual(listReadyMembers(store2.getState().swarms["s-persist"]), ["coordinator"]);

      const whyText = explainWhy(store2.getState().swarms["s-persist"], store2.getEvents());
      assert.match(whyText, /Swarm s-persist/);
      assert.match(whyText, /daemon_restart_recovery/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
