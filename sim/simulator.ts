import assert from "node:assert/strict";
import crypto from "node:crypto";
import { decide } from "../kernel/decide.ts";
import { replayLedger } from "../kernel/evolve.ts";
import { isGroupMemberMatch } from "../kernel/mentions.ts";
import { getMemberUnreadPosts, listReadyMembers } from "../kernel/query.ts";
import {
  createInitialStoreState,
  KernelDecisionError,
  type KernelCommand,
  type LedgerEvent,
  type StoreState,
  type SwarmState,
  type TurnErrorKind,
} from "../kernel/types.ts";
import {
  assertAllInvariants,
  assertCrashReplayEquivalence,
  assertDiskAutoSnapshotLifecycle,
  assertDiskSnapshotReplayEquivalence,
  createShadowModel,
  hashStoreState,
  observeEventsForShadow,
  type SnapshotCorruptionKind,
} from "./invariants.ts";
import { SeededPrng } from "./prng.ts";

export interface SimulationConfig {
  seed: number;
  steps: number;
  numSwarms?: number;
  epochSteps?: number;
  replayCheckInterval?: number;
  crashInterval?: number;
  diskSnapshotChecks?: boolean;
}

export interface SimulationStats {
  seed: number;
  steps: number;
  totalEvents: number;
  finalStateHash: string;
  commandsExecuted: Record<string, number>;
  illegalOwnershipRejected: number;
  circuitBreakerTrips: number;
  stallNotices: number;
  leaseExpirations: number;
  rateLimitRewinds: number;
  failovers: number;
  sessionRotations: number;
  crashRestarts: number;
  replayChecks: number;
  groupMentions: number;
  groupKills: number;
  channelScopedPosts: number;
  channelWakeups: number;
  archivedChannelRejected: number;
  tombstoneReuseRejected: number;
  diskSnapshotChecks: number;
  corruptedSnapshotFallbacks: number;
  midLeaseCrashRecoveries: number;
}

const PROFILES = ["prof-alpha", "prof-beta", "prof-gamma"] as const;
const CHANNELS = ["backend", "frontend", "ops", "qa"] as const;
const CORRUPTION_KINDS: readonly SnapshotCorruptionKind[] = [
  "truncated_json",
  "bad_version",
  "seq_ahead",
  "lastseq_mismatch",
  "bad_idempotency_keys",
  "malformed_swarm",
];

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function getLivingMembers(swarm: SwarmState): string[] {
  return Object.values(swarm.members)
    .filter((m) => m.state !== "killed")
    .map((m) => m.name);
}

function getWorkingMembers(swarm: SwarmState): string[] {
  return Object.values(swarm.members)
    .filter((m) => m.state === "working" && m.activeTurnId !== null)
    .map((m) => m.name);
}

function getKilledMembers(swarm: SwarmState): string[] {
  return Object.values(swarm.members)
    .filter((m) => m.state === "killed")
    .map((m) => m.name);
}

