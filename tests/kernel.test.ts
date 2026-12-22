import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { executeSwarmToolCall, MCP_TOOLS } from "../cli/mcp.ts";
import { decide } from "../kernel/decide.ts";
import { replayLedger } from "../kernel/evolve.ts";
import { startKernelHttpServer } from "../kernel/http.ts";
import { extractRawMentions, isValidMemberName, resolveMentions } from "../kernel/mentions.ts";
import { explainWhy, getMemberUnreadPosts, listReadyMembers } from "../kernel/query.ts";
import { EventSourcedStore, hashTurnToken } from "../kernel/store.ts";
import {
  createInitialStoreState,
  KernelDecisionError,
  type KernelCommand,
  type LedgerEvent,
  type StoreState,
} from "../kernel/types.ts";
import { SwarmHttpClient } from "../protocol/client.ts";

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

    // Add an unrelated worker whose name shares the "w-" prefix but is not part of numeric group "w"
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s2",
        actor: "coordinator",
        baseName: "w-extra",
        profile: "prof-b",
        brief: "Unrelated worker",
        workspaceMode: "inherit",
      },
      1004.5,
      "a3",
    ));

    // Coordinator CAN switch group "w" (w-1, w-2) to another profile without affecting w-extra
    ({ state: st } = runPure(
      st,
      { type: "SwitchModel", swarmId: "s2", actor: "coordinator", targetName: "w", profile: "prof-c" },
      1005,
      "m1",
    ));
    assert.equal(st.swarms.s2.members["w-1"].profile, "prof-c");
    assert.equal(st.swarms.s2.members["w-2"].profile, "prof-c");
    assert.equal(st.swarms.s2.members["w-1"].previousProfile, "prof-b");
    assert.equal(st.swarms.s2.members["w-extra"].profile, "prof-b");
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

  it("supports group prefix @<base> addressing, group kill, and killed-name non-reuse tombstone", () => {
    let st = createInitialStoreState();
    ({ state: st } = runPure(
      st,
      {
        type: "CreateSwarm",
        swarmId: "s-grp",
        title: "Group Parity",
        goal: "Test group addressing and kill",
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
        swarmId: "s-grp",
        actor: "coordinator",
        baseName: "coder",
        profile: "prof-b",
        brief: "Implement shards",
        workspaceMode: "inherit",
        n: 3,
      },
      1001,
      "a1",
    ));
    // Add a non-numeric suffix member to ensure ^coder-\d+$ does NOT match coder-extra
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s-grp",
        actor: "coordinator",
        baseName: "coder-extra",
        profile: "prof-b",
        brief: "Extra non-sharded worker",
        workspaceMode: "inherit",
      },
      1002,
      "a2",
    ));

    // Kill coder-2 so group @coder excludes killed members
    ({ state: st } = runPure(
      st,
      { type: "KillMember", swarmId: "s-grp", actor: "coordinator", targetName: "coder-2" },
      1003,
      "k1",
    ));
    assert.equal(st.swarms["s-grp"].members["coder-2"].state, "killed");

    // Tombstone check: cannot reuse killed member name coder-2
    assert.throws(
      () =>
        decide(
          st,
          {
            type: "AddMembers",
            swarmId: "s-grp",
            actor: "coordinator",
            baseName: "coder-2",
            profile: "prof-b",
            brief: "Resurrect",
            workspaceMode: "inherit",
          },
          { nowMs: 1004, idSeed: "tomb" },
        ),
      (err: unknown) => err instanceof KernelDecisionError && err.code === "MEMBER_ALREADY_EXISTS",
    );

    // @coder from coder-1 wakes coder-3 only (excludes author coder-1, killed coder-2, non-numeric coder-extra)
    const mentionsFromWorker = resolveMentions({
      body: "Hey @coder sync up",
      author: "coder-1",
      members: st.swarms["s-grp"].members,
      channels: st.swarms["s-grp"].channels,
    });
    assert.deepEqual(mentionsFromWorker, ["coder-3"]);

    // @coder from coordinator wakes coder-1 and coder-3
    const postRes = runPure(
      st,
      { type: "PostMessage", swarmId: "s-grp", actor: "coordinator", body: "@coder report status" },
      1005,
      "p1",
    );
    st = postRes.state;
    const postEv = postRes.events.find((e) => e.type === "BoardPosted");
    assert.ok(postEv && postEv.type === "BoardPosted");
    assert.deepEqual(postEv.payload.post.mentions, ["coder-1", "coder-3"]);

    // Worker coder-1 cannot group-kill coordinator-owned group 'coder'
    assert.throws(
      () =>
        decide(
          st,
          { type: "KillMember", swarmId: "s-grp", actor: "coder-1", targetName: "coder" },
          { nowMs: 1006, idSeed: "kf" },
        ),
      (err: unknown) => err instanceof KernelDecisionError && err.code === "FORBIDDEN_OWNERSHIP",
    );

    // Coordinator group-kills 'coder' -> kills coder-1 and coder-3 (leaves coder-extra alive)
    const grpKill = runPure(
      st,
      { type: "KillMember", swarmId: "s-grp", actor: "coordinator", targetName: "coder", reason: "done" },
      1007,
      "kg",
    );
    st = grpKill.state;
    const killedNames = grpKill.events
      .filter((e) => e.type === "MemberKilled")
      .map((e) => e.payload.memberName);
    assert.deepEqual(killedNames, ["coder-1", "coder-3"]);
    assert.equal(st.swarms["s-grp"].members["coder-1"].state, "killed");
    assert.equal(st.swarms["s-grp"].members["coder-3"].state, "killed");
    assert.equal(st.swarms["s-grp"].members["coder-extra"].state, "waiting");
  });

  it("enforces scoped #channels isolation, helper inheritance, @#channel wakeups, and archive guard", () => {
    let st = createInitialStoreState();
    ({ state: st } = runPure(
      st,
      {
        type: "CreateSwarm",
        swarmId: "s-ch",
        title: "Channels",
        goal: "Scoped channel routing",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
      },
      1000,
      "c1",
    ));
    assert.ok(st.swarms["s-ch"].channels.main);
    assert.deepEqual(st.swarms["s-ch"].members.coordinator.channels, ["main"]);

    // Create #backend and #frontend channels
    ({ state: st } = runPure(
      st,
      {
        type: "ManageChannel",
        swarmId: "s-ch",
        actor: "coordinator",
        op: "create",
        channel: "backend",
        topic: "API & DB",
      },
      1001,
      "ch1",
    ));
    ({ state: st } = runPure(
      st,
      {
        type: "ManageChannel",
        swarmId: "s-ch",
        actor: "coordinator",
        op: "create",
        channel: "frontend",
        topic: "UI",
      },
      1002,
      "ch2",
    ));

    // Add be-1 subscribed to #backend, and fe-1 subscribed to #frontend
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s-ch",
        actor: "coordinator",
        baseName: "be-1",
        profile: "prof-b",
        brief: "Backend lead",
        workspaceMode: "inherit",
        channels: ["backend"],
      },
      1003,
      "a1",
    ));
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s-ch",
        actor: "coordinator",
        baseName: "fe-1",
        profile: "prof-b",
        brief: "Frontend lead",
        workspaceMode: "inherit",
        channels: ["frontend"],
      },
      1004,
      "a2",
    ));
    assert.deepEqual(st.swarms["s-ch"].members["be-1"].channels, ["main", "backend"]);
    assert.deepEqual(st.swarms["s-ch"].members["fe-1"].channels, ["main", "frontend"]);

    // Helper added by be-1 inherits #backend unless overridden
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s-ch",
        actor: "be-1",
        baseName: "be-helper",
        profile: "prof-b",
        brief: "DB migration helper",
        workspaceMode: "inherit",
      },
      1005,
      "a3",
    ));
    assert.deepEqual(st.swarms["s-ch"].members["be-helper"].channels, ["main", "backend"]);

    // Helper with explicit channels: [] overrides inheritance to main-only
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s-ch",
        actor: "be-1",
        baseName: "be-main-only",
        profile: "prof-b",
        brief: "Main only helper",
        workspaceMode: "inherit",
        channels: [],
      },
      1006,
      "a4",
    ));
    assert.deepEqual(st.swarms["s-ch"].members["be-main-only"].channels, ["main"]);

    // Posting to #backend with @#backend wakes coordinator + be-helper (excludes author be-1 and unsubscribed fe-1)
    const chPost = runPure(
      st,
      {
        type: "PostMessage",
        swarmId: "s-ch",
        actor: "be-1",
        channel: "backend",
        body: "@#backend schema ready; also ignore @#main and @#unknown",
      },
      1007,
      "p1",
    );
    st = chPost.state;
    const chPostEv = chPost.events.find((e) => e.type === "BoardPosted");
    assert.ok(chPostEv && chPostEv.type === "BoardPosted");
    assert.equal(chPostEv.payload.post.channel, "backend");
    assert.deepEqual(chPostEv.payload.post.mentions, ["coordinator", "be-helper"]);

    // Visibility isolation: be-helper and coordinator see #backend post; fe-1 does NOT!
    const beUnread = getMemberUnreadPosts(st.swarms["s-ch"], "be-helper");
    const feUnread = getMemberUnreadPosts(st.swarms["s-ch"], "fe-1");
    const coordUnread = getMemberUnreadPosts(st.swarms["s-ch"], "coordinator");
    assert.ok(beUnread.some((p) => p.seq === chPostEv.payload.post.seq));
    assert.ok(coordUnread.some((p) => p.seq === chPostEv.payload.post.seq));
    assert.ok(!feUnread.some((p) => p.seq === chPostEv.payload.post.seq));

    // Direct @fe-1 mention inside #backend DOES become visible to fe-1
    const crossPost = runPure(
      st,
      {
        type: "PostMessage",
        swarmId: "s-ch",
        actor: "be-1",
        channel: "backend",
        body: "API contract updated @fe-1",
      },
      1008,
      "p2",
    );
    st = crossPost.state;
    const crossSeq = crossPost.events.find((e) => e.type === "BoardPosted")!.payload.post.seq;
    assert.ok(getMemberUnreadPosts(st.swarms["s-ch"], "fe-1").some((p) => p.seq === crossSeq));

    // Unsubscribe be-helper from #backend
    ({ state: st } = runPure(
      st,
      {
        type: "ManageChannel",
        swarmId: "s-ch",
        actor: "be-1",
        op: "unsubscribe",
        channel: "backend",
        memberName: "be-helper",
      },
      1009,
      "u1",
    ));
    assert.deepEqual(st.swarms["s-ch"].members["be-helper"].channels, ["main"]);

    // Archive #backend -> posting to #backend throws CHANNEL_UNAVAILABLE, and @#backend is ignored
    ({ state: st } = runPure(
      st,
      { type: "ManageChannel", swarmId: "s-ch", actor: "coordinator", op: "archive", channel: "backend" },
      1010,
      "ar1",
    ));
    assert.equal(st.swarms["s-ch"].channels.backend.archived, true);

    assert.throws(
      () =>
        decide(
          st,
          { type: "PostMessage", swarmId: "s-ch", actor: "be-1", channel: "backend", body: "Late post" },
          { nowMs: 1011, idSeed: "p-arch" },
        ),
      (err: unknown) => err instanceof KernelDecisionError && err.code === "CHANNEL_UNAVAILABLE",
    );
    assert.throws(
      () =>
        decide(
          st,
          { type: "PostMessage", swarmId: "s-ch", actor: "be-1", channel: "does-not-exist", body: "Missing" },
          { nowMs: 1012, idSeed: "p-miss" },
        ),
      (err: unknown) => err instanceof KernelDecisionError && err.code === "CHANNEL_UNAVAILABLE",
    );
    const archivedMention = resolveMentions({
      body: "Ping @#backend",
      author: "human",
      members: st.swarms["s-ch"].members,
      channels: st.swarms["s-ch"].channels,
    });
    assert.deepEqual(archivedMention, []);
  });

  it("treats coordinator [done] post as dormant and diagnoses unaddressed worker posts and failed turns", () => {
    // 1) [done] dormancy
    let st = createInitialStoreState();
    ({ state: st } = runPure(
      st,
      {
        type: "CreateSwarm",
        swarmId: "s-done",
        title: "Dormancy",
        goal: "Test [done] dormancy",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
        limits: { stallGraceMs: 500 },
      },
      1000,
      "c1",
    ));
    const claim1 = runPure(
      st,
      { type: "ClaimNextTurn", swarmId: "s-done", memberName: "coordinator", turnTokenHash: "h1" },
      1010,
      "t1",
    );
    st = claim1.state;
    const t1 = claim1.events.find((e) => e.type === "TurnClaimed")!;
    assert.equal(t1.type, "TurnClaimed");
    ({ state: st } = runPure(
      st,
      {
        type: "PostMessage",
        swarmId: "s-done",
        actor: "coordinator",
        actorTurnId: t1.payload.turn.turnId,
        body: "[done] Delivered summary to user; standing by.",
      },
      1020,
      "p1",
    ));
    ({ state: st } = runPure(
      st,
      { type: "CompleteTurn", swarmId: "s-done", turnId: t1.payload.turn.turnId, memberName: "coordinator" },
      1030,
      "d1",
    ));

    // Even far past stallGraceMs, [done] keeps swarm dormant with zero false stall!
    const dormantCheck = runPure(st, { type: "CheckQuiescenceStall", swarmId: "s-done" }, 9000, "st-dorm");
    assert.equal(dormantCheck.events.length, 0);

    // 2) Unaddressed worker post + failed latest turn diagnosis citing #seq
    let st2 = createInitialStoreState();
    ({ state: st2 } = runPure(
      st2,
      {
        type: "CreateSwarm",
        swarmId: "s-diag",
        title: "Stall Diagnosis",
        goal: "Diagnose stalls",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
        limits: { stallGraceMs: 500 },
      },
      1000,
      "c2",
    ));
    const cClaim = runPure(
      st2,
      { type: "ClaimNextTurn", swarmId: "s-diag", memberName: "coordinator", turnTokenHash: "hc1" },
      1010,
      "tc1",
    );
    st2 = cClaim.state;
    const tc1 = cClaim.events.find((e) => e.type === "TurnClaimed")!;
    assert.equal(tc1.type, "TurnClaimed");
    ({ state: st2 } = runPure(
      st2,
      {
        type: "AddMembers",
        swarmId: "s-diag",
        actor: "coordinator",
        actorTurnId: tc1.payload.turn.turnId,
        baseName: "w",
        profile: "prof-b",
        brief: "Do work",
        workspaceMode: "inherit",
        n: 2,
      },
      1020,
      "aw",
    ));
    ({ state: st2 } = runPure(
      st2,
      { type: "CompleteTurn", swarmId: "s-diag", turnId: tc1.payload.turn.turnId, memberName: "coordinator" },
      1030,
      "dc1",
    ));

    // w-1 claims, posts an UNADDRESSED update (forgot @coordinator), and completes
    const w1Claim = runPure(
      st2,
      { type: "ClaimNextTurn", swarmId: "s-diag", memberName: "w-1", turnTokenHash: "hw1" },
      1040,
      "tw1",
    );
    st2 = w1Claim.state;
    const tw1 = w1Claim.events.find((e) => e.type === "TurnClaimed")!;
    assert.equal(tw1.type, "TurnClaimed");
    const unaddressedRes = runPure(
      st2,
      {
        type: "PostMessage",
        swarmId: "s-diag",
        actor: "w-1",
        actorTurnId: tw1.payload.turn.turnId,
        body: "Finished my part without tagging anyone",
      },
      1050,
      "pw1",
    );
    st2 = unaddressedRes.state;
    const unaddressedSeq = unaddressedRes.events.find((e) => e.type === "BoardPosted")!.payload.post.seq;
    ({ state: st2 } = runPure(
      st2,
      { type: "CompleteTurn", swarmId: "s-diag", turnId: tw1.payload.turn.turnId, memberName: "w-1" },
      1060,
      "dw1",
    ));

    // w-2 claims and FAILS its latest turn
    const w2Claim = runPure(
      st2,
      { type: "ClaimNextTurn", swarmId: "s-diag", memberName: "w-2", turnTokenHash: "hw2" },
      1070,
      "tw2",
    );
    st2 = w2Claim.state;
    const tw2 = w2Claim.events.find((e) => e.type === "TurnClaimed")!;
    assert.equal(tw2.type, "TurnClaimed");
    ({ state: st2 } = runPure(
      st2,
      {
        type: "FailTurn",
        swarmId: "s-diag",
        turnId: tw2.payload.turn.turnId,
        memberName: "w-2",
        error: "rate_limit_exceeded",
        resetState: "waiting",
      },
      1080,
      "fw2",
    ));

    const diagRes = runPure(st2, { type: "CheckQuiescenceStall", swarmId: "s-diag" }, 3000, "st-diag");
    const noticeEv = diagRes.events.find((e) => e.type === "BoardPosted");
    assert.ok(noticeEv && noticeEv.type === "BoardPosted");
    assert.match(noticeEv.payload.post.body, /@coordinator \[KERNEL STALL NOTICE\]/);
    assert.match(noticeEv.payload.post.body, new RegExp(`#${unaddressedSeq}`));
    assert.match(noticeEv.payload.post.body, /@w-1/);
    assert.match(noticeEv.payload.post.body, /@w-2/);
    assert.match(noticeEv.payload.post.body, /rate_limit_exceeded/);
  });

  it("provides zero-cost reactive waitForBoard long-poll, HTTP group kill & channels, and MCP swarm_wait", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-http-parity-"));
    const store = new EventSourcedStore(tmpDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });
    try {
      const client = new SwarmHttpClient({ apiUrl: server.url });
      const { swarmId } = await client.createSwarm({
        swarmId: "s-wait",
        title: "Reactive Wait",
        goal: "Verify HTTP & MCP parity",
        rootWorkspace: tmpDir,
        coordinatorProfile: "prof-a",
      });

      // Verify MCP_TOOLS includes swarm_wait as 3rd tool
      assert.equal(MCP_TOOLS.length, 3);
      assert.equal(MCP_TOOLS[2].name, "swarm_wait");

      // Create channel via HTTP action:"channel" and add sharded workers subscribed to it
      const chCreate = await client.action(swarmId, {
        action: "channel",
        actor: "coordinator",
        op: "create",
        channel: "ops",
        topic: "Ops work",
      });
      assert.equal(chCreate.ok, true);

      await client.action(swarmId, {
        action: "add",
        actor: "coordinator",
        name: "runner",
        brief: "Run ops",
        channels: ["ops"],
        n: 2,
      });

      // Immediate return when matching posts seq > 0 already exist
      const immediate = await client.waitForBoard(swarmId, {
        since: 0,
        member: "runner-1",
        mentionsOnly: true,
        timeoutMs: 2000,
      });
      assert.equal(immediate.ok, true);
      assert.equal(immediate.timedOut, false);
      assert.ok(immediate.posts.length >= 1);
      assert.ok(immediate.posts.every((p) => p.mentions.includes("runner-1")));

      const baselineSeq = immediate.latestSeq;

      // Reactive wakeup: start long-poll, post non-matching message first, then matching @#ops post
      const waitPromise = client.waitForBoard(swarmId, {
        since: baselineSeq,
        member: "runner-1",
        mentionsOnly: true,
        timeoutMs: 5000,
      });

      setTimeout(() => {
        void client
          .action(swarmId, {
            action: "post",
            actor: "coordinator",
            body: "Unrelated chatter without mention",
          })
          .then(() =>
            client.action(swarmId, {
              action: "post",
              actor: "coordinator",
              channel: "ops",
              body: "@#ops wake up now",
            }),
          );
      }, 40);

      const startedAt = Date.now();
      const woke = await waitPromise;
      const elapsedMs = Date.now() - startedAt;
      assert.equal(woke.ok, true);
      assert.equal(woke.timedOut, false);
      assert.equal(woke.posts.length, 1);
      assert.equal(woke.posts[0].channel, "ops");
      assert.match(woke.posts[0].body, /@#ops wake up now/);
      assert.ok(elapsedMs < 2500, `Expected reactive wakeup quickly, took ${elapsedMs}ms`);

      // Timeout returns timedOut: true with empty posts
      const timedOutRes = await client.waitForBoard(swarmId, {
        since: woke.latestSeq,
        member: "runner-1",
        mentionsOnly: true,
        timeoutMs: 60,
      });
      assert.equal(timedOutRes.ok, true);
      assert.equal(timedOutRes.timedOut, true);
      assert.deepEqual(timedOutRes.posts, []);
      assert.equal(timedOutRes.latestSeq, woke.latestSeq);

      // MCP swarm_wait tool call works end-to-end
      const mcpWait = await executeSwarmToolCall(
        { client, defaultSwarmId: swarmId },
        "swarm_wait",
        { since: baselineSeq, member: "runner-2", mentionsOnly: true, timeoutMs: 1000 },
      );
      assert.equal(mcpWait.isError ?? false, false);
      const parsedMcpWait = JSON.parse(mcpWait.text) as { timedOut: boolean; posts: Array<{ channel: string }> };
      assert.equal(parsedMcpWait.timedOut, false);
      assert.equal(parsedMcpWait.posts[0].channel, "ops");

      // HTTP group kill terminates both runner-1 and runner-2
      const killRes = await client.action(swarmId, {
        action: "kill",
        actor: "coordinator",
        name: "runner",
      });
      assert.equal(killRes.ok, true);
      assert.deepEqual(killRes.result?.killed, ["runner-1", "runner-2"]);
      const afterSwarm = await client.getSwarm(swarmId);
      assert.equal(afterSwarm.members["runner-1"].state, "killed");
      assert.equal(afterSwarm.members["runner-2"].state, "killed");
    } finally {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rotates bloated member sessions deterministically via MemberSessionRotated and switches next turn to checkpoint_handoff", () => {
    let st = createInitialStoreState();
    const allEvents: LedgerEvent[] = [];
    const step = (cmd: KernelCommand, nowMs: number, seed: string) => {
      const res = runPure(st, cmd, nowMs, seed);
      st = res.state;
      allEvents.push(...res.events);
      return res.events;
    };

    step(
      {
        type: "CreateSwarm",
        swarmId: "s-rot",
        title: "Session Rotation",
        goal: "Test compaction rotation",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
        limits: { maxSessionInputTokens: 1_000 },
      },
      1_000,
      "c1",
    );
    assert.equal(st.swarms["s-rot"].limits.maxSessionInputTokens, 1_000);
    assert.equal(st.swarms["s-rot"].members.coordinator.sessionInputTokens, 0);

    // Turn 1: 600 input tokens -> below threshold (no rotation)
    const c1 = step(
      { type: "ClaimNextTurn", swarmId: "s-rot", memberName: "coordinator", turnTokenHash: "h1" },
      1_010,
      "t1",
    );
    const t1 = c1.find((e) => e.type === "TurnClaimed")!;
    assert.equal(t1.type, "TurnClaimed");
    assert.equal(t1.payload.turn.handoffMode, "initial");

    const d1 = step(
      {
        type: "CompleteTurn",
        swarmId: "s-rot",
        turnId: t1.payload.turn.turnId,
        memberName: "coordinator",
        sessionRef: { profile: "prof-a", sessionId: "sess-1" },
        usage: { inputTokens: 600, outputTokens: 100 },
      },
      1_020,
      "d1",
    );
    assert.equal(d1.some((e) => e.type === "MemberSessionRotated"), false);
    assert.equal(st.swarms["s-rot"].members.coordinator.sessionInputTokens, 600);
    assert.equal(st.swarms["s-rot"].members.coordinator.usage.inputTokens, 600);
    assert.equal(st.swarms["s-rot"].members.coordinator.sessionRef?.sessionId, "sess-1");

    // Turn 2: resumes natively, adds 500 input tokens -> crosses 1_000 -> rotates!
    step(
      { type: "PostMessage", swarmId: "s-rot", actor: "human", body: "@coordinator continue step 2" },
      1_030,
      "p2",
    );
    const c2 = step(
      { type: "ClaimNextTurn", swarmId: "s-rot", memberName: "coordinator", turnTokenHash: "h2" },
      1_040,
      "t2",
    );
    const t2 = c2.find((e) => e.type === "TurnClaimed")!;
    assert.equal(t2.type, "TurnClaimed");
    assert.equal(t2.payload.turn.handoffMode, "native_resume");

    const d2 = step(
      {
        type: "CompleteTurn",
        swarmId: "s-rot",
        turnId: t2.payload.turn.turnId,
        memberName: "coordinator",
        sessionRef: { profile: "prof-a", sessionId: "sess-1" },
        usage: { inputTokens: 500, outputTokens: 80 },
      },
      1_050,
      "d2",
    );
    const rotEv = d2.find((e) => e.type === "MemberSessionRotated");
    assert.ok(rotEv && rotEv.type === "MemberSessionRotated");
    assert.equal(rotEv.payload.sessionInputTokens, 1_100);
    assert.equal(rotEv.payload.maxSessionInputTokens, 1_000);
    assert.equal(rotEv.payload.previousSessionRef?.sessionId, "sess-1");

    const coordAfterRot = st.swarms["s-rot"].members.coordinator;
    assert.equal(coordAfterRot.sessionRef, null);
    assert.equal(coordAfterRot.sessionInputTokens, 0);
    assert.equal(coordAfterRot.sessionRotationCount, 1);
    assert.equal(coordAfterRot.pendingCheckpointHandoff, true);
    assert.equal(coordAfterRot.usage.inputTokens, 1_100);

    // Turn 3: claims with checkpoint_handoff, then FAILS transiently -> retry Turn 4 MUST preserve checkpoint_handoff!
    step(
      { type: "PostMessage", swarmId: "s-rot", actor: "human", body: "@coordinator step 3 after rotation" },
      1_060,
      "p3",
    );
    const c3 = step(
      { type: "ClaimNextTurn", swarmId: "s-rot", memberName: "coordinator", turnTokenHash: "h3" },
      1_070,
      "t3",
    );
    const t3 = c3.find((e) => e.type === "TurnClaimed")!;
    assert.equal(t3.type, "TurnClaimed");
    assert.equal(t3.payload.turn.handoffMode, "checkpoint_handoff");

    step(
      {
        type: "FailTurn",
        swarmId: "s-rot",
        turnId: t3.payload.turn.turnId,
        memberName: "coordinator",
        error: "transient_timeout",
        errorKind: "timeout",
        resetState: "waiting",
        rewindCursor: true,
      },
      1_080,
      "f3",
    );

    const c4 = step(
      { type: "ClaimNextTurn", swarmId: "s-rot", memberName: "coordinator", turnTokenHash: "h4" },
      1_090,
      "t4",
    );
    const t4 = c4.find((e) => e.type === "TurnClaimed")!;
    assert.equal(t4.type, "TurnClaimed");
    assert.equal(t4.payload.turn.handoffMode, "checkpoint_handoff");

    step(
      {
        type: "CompleteTurn",
        swarmId: "s-rot",
        turnId: t4.payload.turn.turnId,
        memberName: "coordinator",
        sessionRef: { profile: "prof-a", sessionId: "sess-2" },
        usage: { inputTokens: 250, outputTokens: 50 },
      },
      1_100,
      "d4",
    );
    assert.equal(st.swarms["s-rot"].members.coordinator.sessionRef?.sessionId, "sess-2");
    assert.equal(st.swarms["s-rot"].members.coordinator.sessionInputTokens, 250);
    assert.equal(st.swarms["s-rot"].members.coordinator.pendingCheckpointHandoff, undefined);
    assert.equal(st.swarms["s-rot"].members.coordinator.usage.inputTokens, 1_350);

    // Cross-profile switch resets sessionInputTokens to 0
    step(
      {
        type: "SwitchModel",
        swarmId: "s-rot",
        actor: "human",
        targetName: "coordinator",
        profile: "prof-b",
        reason: "switch after fresh session",
      },
      1_110,
      "sw1",
    );
    assert.equal(st.swarms["s-rot"].members.coordinator.sessionInputTokens, 0);
    assert.equal(st.swarms["s-rot"].members.coordinator.sessionRef, null);

    // explainWhy includes [ROTATE] and full event replay matches live state
    const whyText = explainWhy(st.swarms["s-rot"], allEvents);
    assert.match(whyText, /\[ROTATE\] @coordinator session rotated \(1100\/1000 input tokens/);
    const replayed = replayLedger(createInitialStoreState(), allEvents);
    assert.deepEqual(replayed, st);
  });

  it("assigns and infers member archetypes across kernel, HTTP, and MCP", async () => {
    let st = createInitialStoreState();
    ({ state: st } = runPure(
      st,
      {
        type: "CreateSwarm",
        swarmId: "s-arch",
        title: "Archetypes",
        goal: "Verify archetype inference and propagation",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
      },
      1000,
      "c1",
    ));
    assert.equal(st.swarms["s-arch"].members.coordinator.archetype, "coordinator");

    // Share/branch workspaces infer "author" even if named like a reviewer
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s-arch",
        actor: "coordinator",
        baseName: "reviewer-share",
        profile: "prof-b",
        brief: "Edit branch",
        workspaceMode: "share",
      },
      1001,
      "a1",
    ));
    assert.equal(st.swarms["s-arch"].members["reviewer-share"].archetype, "author");

    // Inherit workspace infers "verifier" for /^(?:verif|review|audit)/i names, else "author"
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s-arch",
        actor: "coordinator",
        baseName: "verifier",
        profile: "prof-b",
        brief: "Audit",
        workspaceMode: "inherit",
      },
      1002,
      "a2",
    ));
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s-arch",
        actor: "coordinator",
        baseName: "audit-sec",
        profile: "prof-b",
        brief: "Security audit",
        workspaceMode: "inherit",
      },
      1003,
      "a3",
    ));
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s-arch",
        actor: "coordinator",
        baseName: "helper",
        profile: "prof-b",
        brief: "Research",
        workspaceMode: "inherit",
      },
      1004,
      "a4",
    ));
    // Explicit archetype overrides name inference
    ({ state: st } = runPure(
      st,
      {
        type: "AddMembers",
        swarmId: "s-arch",
        actor: "coordinator",
        baseName: "qa-1",
        archetype: "verifier",
        profile: "prof-b",
        brief: "Explicit verifier",
        workspaceMode: "inherit",
      },
      1005,
      "a5",
    ));
    assert.equal(st.swarms["s-arch"].members.verifier.archetype, "verifier");
    assert.equal(st.swarms["s-arch"].members["audit-sec"].archetype, "verifier");
    assert.equal(st.swarms["s-arch"].members.helper.archetype, "author");
    assert.equal(st.swarms["s-arch"].members["qa-1"].archetype, "verifier");

    // HTTP + MCP propagation + validation
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-arch-http-"));
    const store = new EventSourcedStore(tmpDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });
    try {
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "s-http-arch",
        title: "HTTP Archetypes",
        goal: "Test MCP and HTTP add archetype",
        rootWorkspace: tmpDir,
        coordinatorProfile: "prof-a",
      });

      const addToolRes = await executeSwarmToolCall(
        { client, defaultSwarmId: "s-http-arch" },
        "swarm",
        {
          action: "add",
          name: "qa-mcp",
          archetype: "verifier",
          workspace: "inherit",
          brief: "Verify diffs",
        },
      );
      assert.equal(addToolRes.isError, undefined);

      const statusRes = await executeSwarmToolCall(
        { client, defaultSwarmId: "s-http-arch" },
        "swarm",
        { action: "status" },
      );
      const statusJson = JSON.parse(statusRes.text) as {
        roster: Array<{ name: string; archetype?: string }>;
      };
      assert.equal(statusJson.roster.find((m) => m.name === "coordinator")?.archetype, "coordinator");
      assert.equal(statusJson.roster.find((m) => m.name === "qa-mcp")?.archetype, "verifier");

      const claim = await client.claimJob({ swarmId: "s-http-arch", memberName: "qa-mcp" });
      assert.equal(claim.job?.archetype, "verifier");

      await assert.rejects(
        () =>
          client.action("s-http-arch", {
            action: "add",
            name: "bad-arch",
            archetype: "invalid" as unknown as "author",
            brief: "Nope",
          }),
        /Invalid member archetype/,
      );
    } finally {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("uses contextInputTokens occupancy instead of cumulative billed inputTokens for session rotation", () => {
    let st = createInitialStoreState();
    ({ state: st } = runPure(
      st,
      {
        type: "CreateSwarm",
        swarmId: "s-ctx-rot",
        title: "Context Token Occupancy",
        goal: "Avoid premature rotation on multi-step tool turns",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
        limits: { maxSessionInputTokens: 120_000 },
      },
      1000,
      "c1",
    ));
    const claim1 = runPure(
      st,
      {
        type: "ClaimNextTurn",
        swarmId: "s-ctx-rot",
        memberName: "coordinator",
        turnTokenHash: "h1",
      },
      1001,
      "t1",
    );
    st = claim1.state;
    const t1 = claim1.events.find((e) => e.type === "TurnClaimed");
    assert.ok(t1 && t1.type === "TurnClaimed");

    // 25-step turn: cumulative billed inputTokens=1.6M, actual final context occupancy=65k (< 120k) -> NO rotation
    const comp1 = runPure(
      st,
      {
        type: "CompleteTurn",
        swarmId: "s-ctx-rot",
        turnId: t1.payload.turn.turnId,
        memberName: "coordinator",
        sessionRef: { profile: "prof-a", sessionId: "sess-1" },
        summary: "Step 1 done",
        usage: { inputTokens: 1_634_454, outputTokens: 28_453, contextInputTokens: 65_000 },
      },
      1002,
      "d1",
    );
    st = comp1.state;
    assert.equal(comp1.events.some((e) => e.type === "MemberSessionRotated"), false);
    assert.equal(st.swarms["s-ctx-rot"].members.coordinator.sessionInputTokens, 65_000);
    assert.equal(st.swarms["s-ctx-rot"].members.coordinator.usage.inputTokens, 1_634_454);
    assert.equal(st.swarms["s-ctx-rot"].members.coordinator.sessionRef?.sessionId, "sess-1");

    // Next turn crosses context occupancy 125k >= 120k -> rotates cleanly
    ({ state: st } = runPure(
      st,
      { type: "PostMessage", swarmId: "s-ctx-rot", actor: "human", body: "@coordinator next step" },
      1003,
      "p2",
    ));
    const claim2 = runPure(
      st,
      {
        type: "ClaimNextTurn",
        swarmId: "s-ctx-rot",
        memberName: "coordinator",
        turnTokenHash: "h2",
      },
      1004,
      "t2",
    );
    st = claim2.state;
    const t2 = claim2.events.find((e) => e.type === "TurnClaimed");
    assert.ok(t2 && t2.type === "TurnClaimed");
    const comp2 = runPure(
      st,
      {
        type: "CompleteTurn",
        swarmId: "s-ctx-rot",
        turnId: t2.payload.turn.turnId,
        memberName: "coordinator",
        sessionRef: { profile: "prof-a", sessionId: "sess-1" },
        summary: "Step 2 done",
        usage: { inputTokens: 300_000, outputTokens: 5_000, contextInputTokens: 125_000 },
      },
      1005,
      "d2",
    );
    st = comp2.state;
    assert.equal(comp2.events.some((e) => e.type === "MemberSessionRotated"), true);
    assert.equal(st.swarms["s-ctx-rot"].members.coordinator.sessionRef, null);
    assert.equal(st.swarms["s-ctx-rot"].members.coordinator.sessionRotationCount, 1);
  });
});
