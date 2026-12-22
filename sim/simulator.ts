import assert from "node:assert/strict";
import crypto from "node:crypto";
import { decide } from "../kernel/decide.ts";
import { replayLedger } from "../kernel/evolve.ts";
import { listReadyMembers } from "../kernel/query.ts";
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
  createShadowModel,
  observeEventsForShadow,
} from "./invariants.ts";
import { SeededPrng } from "./prng.ts";

export interface SimulationConfig {
  seed: number;
  steps: number;
  numSwarms?: number;
  epochSteps?: number;
  replayCheckInterval?: number;
  crashInterval?: number;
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
}

const PROFILES = ["prof-alpha", "prof-beta", "prof-gamma"] as const;
const CHANNELS = ["backend", "frontend", "ops", "qa"] as const;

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

export function runDeterministicSimulation(config: SimulationConfig): SimulationStats {
  const prng = new SeededPrng(config.seed);
  const numSwarms = config.numSwarms ?? 3;
  const epochSteps = config.epochSteps ?? 2_500;
  const crashInterval = config.crashInterval ?? 600;
  const replayCheckInterval = config.replayCheckInterval ?? 1_250;

  let totalEvents = 0;
  let nowMs = 1_700_000_000_000;
  let seqCounter = 0;
  let memberSerial = 0;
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

      // Periodic simulated daemon crash-restart: JSONL reload + orphan turn recovery
      if (crashInterval > 0 && step % crashInterval === 0) {
        stats.crashRestarts += 1;
        assertAllInvariants(state, nowMs, shadow, `${stepLabel}-pre-crash`);
        assertCrashReplayEquivalence(state, ledger, `${stepLabel}-pre-crash`);
        stats.replayChecks += 1;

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

      if (roll < 0.10 && living.length < 10) {
        const actor = prng.chance(0.75) ? "coordinator" : prng.pick(living);
        memberSerial += 1;
        const baseName = `w${memberSerial}`;
        const n = prng.chance(0.3) ? 2 : 1;
        const existingChannels = Object.values(swarm.channels)
          .filter((c) => !c.archived && c.name !== "main")
          .map((c) => c.name);
        const chosenChannels =
          existingChannels.length > 0 && prng.chance(0.4)
            ? [prng.pick(existingChannels)]
            : undefined;
        applyCommand(
          {
            type: "AddMembers",
            swarmId,
            actor,
            actorTurnId: swarm.members[actor]?.activeTurnId ?? undefined,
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
        const channel = prng.pick(activeChannels);
        const targets = living.filter((n) => n !== actor);
        const mentionToken =
          targets.length > 0
            ? prng.chance(0.15) && (actor === "human" || actor === "coordinator")
              ? "@all"
              : channel !== "main" && prng.chance(0.3)
                ? `@#${channel}`
                : `@${prng.pick(targets)}`
            : "";
        applyCommand(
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
          if (nonCoords.length > 0 && prng.chance(0.8)) {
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
          } else if (prng.chance(0.15)) {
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
        if (workers.length >= 2 && prng.chance(0.55)) {
          const attacker = prng.pick(workers);
          const victim = workers.find(
            (w) => w !== attacker && swarm.members[w].parentName !== attacker,
          );
          if (victim) {
            let threwOwnership = false;
            try {
              decide(
                state,
                { type: "KillMember", swarmId, actor: attacker, targetName: victim },
                { nowMs, idSeed: `illegal-${epochIdx}-${step}` },
              );
            } catch (err) {
              if (err instanceof KernelDecisionError && err.code === "FORBIDDEN_OWNERSHIP") {
                threwOwnership = true;
              } else {
                throw err;
              }
            }
            assert.equal(
              threwOwnership,
              true,
              `[${stepLabel}] Expected FORBIDDEN_OWNERSHIP when '${attacker}' tried to kill '${victim}'`,
            );
            stats.illegalOwnershipRejected += 1;
          }
        } else if (workers.length > 0 && prng.chance(0.25)) {
          let threwCoord = false;
          try {
            decide(
              state,
              { type: "KillMember", swarmId, actor: "human", targetName: "coordinator" },
              { nowMs, idSeed: `illegal-coord-${epochIdx}-${step}` },
            );
          } catch (err) {
            if (err instanceof KernelDecisionError && err.code === "FORBIDDEN_ACTION") {
              threwCoord = true;
            } else {
              throw err;
            }
          }
          assert.equal(threwCoord, true, `[${stepLabel}] Expected FORBIDDEN_ACTION killing coordinator`);
          stats.illegalOwnershipRejected += 1;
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
    totalEvents += ledger.length;
    finalHash.update(JSON.stringify(state));
  }

  stats.totalEvents = totalEvents;
  stats.finalStateHash = finalHash.digest("hex");
  return stats;
}