function getActiveGroupBases(swarm: SwarmState, minLivingMembers = 1): string[] {
  const counts = new Map<string, number>();
  for (const m of Object.values(swarm.members)) {
    if (m.state === "killed" || m.role === "coordinator") continue;
    const match = /^([a-z0-9][a-z0-9_-]*)-(\d+)$/.exec(m.name);
    if (!match) continue;
    const base = match[1];
    if (swarm.members[base]) continue;
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .filter(([, count]) => count >= minLivingMembers)
    .map(([base]) => base)
    .sort();
}

function assertThrowsDecisionCode(
  fn: () => void,
  expectedCode: string,
  context: string,
): void {
  let matched = false;
  try {
    fn();
  } catch (err) {
    if (err instanceof KernelDecisionError && err.code === expectedCode) {
      matched = true;
    } else {
      throw err;
    }
  }
  assert.equal(matched, true, `[${context}] Expected KernelDecisionError(${expectedCode})`);
}

export function runDeterministicSimulation(config: SimulationConfig): SimulationStats {
  const prng = new SeededPrng(config.seed);
  const numSwarms = config.numSwarms ?? 3;
  const epochSteps = config.epochSteps ?? 2_500;
  const crashInterval = config.crashInterval ?? 600;
  const replayCheckInterval = config.replayCheckInterval ?? 1_250;
  const diskSnapshotChecks = config.diskSnapshotChecks ?? true;

  let totalEvents = 0;
  let nowMs = 1_700_000_000_000;
  let seqCounter = 0;
  let memberSerial = 0;
  let diskCheckCounter = 0;
  const finalHash = crypto.createHash("sha256");

  const stats: SimulationStats = {
    seed: config.seed,
    steps: config.steps,
    totalEvents: 0,
    finalStateHash: "",
    commandsExecuted: {},
    illegalOwnershipRejected: 0,
    circuitBreakerTrips: 0,
    stallNotices: 0,
    leaseExpirations: 0,
    rateLimitRewinds: 0,
    failovers: 0,
    sessionRotations: 0,
    crashRestarts: 0,
    replayChecks: 0,
    groupMentions: 0,
    groupKills: 0,
    channelScopedPosts: 0,
    channelWakeups: 0,
    archivedChannelRejected: 0,
    tombstoneReuseRejected: 0,
    diskSnapshotChecks: 0,
    corruptedSnapshotFallbacks: 0,
    midLeaseCrashRecoveries: 0,
  };

  let remainingSteps = config.steps;
  let epochIdx = 0;

  while (remainingSteps > 0) {
    epochIdx += 1;
    const stepsThisEpoch = Math.min(remainingSteps, epochSteps);
    remainingSteps -= stepsThisEpoch;

    let state: StoreState = createInitialStoreState();
    const ledger: LedgerEvent[] = [];
    const shadow = createShadowModel();

    const applyCommand = (cmd: KernelCommand, stepLabel: string): LedgerEvent[] => {
      seqCounter += 1;
      const prev = state;
      const events = decide(state, cmd, {
        nowMs,
        idSeed: `s${config.seed}-e${epochIdx}-c${seqCounter}`,
      });
      if (events.length > 0) {
        observeEventsForShadow(shadow, events, prev);
        ledger.push(...events);
        state = replayLedger(state, events);
        bump(stats.commandsExecuted, cmd.type);

        for (const ev of events) {
          if (ev.type === "CircuitBreakerTripped") stats.circuitBreakerTrips += 1;
          if (ev.type === "StallNoticeInjected") stats.stallNotices += 1;
          if (ev.type === "TurnFailed" && ev.payload.error === "lease_expired") {
            stats.leaseExpirations += 1;
          }
          if (
            ev.type === "TurnFailed" &&
            (ev.payload.errorKind === "rate_limit" || ev.payload.errorKind === "quota_exhausted") &&
            ev.payload.rewindCursor
          ) {
            stats.rateLimitRewinds += 1;
          }
          if (ev.type === "MemberModelSwitched" && ev.payload.actor === "kernel") {
            stats.failovers += 1;
          }
          if (ev.type === "MemberSessionRotated") {
            stats.sessionRotations += 1;
          }
        }
      }
      assertAllInvariants(state, nowMs, shadow, stepLabel, cmd.swarmId);
      return events;
    };

    const swarmIds: string[] = [];
    for (let i = 0; i < numSwarms; i++) {
      const swarmId = `sim-e${epochIdx}-swm-${i + 1}`;
      swarmIds.push(swarmId);
      applyCommand(
        {
          type: "CreateSwarm",
          swarmId,
          title: `Sim Swarm E${epochIdx}-${i + 1}`,
          goal: `Verify invariants across randomized faults #${epochIdx}.${i + 1}`,
          rootWorkspace: `/virtual/repo-${i + 1}`,
          coordinatorProfile: PROFILES[(i + epochIdx) % PROFILES.length],
          limits: {
            maxCausalHops: prng.int(4, 8),
            maxPairPingPong: prng.int(2, 4),
            maxTotalTurns: 50_000,
            stallGraceMs: 500,
            maxSessionInputTokens: prng.int(600, 1_800),
          },
        },
        `e${epochIdx}-init-${i}`,
      );
    }

    for (let step = 1; step <= stepsThisEpoch; step++) {
      const stepLabel = `e${epochIdx}-step-${step}`;
      nowMs += prng.int(15, 250);

      // Periodic simulated daemon crash-restart: JSONL reload + disk snapshot/tail equivalence + orphan turn recovery
      if (crashInterval > 0 && step % crashInterval === 0) {
        stats.crashRestarts += 1;
        assertAllInvariants(state, nowMs, shadow, `${stepLabel}-pre-crash`);
        assertCrashReplayEquivalence(state, ledger, `${stepLabel}-pre-crash`);
        stats.replayChecks += 1;

        if (diskSnapshotChecks && ledger.length >= 2) {
          diskCheckCounter += 1;
          const corruptKind =
            diskCheckCounter % 2 === 1
              ? CORRUPTION_KINDS[Math.floor(diskCheckCounter / 2) % CORRUPTION_KINDS.length]
              : undefined;
          const cutIndex = Math.max(1, Math.floor(ledger.length * 0.65));
          const res = assertDiskSnapshotReplayEquivalence({
            liveState: state,
            events: ledger,
            stepLabel: `${stepLabel}-disk-crash`,
            snapshotCutIndex: cutIndex,
            corruptKind,
            nowMs,
          });
          stats.diskSnapshotChecks += 1;
          if (res.corruptedFallbackVerified) stats.corruptedSnapshotFallbacks += 1;
          if (res.midLeaseRecoveryVerified) stats.midLeaseCrashRecoveries += 1;
        }

        for (const sw of Object.values(state.swarms)) {
          for (const m of Object.values(sw.members)) {
            if (m.state === "working" && m.activeTurnId) {
              applyCommand(
                {
                  type: "FailTurn",
                  swarmId: sw.swarmId,
                  turnId: m.activeTurnId,
                  memberName: m.name,
                  error: "daemon_restart_recovery",
                  errorKind: "fatal_crash",
                  resetState: "stopped",
                  rewindCursor: true,
                },
                `${stepLabel}-recover-${m.name}`,
              );
            }
          }
        }
        continue;
      }

      const swarmId = prng.pick(swarmIds);
      const swarm = state.swarms[swarmId];
      const roll = prng.next();

      const openCards = Object.values(swarm.cards).filter((c) => c.status === "open");
      if (openCards.length > 0 && (swarm.status === "paused_circuit_breaker" || prng.chance(0.22))) {
        const card = prng.pick(openCards);
        const option =
          card.kind === "circuit_breaker" || card.kind === "stall_escalation"
            ? card.options[0]
            : prng.pick(card.options);
        applyCommand(
          {
            type: "AnswerHumanCard",
            swarmId,
            cardId: card.cardId,
            selectedOption: option,
            answeredBy: "human",
            comment: `sim decision at ${stepLabel}`,
          },
          stepLabel,
        );
        continue;
      }

      if (swarm.status !== "active") {
        continue;
      }

      const living = getLivingMembers(swarm);
      const working = getWorkingMembers(swarm);
      const ready = listReadyMembers(swarm, nowMs);

      if (roll < 0.11 && living.length < 10) {
        const actor = prng.chance(0.75) ? "coordinator" : prng.pick(living);
        memberSerial += 1;
        const baseName = `w${memberSerial}`;
        const n = prng.chance(0.45) ? (prng.chance(0.35) ? 3 : 2) : 1;
        const existingChannels = Object.values(swarm.channels)
          .filter((c) => !c.archived && c.name !== "main")
          .map((c) => c.name);
        const chosenChannels =
          existingChannels.length > 0 && prng.chance(0.45)
            ? [prng.pick(existingChannels)]
            : undefined;
        const parentBefore = swarm.members[actor];
        const addedEvents = applyCommand(
          {
            type: "AddMembers",
            swarmId,
            actor,
            actorTurnId: parentBefore?.activeTurnId ?? undefined,
            baseName,
            profile: prng.pick(PROFILES),
            brief: `Sim task ${memberSerial}`,
            workspaceMode: prng.pick(["inherit", "share", "branch"] as const),
            channels: chosenChannels,
            owns: prng.chance(0.4) ? [`src/${baseName}/**`] : undefined,
            n,
          },
          stepLabel,
        );
        // Verify helper channel inheritance when worker spawns without explicit channels
        if (chosenChannels === undefined && parentBefore && parentBefore.role === "worker") {
          const expectedInherited = parentBefore.channels.filter(
            (ch) => ch === "main" || (swarm.channels[ch] && !swarm.channels[ch].archived),
          );
          for (const ev of addedEvents) {
            if (ev.type === "MemberAdded") {
              assert.deepEqual(
                ev.payload.member.channels,
                expectedInherited,
                `[${stepLabel}] Helper '${ev.payload.member.name}' did not inherit parent '${actor}' channels`,
              );
            }
          }
        }
      } else if (roll < 0.30 && ready.length > 0) {
        const target = prng.pick(ready);
        const leaseMs = prng.int(400, 1800);
        applyCommand(
          {
            type: "ClaimNextTurn",
            swarmId,
            memberName: target,
            turnTokenHash: `tok-${config.seed}-${epochIdx}-${step}`,
            sameProfileForkSupported: prng.chance(0.5),
            leaseMs,
            workerId: `worker-${prng.int(1, 3)}`,
          },
          stepLabel,
        );
      } else if (roll < 0.48 && working.length > 0) {
        const actor = prng.pick(working);
        const member = swarm.members[actor];
        const turnId = member.activeTurnId!;

        if (prng.chance(0.65) && living.length > 1) {
          const others = living.filter((n) => n !== actor);
          const target = prng.pick(others);
          applyCommand(
            {
              type: "PostMessage",
              swarmId,
              actor,
              actorTurnId: turnId,
              body: `Step ${step} handoff to @${target}`,
            },
            `${stepLabel}-post`,
          );
        } else if (prng.chance(0.1)) {
          applyCommand(
            {
              type: "AskHumanCard",
              swarmId,
              actor,
              actorTurnId: turnId,
              key: `ask-${step}`,
              title: `Decision ${step}`,
              text: "Need human confirmation",
              options: ["Proceed", "Adjust"],
            },
            `${stepLabel}-ask`,
          );
        }

        applyCommand(
          {
            type: "CompleteTurn",
            swarmId,
            turnId,
            memberName: actor,
            sessionRef: { profile: member.profile, sessionId: `sess-${actor}-${member.profile}` },
            summary: `Completed at ${stepLabel}`,
            usage: { inputTokens: prng.int(50, 400), outputTokens: prng.int(20, 150) },
          },
          stepLabel,
        );
      } else if (roll < 0.62 && working.length > 0) {
        const actor = prng.pick(working);
        const member = swarm.members[actor];
        const turnId = member.activeTurnId!;
        if (prng.chance(0.12)) {
          applyCommand(
            {
              type: "AskHumanCard",
              swarmId,
              actor,
              actorTurnId: turnId,
              key: `ask-fail-${step}`,
              title: `Decision before fault ${step}`,
              text: "Need human confirmation before crash",
              options: ["Proceed", "Adjust"],
            },
            `${stepLabel}-ask-before-fail`,
          );
        }
        const errorKind: TurnErrorKind = prng.pick([
          "rate_limit",
          "quota_exhausted",
          "timeout",
          "fatal_crash",
        ]);
        const isQuotaOrRate = errorKind === "rate_limit" || errorKind === "quota_exhausted";
        const doFailover = isQuotaOrRate && prng.chance(0.5);
        const limitedUntilMs =
          !doFailover && isQuotaOrRate ? nowMs + prng.int(200, 1200) : undefined;

        applyCommand(
          {
            type: "FailTurn",
            swarmId,
            turnId,
            memberName: actor,
            error: `injected_${errorKind}`,
            errorKind,
            resetState: errorKind === "fatal_crash" && prng.chance(0.3) ? "stopped" : "waiting",
            rewindCursor: true,
            limitedUntilMs,
          },
          `${stepLabel}-fail`,
        );

        const memberAfterFail = state.swarms[swarmId]?.members[actor];
        if (doFailover && memberAfterFail && memberAfterFail.state !== "killed" && memberAfterFail.state !== "working") {
          const altProfiles = PROFILES.filter((p) => p !== member.profile);
          applyCommand(
            {
              type: "SwitchModel",
              swarmId,
              actor: "kernel",
              targetName: actor,
              profile: prng.pick(altProfiles),
              reason: `sim failover after ${errorKind}`,
            },
            `${stepLabel}-failover`,
          );
        }
      } else if (roll < 0.69 && working.length > 0) {
        const actor = prng.pick(working);
        const member = swarm.members[actor];
        const turnId = member.activeTurnId!;
        const turn = swarm.turns[turnId];
        applyCommand(
          {
            type: "HeartbeatTurn",
            swarmId,
            turnId,
            memberName: actor,
            leaseMs: prng.int(500, 1500),
            workerId: turn.workerId,
          },
          stepLabel,
        );
      } else if (roll < 0.76) {
        if (prng.chance(0.4)) {
          nowMs += prng.int(600, 2000);
        }
        applyCommand({ type: "ExpireStaleLeases", swarmId }, stepLabel);
      } else if (roll < 0.84) {
        const actor = prng.chance(0.35) ? "human" : prng.pick(living);
        const activeChannels = Object.values(swarm.channels)
          .filter((c) => !c.archived)
          .map((c) => c.name);
        const activeNonMainChannels = activeChannels.filter((c) => c !== "main");
        const archivedChannels = Object.values(swarm.channels)
          .filter((c) => c.archived)
          .map((c) => c.name);
        const groupBases = getActiveGroupBases(swarm, 1);

        // Probe archived channel rejections when any archived channel exists
        if (archivedChannels.length > 0 && prng.chance(0.28)) {
          const archivedCh = prng.pick(archivedChannels);
          assertThrowsDecisionCode(
            () =>
              decide(
                state,
                {
                  type: "PostMessage",
                  swarmId,
                  actor: "coordinator",
                  channel: archivedCh,
                  body: `Should fail in archived #${archivedCh}`,
                },
                { nowMs, idSeed: `arch-post-${epochIdx}-${step}` },
              ),
            "CHANNEL_UNAVAILABLE",
            `${stepLabel}-archived-post`,
          );
          const nonCoords = living.filter((n) => n !== "coordinator");
          if (nonCoords.length > 0) {
            assertThrowsDecisionCode(
              () =>
                decide(
                  state,
                  {
                    type: "ManageChannel",
                    swarmId,
                    actor: "coordinator",
                    op: "subscribe",
                    channel: archivedCh,
                    memberName: nonCoords[0],
                  },
                  { nowMs, idSeed: `arch-sub-${epochIdx}-${step}` },
                ),
              "CHANNEL_UNAVAILABLE",
              `${stepLabel}-archived-sub`,
            );
          }
          assertThrowsDecisionCode(
            () =>
              decide(
                state,
                {
                  type: "AddMembers",
                  swarmId,
                  actor: "coordinator",
                  baseName: `archprobe${step}`,
                  profile: PROFILES[0],
                  brief: "archived channel probe",
                  workspaceMode: "inherit",
                  channels: [archivedCh],
                },
                { nowMs, idSeed: `arch-add-${epochIdx}-${step}` },
              ),
            "CHANNEL_UNAVAILABLE",
            `${stepLabel}-archived-add`,
          );
          // Mentioning @#archivedChannel on #main must produce zero mentions (no wakeups)
          const silentEvents = decide(
            state,
            {
              type: "PostMessage",
              swarmId,
              actor: "human",
              channel: "main",
              body: `Silent check @#${archivedCh}`,
            },
            { nowMs, idSeed: `arch-mention-${epochIdx}-${step}` },
          );
          const silentPost = silentEvents.find((e) => e.type === "BoardPosted");
          assert.ok(silentPost && silentPost.type === "BoardPosted");
          assert.deepEqual(
            silentPost.payload.post.mentions,
            [],
            `[${stepLabel}] Mentioning archived @#${archivedCh} must not wake any member`,
          );
          stats.archivedChannelRejected += 1;
          continue;
        }

        const channel =
          activeNonMainChannels.length > 0 && prng.chance(0.45)
            ? prng.pick(activeNonMainChannels)
            : prng.pick(activeChannels);
        const targets = living.filter((n) => n !== actor);

        let mentionToken = "";
        let expectedGroupBase: string | null = null;
        let expectedChannelWakeup: string | null = null;
        let expectScopedUnmentioned = false;

        if (groupBases.length > 0 && prng.chance(0.32)) {
          expectedGroupBase = prng.pick(groupBases);
          mentionToken = `@${expectedGroupBase}`;
        } else if (activeNonMainChannels.length > 0 && prng.chance(0.38)) {
          expectedChannelWakeup =
            channel !== "main" ? channel : prng.pick(activeNonMainChannels);
          mentionToken = `@#${expectedChannelWakeup}`;
        } else if (channel !== "main" && prng.chance(0.4)) {
          // Unmentioned post inside a scoped #channel to actively stress channel isolation
          mentionToken = "";
          expectScopedUnmentioned = true;
        } else if (targets.length > 0) {
          mentionToken =
            prng.chance(0.15) && (actor === "human" || actor === "coordinator")
              ? "@all"
              : `@${prng.pick(targets)}`;
        }

        const postedEvents = applyCommand(
          {
            type: "PostMessage",
            swarmId,
            actor,
            actorTurnId:
              actor !== "human" ? (swarm.members[actor]?.activeTurnId ?? undefined) : undefined,
            channel,
            body: `Sim msg ${step} ${mentionToken}`.trim(),
          },
          stepLabel,
        );
        const postedEv = postedEvents.find((e) => e.type === "BoardPosted");
        if (postedEv && postedEv.type === "BoardPosted") {
          const post = postedEv.payload.post;
          if (expectedGroupBase) {
            const expectedTargets = Object.values(swarm.members)
              .filter(
                (m) =>
                  m.state !== "killed" &&
                  m.name !== actor &&
                  isGroupMemberMatch(m.name, expectedGroupBase!),
              )
              .map((m) => m.name)
              .sort();
            assert.deepEqual(
              post.mentions.slice().sort(),
              expectedTargets,
              `[${stepLabel}] Group @${expectedGroupBase} mention resolution mismatch`,
            );
            stats.groupMentions += 1;
          }
          if (expectedChannelWakeup) {
            const expectedTargets = Object.values(swarm.members)
              .filter(
                (m) =>
                  m.state !== "killed" &&
                  m.name !== actor &&
                  (m.name === "coordinator" || m.channels.includes(expectedChannelWakeup!)),
              )
              .map((m) => m.name)
              .sort();
            assert.deepEqual(
              post.mentions.slice().sort(),
              expectedTargets,
              `[${stepLabel}] Channel @#${expectedChannelWakeup} wakeup resolution mismatch`,
            );
            stats.channelWakeups += 1;
          }
          if (channel !== "main") {
            stats.channelScopedPosts += 1;
            if (expectScopedUnmentioned) {
              const updatedSwarm = state.swarms[swarmId];
              for (const m of Object.values(updatedSwarm.members)) {
                if (m.state === "killed") continue;
                const visible = getMemberUnreadPosts(updatedSwarm, m.name).some(
                  (p) => p.seq === post.seq,
                );
                if (m.role === "coordinator" || m.channels.includes(channel)) {
                  if (m.boardCursor < post.seq) {
                    assert.equal(
                      visible,
                      true,
                      `[${stepLabel}] Subscribed member '${m.name}' should see #${channel} post #${post.seq}`,
                    );
                  }
                } else {
                  assert.equal(
                    visible,
                    false,
                    `[${stepLabel}] Unsubscribed member '${m.name}' leaked #${channel} post #${post.seq}`,
                  );
                }
              }
            }
          }
        }
      } else if (roll < 0.89) {
        const ch = prng.pick(CHANNELS);
        const existing = swarm.channels[ch];
        if (!existing) {
          applyCommand(
            {
              type: "ManageChannel",
              swarmId,
              actor: "coordinator",
              op: "create",
              channel: ch,
              topic: `Sim channel ${ch}`,
            },
            stepLabel,
          );
        } else if (!existing.archived) {
          const nonCoords = living.filter((n) => n !== "coordinator");
          if (nonCoords.length > 0 && prng.chance(0.72)) {
            const target = prng.pick(nonCoords);
            const subscribed = swarm.members[target].channels.includes(ch);
            applyCommand(
              {
                type: "ManageChannel",
                swarmId,
                actor: "coordinator",
                op: subscribed ? "unsubscribe" : "subscribe",
                channel: ch,
                memberName: target,
              },
              stepLabel,
            );
          } else if (prng.chance(0.35)) {
            applyCommand(
              {
                type: "ManageChannel",
                swarmId,
                actor: "coordinator",
                op: "archive",
                channel: ch,
              },
              stepLabel,
            );
          }
        }
      } else if (roll < 0.94) {
        const workers = living.filter((n) => n !== "coordinator");
        const killedMembers = getKilledMembers(swarm);
        const groupBases = getActiveGroupBases(swarm, 1);

        // Killed-name tombstone non-reuse & killed-actor rejection probes
        if (killedMembers.length > 0 && prng.chance(0.28)) {
          const killedName = prng.pick(killedMembers);
          assertThrowsDecisionCode(
            () =>
              decide(
                state,
                {
                  type: "AddMembers",
                  swarmId,
                  actor: "coordinator",
                  baseName: killedName,
                  profile: PROFILES[0],
                  brief: "attempt tombstone reuse",
                  workspaceMode: "inherit",
                  n: 1,
                },
                { nowMs, idSeed: `tombstone-single-${epochIdx}-${step}` },
              ),
            "MEMBER_ALREADY_EXISTS",
            `${stepLabel}-tombstone-single-${killedName}`,
          );
          const groupMatch = /^([a-z0-9][a-z0-9_-]*)-(\d+)$/.exec(killedName);
          if (groupMatch) {
            const base = groupMatch[1];
            const idx = Number.parseInt(groupMatch[2], 10);
            if (idx >= 1 && idx <= 31) {
              assertThrowsDecisionCode(
                () =>
                  decide(
                    state,
                    {
                      type: "AddMembers",
                      swarmId,
                      actor: "coordinator",
                      baseName: base,
                      profile: PROFILES[0],
                      brief: "attempt group tombstone collision",
                      workspaceMode: "inherit",
                      n: Math.max(2, idx),
                    },
                    { nowMs, idSeed: `tombstone-group-${epochIdx}-${step}` },
                  ),
                "MEMBER_ALREADY_EXISTS",
                `${stepLabel}-tombstone-group-${base}`,
              );
            }
          }
          assertThrowsDecisionCode(
            () =>
              decide(
                state,
                {
                  type: "PostMessage",
                  swarmId,
                  actor: killedName,
                  body: "ghost post from tombstone",
                },
                { nowMs, idSeed: `tombstone-post-${epochIdx}-${step}` },
              ),
            "ACTOR_KILLED",
            `${stepLabel}-tombstone-post-${killedName}`,
          );
          stats.tombstoneReuseRejected += 1;
        } else if (workers.length >= 2 && prng.chance(0.45)) {
          const attacker = prng.pick(workers);
          const unownedGroup = groupBases.find((base) => {
            const membersInGroup = Object.values(swarm.members).filter(
              (m) => m.state !== "killed" && isGroupMemberMatch(m.name, base),
            );
            return (
              membersInGroup.length > 0 &&
              membersInGroup.every((m) => m.parentName !== attacker)
            );
          });
          if (unownedGroup && prng.chance(0.4)) {
            assertThrowsDecisionCode(
              () =>
                decide(
                  state,
                  { type: "KillMember", swarmId, actor: attacker, targetName: unownedGroup },
                  { nowMs, idSeed: `illegal-group-${epochIdx}-${step}` },
                ),
              "FORBIDDEN_OWNERSHIP",
              `${stepLabel}-illegal-group-kill-${unownedGroup}`,
            );
            stats.illegalOwnershipRejected += 1;
          } else {
            const victim = workers.find(
              (w) => w !== attacker && swarm.members[w].parentName !== attacker,
            );
            if (victim) {
              assertThrowsDecisionCode(
                () =>
                  decide(
                    state,
                    { type: "KillMember", swarmId, actor: attacker, targetName: victim },
                    { nowMs, idSeed: `illegal-${epochIdx}-${step}` },
                  ),
                "FORBIDDEN_OWNERSHIP",
                `${stepLabel}-illegal-kill-${attacker}-${victim}`,
              );
              stats.illegalOwnershipRejected += 1;
            }
          }
        } else if (workers.length > 0 && prng.chance(0.22)) {
          assertThrowsDecisionCode(
            () =>
              decide(
                state,
                { type: "KillMember", swarmId, actor: "human", targetName: "coordinator" },
                { nowMs, idSeed: `illegal-coord-${epochIdx}-${step}` },
              ),
            "FORBIDDEN_ACTION",
            `${stepLabel}-illegal-kill-coord`,
          );
          stats.illegalOwnershipRejected += 1;
        } else if (groupBases.length > 0 && workers.length > 3 && prng.chance(0.55)) {
          const targetBase = prng.pick(groupBases);
          const groupMembers = Object.values(swarm.members).filter(
            (m) => m.state !== "killed" && isGroupMemberMatch(m.name, targetBase),
          );
          const expectedVictims = groupMembers.map((m) => m.name).sort();
          const sharedParent =
            groupMembers.length > 0 &&
            groupMembers.every((m) => m.parentName === groupMembers[0].parentName)
              ? groupMembers[0].parentName
              : undefined;
          const killActor =
            sharedParent &&
            sharedParent !== "human" &&
            sharedParent !== "coordinator" &&
            swarm.members[sharedParent]?.state !== "killed" &&
            prng.chance(0.5)
              ? sharedParent
              : "coordinator";
          const killEvents = applyCommand(
            {
              type: "KillMember",
              swarmId,
              actor: killActor,
              targetName: targetBase,
              reason: "sim group rotation",
            },
            `${stepLabel}-group-kill-${targetBase}`,
          );
          const killedNames = killEvents
            .filter((e): e is Extract<LedgerEvent, { type: "MemberKilled" }> => e.type === "MemberKilled")
            .map((e) => e.payload.memberName)
            .sort();
          assert.deepEqual(
            killedNames,
            expectedVictims,
            `[${stepLabel}] Group KillMember '${targetBase}' did not kill exact group members`,
          );
          stats.groupKills += 1;
        } else if (workers.length > 3) {
          const target = prng.pick(workers);
          applyCommand(
            {
              type: "KillMember",
              swarmId,
              actor: "coordinator",
              targetName: target,
              reason: "sim rotation",
            },
            stepLabel,
          );
        }
      } else if (roll < 0.98) {
        if (prng.chance(0.5)) {
          nowMs += 600;
        }
        applyCommand({ type: "CheckQuiescenceStall", swarmId }, stepLabel);
      } else {
        applyCommand(
          {
            type: "InjectExternalEvent",
            swarmId,
            source: "sim-webhook",
            summary: `External event at ${stepLabel}`,
            targetMember: prng.pick(living),
            attachments: [
              {
                id: `att-${epochIdx}-${step}`,
                label: "payload",
                filePath: `/virtual/data-${step}.md`,
                untrusted: true,
              },
            ],
          },
          stepLabel,
        );
      }

      if (replayCheckInterval > 0 && step % replayCheckInterval === 0) {
        assertCrashReplayEquivalence(state, ledger, stepLabel);
        stats.replayChecks += 1;
      }
    }

    // Complete one swarm at epoch end to exercise CompleteSwarm cleanly
    const lastSwarmId = swarmIds[swarmIds.length - 1];
    if (state.swarms[lastSwarmId]?.status !== "completed") {
      applyCommand(
        {
          type: "CompleteSwarm",
          swarmId: lastSwarmId,
          actor: "coordinator",
          summary: `Epoch ${epochIdx} completed`,
        },
        `e${epochIdx}-complete`,
      );
    }

    assertAllInvariants(state, nowMs, shadow, `e${epochIdx}-final`);
    assertCrashReplayEquivalence(state, ledger, `e${epochIdx}-final`);
    stats.replayChecks += 1;
    if (diskSnapshotChecks && ledger.length >= 2) {
      diskCheckCounter += 1;
      const corruptKind = CORRUPTION_KINDS[diskCheckCounter % CORRUPTION_KINDS.length];
      const res = assertDiskSnapshotReplayEquivalence({
        liveState: state,
        events: ledger,
        stepLabel: `e${epochIdx}-disk-final`,
        snapshotCutIndex: Math.max(1, Math.floor(ledger.length * 0.5)),
        corruptKind,
        nowMs,
      });
      stats.diskSnapshotChecks += 1;
      if (res.corruptedFallbackVerified) stats.corruptedSnapshotFallbacks += 1;
      if (res.midLeaseRecoveryVerified) stats.midLeaseCrashRecoveries += 1;
      assertDiskAutoSnapshotLifecycle({ seed: config.seed, epochIdx, nowMs });
    }
    totalEvents += ledger.length;
    finalHash.update(hashStoreState(state));
  }

  stats.totalEvents = totalEvents;
  stats.finalStateHash = finalHash.digest("hex");
  return stats;
}
