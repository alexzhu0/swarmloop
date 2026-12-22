import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decide } from "../kernel/decide.ts";
import { replayLedger } from "../kernel/evolve.ts";
import { getMemberUnreadPosts, listReadyMembers } from "../kernel/query.ts";
import { EventSourcedStore, SNAPSHOT_VERSION } from "../kernel/store.ts";
import {
  createInitialStoreState,
  type LedgerEvent,
  type StoreState,
  type SwarmState,
} from "../kernel/types.ts";

export interface ShadowModel {
  killedMembersBySwarm: Map<string, Set<string>>;
  parentByMemberKey: Map<string, string>;
  archivedChannelsBySwarm: Map<string, Set<string>>;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalizeJsonValue(v);
      }
    }
    return out;
  }
  return value;
}

export function normalizeStoreState(state: StoreState): StoreState {
  return JSON.parse(JSON.stringify(state)) as StoreState;
}

export function hashStoreState(state: StoreState): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalizeJsonValue(state)))
    .digest("hex");
}

export function createShadowModel(): ShadowModel {
  return {
    killedMembersBySwarm: new Map(),
    parentByMemberKey: new Map(),
    archivedChannelsBySwarm: new Map(),
  };
}

export function observeEventsForShadow(
  shadow: ShadowModel,
  events: readonly LedgerEvent[],
  stateBefore: StoreState,
): void {
  for (const ev of events) {
    if (ev.type === "MemberAdded") {
      const killedSet = shadow.killedMembersBySwarm.get(ev.swarmId);
      assert.equal(
        killedSet?.has(ev.payload.member.name) ?? false,
        false,
        `Tombstone reuse violation: killed member '${ev.payload.member.name}' was re-added in swarm ${ev.swarmId}`,
      );
      assert.ok(
        ev.payload.member.channels.includes("main"),
        `Channel invariant violation: added member '${ev.payload.member.name}' missing 'main' channel`,
      );
      const archivedSet = shadow.archivedChannelsBySwarm.get(ev.swarmId);
      for (const ch of ev.payload.member.channels) {
        assert.equal(
          archivedSet?.has(ch) ?? false,
          false,
          `Archived channel violation: member '${ev.payload.member.name}' added to archived channel '#${ch}'`,
        );
      }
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
    } else if (ev.type === "BoardPosted") {
      const post = ev.payload.post;
      const archivedSet = shadow.archivedChannelsBySwarm.get(ev.swarmId);
      assert.equal(
        archivedSet?.has(post.channel) ?? false,
        false,
        `Archived channel violation: BoardPosted #${post.seq} targeted archived channel '#${post.channel}' in ${ev.swarmId}`,
      );
      const killedSet = shadow.killedMembersBySwarm.get(ev.swarmId);
      const seenMentions = new Set<string>();
      for (const mentioned of post.mentions) {
        assert.notEqual(
          mentioned,
          post.author,
          `Self-mention violation: post #${post.seq} by '${post.author}' mentions self`,
        );
        assert.equal(
          seenMentions.has(mentioned),
          false,
          `Duplicate mention violation: post #${post.seq} mentions '${mentioned}' twice`,
        );
        seenMentions.add(mentioned);
        assert.equal(
          killedSet?.has(mentioned) ?? false,
          false,
          `Killed-mention violation: post #${post.seq} mentions already-killed member '${mentioned}' in ${ev.swarmId}`,
        );
      }
    } else if (ev.type === "ChannelUpdated") {
      const p = ev.payload;
      let archivedSet = shadow.archivedChannelsBySwarm.get(ev.swarmId);
      if (p.op === "archive") {
        assert.notEqual(p.channel, "main", `Cannot archive 'main' channel in ${ev.swarmId}`);
        if (!archivedSet) {
          archivedSet = new Set();
          shadow.archivedChannelsBySwarm.set(ev.swarmId, archivedSet);
        }
        archivedSet.add(p.channel);
      } else if (p.op === "create" || p.op === "subscribe") {
        assert.equal(
          archivedSet?.has(p.channel) ?? false,
          false,
          `Archived channel violation: op '${p.op}' succeeded on archived channel '#${p.channel}' in ${ev.swarmId}`,
        );
      }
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

    // 3b. Channel integrity & scoped #channel isolation invariant
    assert.ok(swarm.channels.main, `[${stepLabel}] Missing 'main' channel in ${swarmId}`);
    assert.equal(
      swarm.channels.main.archived,
      false,
      `[${stepLabel}] 'main' channel was archived in ${swarmId}`,
    );
    const archivedSet = shadow.archivedChannelsBySwarm.get(swarmId);
    if (archivedSet) {
      for (const archivedCh of archivedSet) {
        assert.equal(
          swarm.channels[archivedCh]?.archived,
          true,
          `[${stepLabel}] Archived channel '#${archivedCh}' was unarchived in ${swarmId}`,
        );
      }
    }
    for (const member of Object.values(swarm.members)) {
      assert.ok(
        member.channels.includes("main"),
        `[${stepLabel}] Member '${member.name}' is missing 'main' channel in ${swarmId}`,
      );
      assert.equal(
        new Set(member.channels).size,
        member.channels.length,
        `[${stepLabel}] Member '${member.name}' has duplicate channel subscriptions in ${swarmId}`,
      );
      for (const ch of member.channels) {
        assert.ok(
          swarm.channels[ch],
          `[${stepLabel}] Member '${member.name}' subscribed to nonexistent channel '#${ch}' in ${swarmId}`,
        );
      }
      if (member.state !== "killed") {
        const unread = getMemberUnreadPosts(swarm, member.name);
        const expectedSeqs: number[] = [];
        for (let i = member.boardCursor; i < swarm.board.length; i++) {
          const post = swarm.board[i];
          const ch = post.channel || "main";
          const shouldSee =
            member.role === "coordinator" ||
            ch === "main" ||
            member.channels.includes(ch) ||
            post.mentions.includes(member.name);
          if (shouldSee) {
            expectedSeqs.push(post.seq);
          }
        }
        assert.deepEqual(
          unread.map((p) => p.seq),
          expectedSeqs,
          `[${stepLabel}] Channel isolation mismatch for '${member.name}' in ${swarmId}`,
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

export type SnapshotCorruptionKind =
  | "truncated_json"
  | "bad_version"
  | "seq_ahead"
  | "lastseq_mismatch"
  | "bad_idempotency_keys"
  | "malformed_swarm";

export interface DiskSnapshotCheckOptions {
  liveState: StoreState;
  events: readonly LedgerEvent[];
  stepLabel: string;
  snapshotCutIndex: number;
  corruptKind?: SnapshotCorruptionKind;
  nowMs: number;
}

export interface DiskSnapshotCheckResult {
  snapshotSeq: number;
  tailEventsReplayed: number;
  corruptedFallbackVerified: boolean;
  midLeaseRecoveryVerified: boolean;
  stateHash: string;
}

export function assertDiskSnapshotReplayEquivalence(
  options: DiskSnapshotCheckOptions,
): DiskSnapshotCheckResult {
  const { liveState, events, stepLabel, snapshotCutIndex, corruptKind, nowMs } = options;
  const normalizedLive = normalizeStoreState(liveState);
  const liveHash = hashStoreState(normalizedLive);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-sim-snap-"));
  const fullDir = path.join(tmpRoot, "full");
  const snapDir = path.join(tmpRoot, "snap");
  fs.mkdirSync(fullDir, { recursive: true });
  fs.mkdirSync(snapDir, { recursive: true });

  try {
    // 1. Baseline full ledger.jsonl replay through real EventSourcedStore (no snapshot.json)
    const fullJsonl = events.length > 0 ? events.map((e) => JSON.stringify(e)).join("\n") + "\n" : "";
    if (fullJsonl) {
      fs.writeFileSync(path.join(fullDir, "ledger.jsonl"), fullJsonl, "utf8");
    }
    const fullStore = new EventSourcedStore(fullDir, { snapshotIntervalEvents: 0 });
    const fullStats = fullStore.getLoadStats();
    assert.equal(
      fullStats.loadedFromSnapshot,
      false,
      `[${stepLabel}] Expected full replay without snapshot.json`,
    );
    assert.equal(
      fullStats.replayedLedgerEvents,
      events.length,
      `[${stepLabel}] Full replay event count mismatch`,
    );
    const fullNormalized = normalizeStoreState(fullStore.getState());
    const fullHash = hashStoreState(fullNormalized);
    assert.equal(
      fullHash,
      liveHash,
      `[${stepLabel}] Disk full ledger replay hash diverged from live state`,
    );
    assert.deepEqual(
      fullNormalized,
      normalizedLive,
      `[${stepLabel}] Disk full ledger replay state diverged from live state`,
    );

    // 2. Snapshot + tail replay equivalence via EventSourcedStore.writeSnapshot()
    const cut =
      events.length >= 2
        ? Math.max(1, Math.min(events.length - 1, snapshotCutIndex))
        : events.length;
    const prefix = events.slice(0, cut);
    const tail = events.slice(cut);

    const prefixJsonl = prefix.length > 0 ? prefix.map((e) => JSON.stringify(e)).join("\n") + "\n" : "";
    if (prefixJsonl) {
      fs.writeFileSync(path.join(snapDir, "ledger.jsonl"), prefixJsonl, "utf8");
    }
    const writerStore = new EventSourcedStore(snapDir, { snapshotIntervalEvents: 0 });
    const writtenSnap = writerStore.writeSnapshot();
    const expectedSnapSeq = prefix.length > 0 ? prefix[prefix.length - 1].seq : 0;
    assert.equal(
      writtenSnap.snapshotSeq,
      expectedSnapSeq,
      `[${stepLabel}] Snapshot seq mismatch`,
    );

    if (tail.length > 0) {
      const tailJsonl = tail.map((e) => JSON.stringify(e)).join("\n") + "\n";
      fs.appendFileSync(path.join(snapDir, "ledger.jsonl"), tailJsonl, "utf8");
    }

    const snapStore = new EventSourcedStore(snapDir, { snapshotIntervalEvents: 0 });
    const snapStats = snapStore.getLoadStats();
    assert.equal(
      snapStats.loadedFromSnapshot,
      true,
      `[${stepLabel}] Expected EventSourcedStore to boot from snapshot.json`,
    );
    assert.equal(
      snapStats.snapshotSeq,
      expectedSnapSeq,
      `[${stepLabel}] Loaded snapshotSeq mismatch`,
    );
    assert.equal(
      snapStats.replayedLedgerEvents,
      tail.length,
      `[${stepLabel}] Loaded tail event count mismatch`,
    );
    const snapNormalized = normalizeStoreState(snapStore.getState());
    assert.equal(
      hashStoreState(snapNormalized),
      fullHash,
      `[${stepLabel}] Snapshot + tail replay hash diverged from full ledger replay`,
    );
    assert.deepEqual(
      snapNormalized,
      fullNormalized,
      `[${stepLabel}] Snapshot + tail replay state diverged from full ledger replay`,
    );
    assert.equal(
      snapStore.getEvents().length,
      events.length,
      `[${stepLabel}] Lazy getEvents() hydration count mismatch after snapshot boot`,
    );

    // 3. Corrupted snapshot.json fallback equivalence
    let corruptedFallbackVerified = false;
    if (corruptKind) {
      const snapPath = snapStore.snapshotPath;
      if (corruptKind === "truncated_json") {
        fs.writeFileSync(snapPath, '{"version":1,"snapshotSeq":', "utf8");
      } else if (corruptKind === "bad_version") {
        fs.writeFileSync(
          snapPath,
          JSON.stringify({
            version: SNAPSHOT_VERSION + 99,
            snapshotSeq: 0,
            state: createInitialStoreState(),
            idempotencyKeys: [],
          }),
          "utf8",
        );
      } else if (corruptKind === "seq_ahead") {
        fs.writeFileSync(
          snapPath,
          JSON.stringify({
            version: SNAPSHOT_VERSION,
            snapshotSeq: liveState.lastSeq + 42,
            state: { swarms: {}, lastSeq: liveState.lastSeq + 42 },
            idempotencyKeys: [],
          }),
          "utf8",
        );
      } else if (corruptKind === "lastseq_mismatch") {
        fs.writeFileSync(
          snapPath,
          JSON.stringify({
            version: SNAPSHOT_VERSION,
            snapshotSeq: expectedSnapSeq,
            state: { swarms: {}, lastSeq: expectedSnapSeq + 1 },
            idempotencyKeys: [],
          }),
          "utf8",
        );
      } else if (corruptKind === "bad_idempotency_keys") {
        fs.writeFileSync(
          snapPath,
          JSON.stringify({
            version: SNAPSHOT_VERSION,
            snapshotSeq: expectedSnapSeq,
            state: { swarms: {}, lastSeq: expectedSnapSeq },
            idempotencyKeys: ["ok-key", 12345],
          }),
          "utf8",
        );
      } else {
        fs.writeFileSync(
          snapPath,
          JSON.stringify({
            version: SNAPSHOT_VERSION,
            snapshotSeq: expectedSnapSeq,
            state: { swarms: { corrupted: { swarmId: "mismatch" } }, lastSeq: expectedSnapSeq },
            idempotencyKeys: [],
          }),
          "utf8",
        );
      }

      const fallbackStore = new EventSourcedStore(snapDir, { snapshotIntervalEvents: 0 });
      const fbStats = fallbackStore.getLoadStats();
      assert.equal(
        fbStats.loadedFromSnapshot,
        false,
        `[${stepLabel}] Expected corrupted snapshot (${corruptKind}) to fall back to full replay`,
      );
      assert.ok(
        fbStats.fallbackReason && fbStats.fallbackReason.length > 0,
        `[${stepLabel}] Expected fallbackReason for corrupted snapshot (${corruptKind})`,
      );
      assert.equal(
        fbStats.replayedLedgerEvents,
        events.length,
        `[${stepLabel}] Corrupted snapshot fallback event count mismatch`,
      );
      const fbNormalized = normalizeStoreState(fallbackStore.getState());
      assert.equal(
        hashStoreState(fbNormalized),
        fullHash,
        `[${stepLabel}] Corrupted snapshot fallback hash diverged from full ledger replay`,
      );
      assert.deepEqual(
        fbNormalized,
        fullNormalized,
        `[${stepLabel}] Corrupted snapshot fallback state diverged from full ledger replay`,
      );
      corruptedFallbackVerified = true;
    }

    // 4. Mid-lease crash recovery on real disk EventSourcedStore + re-snapshot equivalence
    let midLeaseRecoveryVerified = false;
    const activeBeforeRecovery: Array<{
      swarmId: string;
      memberName: string;
      turnId: string;
      cursorStart: number;
    }> = [];
    for (const sw of Object.values(snapStore.getState().swarms)) {
      for (const m of Object.values(sw.members)) {
        if (m.state === "working" && m.activeTurnId) {
          const turn = sw.turns[m.activeTurnId];
          activeBeforeRecovery.push({
            swarmId: sw.swarmId,
            memberName: m.name,
            turnId: m.activeTurnId,
            cursorStart: turn.boardCursorStart,
          });
        }
      }
    }

    if (activeBeforeRecovery.length > 0) {
      const recovered = snapStore.recoverOrphanedTurns(nowMs);
      assert.equal(
        recovered.length,
        activeBeforeRecovery.length,
        `[${stepLabel}] Expected recoverOrphanedTurns to emit one TurnFailed per active member`,
      );
      const afterRecState = snapStore.getState();
      for (const rec of activeBeforeRecovery) {
        const sw = afterRecState.swarms[rec.swarmId];
        const m = sw.members[rec.memberName];
        assert.equal(m.state, "stopped", `[${stepLabel}] Recovered member ${m.name} should be stopped`);
        assert.equal(m.activeTurnId, null, `[${stepLabel}] Recovered member ${m.name} should have null activeTurnId`);
        assert.equal(
          m.boardCursor,
          rec.cursorStart,
          `[${stepLabel}] Recovered member ${m.name} should rewind boardCursor to ${rec.cursorStart}`,
        );
        assert.equal(sw.turns[rec.turnId].status, "failed");
        assert.equal(sw.turns[rec.turnId].error, "daemon_restart_recovery");
      }

      // Persist snapshot after recovery and verify fresh reload vs full ledger replay (snapshot removed)
      snapStore.writeSnapshot();
      const postRecSnapStore = new EventSourcedStore(snapDir, { snapshotIntervalEvents: 0 });
      assert.equal(postRecSnapStore.getLoadStats().loadedFromSnapshot, true);
      const postRecHash = hashStoreState(postRecSnapStore.getState());
      assert.equal(postRecHash, hashStoreState(afterRecState));

      fs.unlinkSync(postRecSnapStore.snapshotPath);
      const postRecFullStore = new EventSourcedStore(snapDir, { snapshotIntervalEvents: 0 });
      assert.equal(postRecFullStore.getLoadStats().loadedFromSnapshot, false);
      assert.equal(
        hashStoreState(postRecFullStore.getState()),
        postRecHash,
        `[${stepLabel}] Post-recovery snapshot reload hash diverged from full ledger replay`,
      );
      midLeaseRecoveryVerified = true;
    }

    return {
      snapshotSeq: expectedSnapSeq,
      tailEventsReplayed: tail.length,
      corruptedFallbackVerified,
      midLeaseRecoveryVerified,
      stateHash: fullHash,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function assertDiskAutoSnapshotLifecycle(params: {
  seed: number;
  epochIdx: number;
  nowMs: number;
}): void {
  const { seed, epochIdx, nowMs } = params;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-sim-autosnap-"));
  try {
    const store = new EventSourcedStore(tmpDir, { snapshotIntervalEvents: 6 });
    const swarmId = `auto-s${seed}-e${epochIdx}`;
    let t = nowMs;

    store.dispatch(
      {
        type: "CreateSwarm",
        swarmId,
        title: "Auto Snapshot Probe",
        goal: "Verify periodic auto-snapshot compaction and idempotency across restart",
        rootWorkspace: "/virtual/auto-snap",
        coordinatorProfile: "prof-alpha",
      },
      { nowMs: t, idempotencyKey: `idem-create-${seed}-${epochIdx}` },
    );
    // Duplicate idempotencyKey must be ignored before and after snapshot reload
    const dupBefore = store.dispatch(
      {
        type: "CreateSwarm",
        swarmId,
        title: "Duplicate",
        goal: "Should not run",
        rootWorkspace: "/virtual/auto-snap",
        coordinatorProfile: "prof-alpha",
      },
      { nowMs: t + 1, idempotencyKey: `idem-create-${seed}-${epochIdx}` },
    );
    assert.equal(dupBefore.length, 0);

    t += 20;
    store.dispatch(
      {
        type: "ManageChannel",
        swarmId,
        actor: "coordinator",
        op: "create",
        channel: "backend",
        topic: "Backend work",
      },
      { nowMs: t, idempotencyKey: `idem-ch-${seed}-${epochIdx}` },
    );

    t += 20;
    store.dispatch(
      {
        type: "AddMembers",
        swarmId,
        actor: "coordinator",
        baseName: "eng",
        profile: "prof-beta",
        brief: "Build services",
        workspaceMode: "share",
        channels: ["backend"],
        n: 2,
      },
      { nowMs: t },
    );

    // Claim a mid-lease turn AFTER auto-snapshot compaction so it lives in the ledger tail
    t += 20;
    store.dispatch(
      {
        type: "PostMessage",
        swarmId,
        actor: "coordinator",
        channel: "backend",
        body: "Start work @eng @#backend",
      },
      { nowMs: t },
    );

    t += 20;
    store.dispatch(
      {
        type: "ClaimNextTurn",
        swarmId,
        memberName: "eng-1",
        turnTokenHash: `auto-tok-${seed}-${epochIdx}`,
        leaseMs: 1_000,
        workerId: "w-auto",
      },
      { nowMs: t },
    );

    assert.equal(
      fs.existsSync(store.snapshotPath),
      true,
      `Expected auto-snapshot snapshot.json to exist after exceeding snapshotIntervalEvents=6`,
    );

    const liveHash = hashStoreState(store.getState());
    const reloaded = new EventSourcedStore(tmpDir, { snapshotIntervalEvents: 6 });
    const reloadStats = reloaded.getLoadStats();
    assert.equal(reloadStats.loadedFromSnapshot, true);
    assert.ok(reloadStats.snapshotSeq >= 6);
    assert.equal(hashStoreState(reloaded.getState()), liveHash);

    // Idempotency key from before snapshot must still be deduplicated after reload!
    const dupAfter = reloaded.dispatch(
      {
        type: "ManageChannel",
        swarmId,
        actor: "coordinator",
        op: "create",
        channel: "backend",
        topic: "Duplicate after reload",
      },
      { nowMs: t + 5, idempotencyKey: `idem-ch-${seed}-${epochIdx}` },
    );
    assert.equal(dupAfter.length, 0);

    // Corrupt snapshot and confirm identical state hash via full ledger replay
    fs.writeFileSync(reloaded.snapshotPath, "{corrupt", "utf8");
    const fallback = new EventSourcedStore(tmpDir, { snapshotIntervalEvents: 6 });
    assert.equal(fallback.getLoadStats().loadedFromSnapshot, false);
    assert.ok(fallback.getLoadStats().fallbackReason);
    assert.equal(hashStoreState(fallback.getState()), liveHash);

    // Mid-lease crash recovery on the auto-snapshotted store + post-recovery snapshot equivalence
    const engBefore = reloaded.getState().swarms[swarmId].members["eng-1"];
    assert.equal(engBefore.state, "working");
    const engTurnBefore = reloaded.getState().swarms[swarmId].turns[engBefore.activeTurnId!];
    const recovered = reloaded.recoverOrphanedTurns(t + 10);
    assert.equal(recovered.length, 1);
    const engAfter = reloaded.getState().swarms[swarmId].members["eng-1"];
    assert.equal(engAfter.state, "stopped");
    assert.equal(engAfter.activeTurnId, null);
    assert.equal(engAfter.boardCursor, engTurnBefore.boardCursorStart);

    reloaded.writeSnapshot();
    const postRecHash = hashStoreState(reloaded.getState());
    const postRecSnap = new EventSourcedStore(tmpDir, { snapshotIntervalEvents: 6 });
    assert.equal(postRecSnap.getLoadStats().loadedFromSnapshot, true);
    assert.equal(hashStoreState(postRecSnap.getState()), postRecHash);

    fs.unlinkSync(postRecSnap.snapshotPath);
    const postRecFull = new EventSourcedStore(tmpDir, { snapshotIntervalEvents: 6 });
    assert.equal(postRecFull.getLoadStats().loadedFromSnapshot, false);
    assert.equal(hashStoreState(postRecFull.getState()), postRecHash);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
