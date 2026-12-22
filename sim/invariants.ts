import assert from "node:assert/strict";
import { decide } from "../kernel/decide.ts";
import { replayLedger } from "../kernel/evolve.ts";
import { getMemberUnreadPosts, listReadyMembers } from "../kernel/query.ts";
import {
  createInitialStoreState,
  type LedgerEvent,
  type StoreState,
  type SwarmState,
} from "../kernel/types.ts";

export interface ShadowModel {
  killedMembersBySwarm: Map<string, Set<string>>;
  parentByMemberKey: Map<string, string>;
}

export function createShadowModel(): ShadowModel {
  return {
    killedMembersBySwarm: new Map(),
    parentByMemberKey: new Map(),
  };
}

export function observeEventsForShadow(
  shadow: ShadowModel,
  events: readonly LedgerEvent[],
  stateBefore: StoreState,
): void {
  for (const ev of events) {
    if (ev.type === "MemberAdded") {
      shadow.parentByMemberKey.set(
        `${ev.swarmId}:${ev.payload.member.name}`,
        ev.payload.member.parentName,
      );
    } else if (ev.type === "MemberKilled") {
      const targetKey = `${ev.swarmId}:${ev.payload.memberName}`;
      const swarmBefore = stateBefore.swarms[ev.swarmId];
      const targetBefore = swarmBefore?.members[ev.payload.memberName];
      const parentName = targetBefore?.parentName ?? shadow.parentByMemberKey.get(targetKey);
      const actor = ev.payload.actor;

      // Ownership invariant: coordinator is never killed, and only human/coordinator/parent can kill
      assert.notEqual(
        ev.payload.memberName,
        "coordinator",
        `Ownership violation: coordinator was killed in swarm ${ev.swarmId}`,
      );
      assert.ok(
        actor === "human" || actor === "coordinator" || actor === parentName,
        `Ownership violation: actor '${actor}' killed '${ev.payload.memberName}' (parent='${String(parentName)}')`,
      );

      let set = shadow.killedMembersBySwarm.get(ev.swarmId);
      if (!set) {
        set = new Set();
        shadow.killedMembersBySwarm.set(ev.swarmId, set);
      }
      set.add(ev.payload.memberName);
    } else if (ev.type === "TurnClaimed") {
      const swarmBefore = stateBefore.swarms[ev.swarmId];
      const memberBefore = swarmBefore?.members[ev.payload.turn.memberName];
      if (
        memberBefore?.pendingCheckpointHandoff &&
        !(memberBefore.previousProfile && memberBefore.previousProfile !== memberBefore.profile)
      ) {
        assert.equal(
          ev.payload.turn.handoffMode,
          "checkpoint_handoff",
          `Expected checkpoint_handoff after session rotation for ${memberBefore.name} in ${ev.swarmId}, got ${ev.payload.turn.handoffMode}`,
        );
      }
    }
  }
}

function isCoordinatorDormantDone(swarm: SwarmState): boolean {
  const coordinator = swarm.members.coordinator;
  let latestCoordPost = undefined;
  for (let i = swarm.board.length - 1; i >= 0; i--) {
    if (swarm.board[i].author === "coordinator") {
      latestCoordPost = swarm.board[i];
      break;
    }
  }
  return Boolean(
    latestCoordPost &&
      latestCoordPost.mentions.length === 0 &&
      /^\[done\]/i.test(latestCoordPost.body.trim()) &&
      (!coordinator || latestCoordPost.seq >= coordinator.boardCursor),
  );
}

export function assertAllInvariants(
  state: StoreState,
  nowMs: number,
  shadow: ShadowModel,
  stepLabel: string,
  onlySwarmId?: string,
): void {
  const entries = onlySwarmId
    ? state.swarms[onlySwarmId]
      ? [[onlySwarmId, state.swarms[onlySwarmId]] as const]
      : []
    : Object.entries(state.swarms);

  for (const [swarmId, swarm] of entries) {
    // 1. Board sequence contiguity
    for (let i = 0; i < swarm.board.length; i++) {
      assert.equal(
        swarm.board[i].seq,
        i + 1,
        `[${stepLabel}] Board seq discontinuity in ${swarmId}: index ${i} has seq ${swarm.board[i].seq}`,
      );
    }

    // 2. Coordinator must exist and never be killed
    const coordinator = swarm.members.coordinator;
    assert.ok(coordinator, `[${stepLabel}] Missing coordinator in ${swarmId}`);
    assert.notEqual(
      coordinator.state,
      "killed",
      `[${stepLabel}] Coordinator was killed in ${swarmId}`,
    );

    // 3. Killed tombstones must never be resurrected
    const killedSet = shadow.killedMembersBySwarm.get(swarmId);
    if (killedSet) {
      for (const killedName of killedSet) {
        assert.equal(
          swarm.members[killedName]?.state,
          "killed",
          `[${stepLabel}] Killed member '${killedName}' was resurrected in ${swarmId}`,
        );
      }
    }

    // 4. Single active turn per member & cursor bounds
    const claimedTurnsByMember = new Map<string, string[]>();
    for (const turn of Object.values(swarm.turns)) {
      assert.ok(
        turn.boardCursorStart >= 0 &&
          turn.boardCursorStart <= turn.boardCursorEnd &&
          turn.boardCursorEnd <= swarm.board.length,
        `[${stepLabel}] Invalid turn cursor range [${turn.boardCursorStart}, ${turn.boardCursorEnd}] vs board=${swarm.board.length} on ${turn.turnId}`,
      );
      if (turn.status === "claimed") {
        const list = claimedTurnsByMember.get(turn.memberName) ?? [];
        list.push(turn.turnId);
        claimedTurnsByMember.set(turn.memberName, list);
      }
    }

    for (const member of Object.values(swarm.members)) {
      assert.ok(
        member.boardCursor >= 0 && member.boardCursor <= swarm.board.length,
        `[${stepLabel}] Member ${member.name} boardCursor=${member.boardCursor} out of bounds [0, ${swarm.board.length}]`,
      );
      assert.ok(
        member.sessionInputTokens >= 0 && member.sessionInputTokens <= member.usage.inputTokens,
        `[${stepLabel}] Member ${member.name} sessionInputTokens=${member.sessionInputTokens} out of bounds [0, ${member.usage.inputTokens}]`,
      );
      if (member.state !== "killed" && swarm.limits.maxSessionInputTokens > 0) {
        assert.ok(
          member.sessionInputTokens < swarm.limits.maxSessionInputTokens,
          `[${stepLabel}] Member ${member.name} sessionInputTokens=${member.sessionInputTokens} was not rotated at limit ${swarm.limits.maxSessionInputTokens}`,
        );
      }
      if (member.pendingCheckpointHandoff) {
        assert.equal(
          member.sessionRef,
          null,
          `[${stepLabel}] Member ${member.name} has pendingCheckpointHandoff=true but non-null sessionRef`,
        );
        assert.equal(
          member.sessionInputTokens,
          0,
          `[${stepLabel}] Member ${member.name} has pendingCheckpointHandoff=true but sessionInputTokens=${member.sessionInputTokens}`,
        );
        assert.ok(
          (member.sessionRotationCount ?? 0) >= 1,
          `[${stepLabel}] Member ${member.name} has pendingCheckpointHandoff=true but sessionRotationCount=${String(member.sessionRotationCount)}`,
        );
      }

      const activeClaims = claimedTurnsByMember.get(member.name) ?? [];
      assert.ok(
        activeClaims.length <= 1,
        `[${stepLabel}] Double-claim detected for ${member.name} in ${swarmId}: ${activeClaims.join(", ")}`,
      );

      if (member.state === "working") {
        assert.ok(
          member.activeTurnId !== null,
          `[${stepLabel}] Working member ${member.name} has null activeTurnId`,
        );
        assert.deepEqual(
          activeClaims,
          [member.activeTurnId],
          `[${stepLabel}] Working member ${member.name} activeTurnId mismatch`,
        );
      } else {
        assert.equal(
          member.activeTurnId,
          null,
          `[${stepLabel}] Non-working member ${member.name} (state=${member.state}) has activeTurnId=${String(member.activeTurnId)}`,
        );
        assert.equal(
          activeClaims.length,
          0,
          `[${stepLabel}] Non-working member ${member.name} (state=${member.state}) still has claimed turn(s): ${activeClaims.join(", ")}`,
        );
      }
    }

    // 4b. Open agent_ask card consistency: killed/waiting/stopped members must never hold an open agent_ask card
    for (const card of Object.values(swarm.cards)) {
      if (card.status === "open" && card.kind === "agent_ask") {
        const owner = swarm.members[card.memberName];
        assert.ok(owner, `[${stepLabel}] Open agent_ask card ${card.cardId} references unknown member ${card.memberName}`);
        assert.ok(
          owner.state === "working" || owner.state === "blocked_on_human",
          `[${stepLabel}] Open agent_ask card ${card.cardId} belongs to member ${owner.name} in invalid state '${owner.state}'`,
        );
      }
    }

    // 5. No Lost Wakeups invariant (exact biconditional with listReadyMembers)
    const ready = listReadyMembers(swarm, nowMs);
    const readySet = new Set(ready);

    for (const member of Object.values(swarm.members)) {
      const unread = getMemberUnreadPosts(swarm, member.name);
      const hasUnreadMention = unread.some((p) => p.mentions.includes(member.name));
      const eligibleState = member.state === "waiting" || member.state === "stopped";
      const coolingDown =
        member.limitedUntilMs !== undefined && member.limitedUntilMs > nowMs;
      const expectedReady =
        swarm.status === "active" && eligibleState && !coolingDown && hasUnreadMention;

      assert.equal(
        readySet.has(member.name),
        expectedReady,
        `[${stepLabel}] Wakeup invariant mismatch for ${member.name} in ${swarmId} (ready=${readySet.has(member.name)}, expected=${expectedReady}, state=${member.state}, coolingDown=${coolingDown}, hasUnreadMention=${hasUnreadMention})`,
      );
    }

    // 6. Deadlock-freedom / Liveness probe for quiescent active swarms
    if (swarm.status === "active") {
      const members = Object.values(swarm.members);
      const anyWorkingOrBlocked = members.some(
        (m) => m.state === "working" || m.state === "blocked_on_human",
      );
      const anyOpenCard = Object.values(swarm.cards).some((c) => c.status === "open");
      const anyCoolingDownWithMentions = members.some((m) => {
        if (m.state === "killed") return false;
        if (m.limitedUntilMs === undefined || m.limitedUntilMs <= nowMs) return false;
        return getMemberUnreadPosts(swarm, m.name).some((p) => p.mentions.includes(m.name));
      });

      if (
        !anyWorkingOrBlocked &&
        !anyOpenCard &&
        ready.length === 0 &&
        !anyCoolingDownWithMentions &&
        !isCoordinatorDormantDone(swarm) &&
        swarm.stallNotifiedAtSeq !== swarm.board.length
      ) {
        const probeTime = Math.max(nowMs, swarm.lastActivityAtMs + swarm.limits.stallGraceMs + 1);
        const probeEvents = decide(
          state,
          { type: "CheckQuiescenceStall", swarmId },
          { nowMs: probeTime, idSeed: "liveness-probe" },
        );
        assert.ok(
          probeEvents.length > 0 &&
            probeEvents.some((e) => e.type === "StallNoticeInjected"),
          `[${stepLabel}] Deadlock detected in quiescent swarm ${swarmId}: CheckQuiescenceStall produced no recovery event`,
        );
      }
    }
  }
}

export function assertCrashReplayEquivalence(
  liveState: StoreState,
  events: readonly LedgerEvent[],
  stepLabel: string,
): void {
  // 1. Exact in-memory event replay equivalence
  const replayedInMemory = replayLedger(createInitialStoreState(), events);
  assert.deepEqual(
    replayedInMemory,
    liveState,
    `[${stepLabel}] In-memory replay divergence after ${events.length} events`,
  );

  // 2. Round-trip through JSONL disk serialization to simulate real crash restart
  const jsonl = events.map((e) => JSON.stringify(e)).join("\n");
  const parsed: LedgerEvent[] = jsonl
    ? jsonl.split("\n").map((line) => JSON.parse(line) as LedgerEvent)
    : [];
  const replayedFromDisk = replayLedger(createInitialStoreState(), parsed);
  assert.deepEqual(
    JSON.parse(JSON.stringify(replayedFromDisk)),
    JSON.parse(JSON.stringify(liveState)),
    `[${stepLabel}] JSONL crash-replay divergence after ${events.length} events`,
  );
}
