import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  parseCardCallbackPayload,
  verifyWebhookSignature,
} from "../adapters/channels/webhook-callback.ts";
import { startKernelHttpServer, type KernelHttpOptions } from "../kernel/http.ts";
import { EventSourcedStore } from "../kernel/store.ts";
import type { ApprovalCard, LedgerEvent } from "../kernel/types.ts";

const WEBHOOK_SECRET = "whsec_test_secret_0123456789";
const cli = path.resolve(import.meta.dirname, "../bin/swarmloop.ts");

function hmacHex(rawBody: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function signBody(rawBody: string, secret = WEBHOOK_SECRET, prefix = true): string {
  const hex = hmacHex(rawBody, secret);
  return prefix ? `sha256=${hex}` : hex;
}

function makeTempStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-webhook-"));
}

interface SeedOptions {
  swarmId?: string;
  workerName?: string;
}

function seedSwarmWithWorker(
  store: EventSourcedStore,
  rootWorkspace: string,
  options: SeedOptions = {},
): { swarmId: string; workerName: string } {
  const swarmId = options.swarmId ?? "swm-webhook";
  const workerName = options.workerName ?? "worker";
  store.dispatch({
    type: "CreateSwarm",
    swarmId,
    title: "Webhook Callback Test",
    goal: "Verify signed human card callbacks",
    rootWorkspace,
    coordinatorProfile: "script",
  });
  store.dispatch({
    type: "AddMembers",
    swarmId,
    actor: "human",
    baseName: workerName,
    profile: "script",
    brief: "Worker waiting on human approval",
    workspaceMode: "inherit",
  });
  return { swarmId, workerName };
}

function openCard(
  store: EventSourcedStore,
  swarmId: string,
  actor: string,
  options: { key?: string; options?: string[] } = {},
): ApprovalCard {
  const events = store.dispatch({
    type: "AskHumanCard",
    swarmId,
    actor,
    key: options.key ?? "approval",
    title: "Approve deployment?",
    text: "Please choose an option.",
    options: options.options ?? ["Approve", "Reject"],
  });
  const cardEvent = events.find((e) => e.type === "CardAsked");
  assert.ok(cardEvent && cardEvent.type === "CardAsked");
  return cardEvent.payload.card;
}

async function postWebhook(
  apiUrl: string,
  rawBody: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${apiUrl}/v1/webhooks/cards`, {
    method: "POST",
    signal: AbortSignal.timeout(5000),
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: rawBody,
  });
  const parsed = (await response.json()) as Record<string, unknown>;
  return { status: response.status, body: parsed };
}

async function withServer(
  options: Omit<KernelHttpOptions, "host" | "port" | "store"> & { store?: EventSourcedStore },
  fn: (ctx: {
    server: Awaited<ReturnType<typeof startKernelHttpServer>>;
    store: EventSourcedStore;
    stateDir: string;
  }) => Promise<void>,
): Promise<void> {
  const stateDir = makeTempStateDir();
  const store = options.store ?? new EventSourcedStore(stateDir);
  const server = await startKernelHttpServer({
    ...options,
    store,
    host: "127.0.0.1",
    port: 0,
  });
  try {
    await fn({ server, store, stateDir });
  } finally {
    await server.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

describe("swarmloop up webhook configuration", () => {
  it("rejects a missing --webhook-secret value even with an environment secret", (t) => {
    const root = makeTempStateDir();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const result = spawnSync(process.execPath, [
      cli, "up", "--state-dir", root, "--port", "0", "--no-supervisor", "--webhook-secret",
    ], {
      env: { SWARMLOOP_WEBHOOK_SECRET: WEBHOOK_SECRET },
      encoding: "utf8", timeout: 5000, killSignal: "SIGKILL",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Missing value for --webhook-secret/);
    assert.ok(!result.stderr.includes(WEBHOOK_SECRET));
  });

  for (const useFlag of [false, true]) {
    const source = useFlag ? "--webhook-secret over the environment" : "SWARMLOOP_WEBHOOK_SECRET";
    it(`accepts signed card actions using ${source} without an outbound URL`, async (t) => {
      const root = makeTempStateDir();
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const store = new EventSourcedStore(root);
      const { swarmId, workerName } = seedSwarmWithWorker(store, root);
      const { cardId } = openCard(store, swarmId, workerName);
      const child = spawn(process.execPath, [
        cli, "up", "--state-dir", root, "--port", "0", "--no-supervisor", "--no-desktop",
        "--operator-token", "test-operator",
        ...(useFlag ? ["--webhook-secret", WEBHOOK_SECRET] : []),
      ], {
        env: { SWARMLOOP_WEBHOOK_SECRET: useFlag ? "overridden-secret" : WEBHOOK_SECRET },
        timeout: 10000, killSignal: "SIGKILL",
      });
      const closed = once(child, "close");
      const ready = Promise.withResolvers<string>();
      let stdout = "";
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
        const match = /running at (http:\/\/127\.0\.0\.1:\d+)\s/.exec(stdout);
        if (match) ready.resolve(match[1]);
      });
      try {
        const url = await Promise.race([ready.promise, closed.then(() => undefined)]);
        assert.ok(url, `CLI exited before startup: ${stderr}`);
        const body = JSON.stringify({
          action: { value: { swarmId, cardId, selectedOption: "Approve" } },
          operator: { open_id: "cli-operator" },
        });
        const send = (secret: string) => postWebhook(url, body, {
          "x-swarmloop-signature": signBody(body, secret),
        });
        assert.equal((await send("overridden-secret")).status, 401);
        const result = await send(WEBHOOK_SECRET);
        assert.equal(result.status, 200);
        const answer = (result.body.events as LedgerEvent[]).find((e) => e.type === "CardAnswered");
        assert.equal(answer?.payload.answeredBy, "cli-operator");
      } finally {
        child.kill("SIGTERM");
        await closed;
      }
      assert.ok(!stdout.includes(WEBHOOK_SECRET) && !stderr.includes(WEBHOOK_SECRET));
    });
  }
});

describe("webhook callback adapter", () => {
  it("verifyWebhookSignature accepts sha256= and raw case-insensitive hex, rejects malformed signatures safely", () => {
    const rawBody = JSON.stringify({
      swarmId: "swm-1",
      cardId: "card-1",
      selectedOption: "Approve",
    });
    const hex = hmacHex(rawBody, WEBHOOK_SECRET);

    assert.equal(verifyWebhookSignature(rawBody, `sha256=${hex}`, WEBHOOK_SECRET), true);
    assert.equal(verifyWebhookSignature(rawBody, hex, WEBHOOK_SECRET), true);
    assert.equal(verifyWebhookSignature(rawBody, `sha256=${hex.toUpperCase()}`, WEBHOOK_SECRET), true);
    assert.equal(verifyWebhookSignature(rawBody, `SHA256=${hex}`, WEBHOOK_SECRET), true);
    assert.equal(verifyWebhookSignature(rawBody, `  sha256=${hex}  `, WEBHOOK_SECRET), true);

    assert.equal(verifyWebhookSignature(rawBody, undefined, WEBHOOK_SECRET), false);
    assert.equal(verifyWebhookSignature(rawBody, "", WEBHOOK_SECRET), false);
    assert.equal(verifyWebhookSignature(rawBody, "sha256=", WEBHOOK_SECRET), false);
    assert.equal(verifyWebhookSignature(rawBody, `sha256=${hex.slice(0, 62)}`, WEBHOOK_SECRET), false);
    assert.equal(verifyWebhookSignature(rawBody, `sha256=${hex}00`, WEBHOOK_SECRET), false);
    assert.equal(verifyWebhookSignature(rawBody, "z".repeat(64), WEBHOOK_SECRET), false);
    assert.equal(verifyWebhookSignature(rawBody, "not-a-signature", WEBHOOK_SECRET), false);
    assert.equal(verifyWebhookSignature(rawBody, `sha256=${hex}`, "wrong-secret"), false);
    assert.equal(verifyWebhookSignature(`${rawBody} `, `sha256=${hex}`, WEBHOOK_SECRET), false);
    assert.equal(verifyWebhookSignature(rawBody, `sha256=${hex}`, ""), false);
    assert.doesNotThrow(() => verifyWebhookSignature(rawBody, "malformed", WEBHOOK_SECRET));
  });

  it("parseCardCallbackPayload parses generic JSON, Feishu action payloads, Slack interactive payloads, and form payloads", () => {
    const generic = parseCardCallbackPayload(
      JSON.stringify({
        swarmId: "swm-generic",
        cardId: "card-generic",
        selectedOption: "Approve",
        answeredBy: "alice@example.com",
        comment: "Ship it",
      }),
    );
    assert.deepEqual(generic, {
      swarmId: "swm-generic",
      cardId: "card-generic",
      selectedOption: "Approve",
      answeredBy: "alice@example.com",
      comment: "Ship it",
    });

    const minimal = parseCardCallbackPayload(
      JSON.stringify({ swarmId: "swm-min", cardId: "card-min", selectedOption: "Reject" }),
    );
    assert.deepEqual(minimal, {
      swarmId: "swm-min",
      cardId: "card-min",
      selectedOption: "Reject",
    });

    const feishuObject = parseCardCallbackPayload(
      JSON.stringify({
        action: {
          value: {
            swarmId: "swm-feishu",
            cardId: "card-feishu",
            selectedOption: "Approve",
            comment: "Feishu note",
          },
        },
        operator: { open_id: "ou_feishu_user" },
      }),
    );
    assert.deepEqual(feishuObject, {
      swarmId: "swm-feishu",
      cardId: "card-feishu",
      selectedOption: "Approve",
      answeredBy: "ou_feishu_user",
      comment: "Feishu note",
    });

    const feishuStringified = parseCardCallbackPayload(
      JSON.stringify({
        action: {
          value: JSON.stringify({
            swarmId: "swm-feishu-str",
            cardId: "card-feishu-str",
            selectedOption: "Reject",
          }),
        },
        operator: { open_id: "ou_feishu_string" },
      }),
    );
    assert.deepEqual(feishuStringified, {
      swarmId: "swm-feishu-str",
      cardId: "card-feishu-str",
      selectedOption: "Reject",
      answeredBy: "ou_feishu_string",
    });

    const slackPayload = {
      type: "block_actions",
      actions: [
        {
          action_id: "swarmloop_answer",
          value: JSON.stringify({
            swarmId: "swm-slack",
            cardId: "card-slack",
            selectedOption: "Approve",
            comment: "Slack note",
          }),
        },
      ],
      user: { id: "U123", name: "slack-name", username: "slack-user" },
    };
    const slackJson = parseCardCallbackPayload(JSON.stringify(slackPayload));
    assert.deepEqual(slackJson, {
      swarmId: "swm-slack",
      cardId: "card-slack",
      selectedOption: "Approve",
      answeredBy: "slack-user",
      comment: "Slack note",
    });

    const slackForm = parseCardCallbackPayload(
      `payload=${encodeURIComponent(JSON.stringify(slackPayload))}`,
      { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
    );
    assert.deepEqual(slackForm, slackJson);

    const slackNameFallback = parseCardCallbackPayload(
      JSON.stringify({
        actions: [
          {
            value: JSON.stringify({
              swarmId: "swm-slack-name",
              cardId: "card-slack-name",
              selectedOption: "Reject",
            }),
          },
        ],
        user: { id: "U999", name: "display-name" },
      }),
    );
    assert.equal(slackNameFallback.answeredBy, "display-name");

    const slackIdFallback = parseCardCallbackPayload(
      JSON.stringify({
        actions: [
          {
            value: JSON.stringify({
              swarmId: "swm-slack-id",
              cardId: "card-slack-id",
              selectedOption: "Reject",
            }),
          },
        ],
        user: { id: "U777" },
      }),
    );
    assert.equal(slackIdFallback.answeredBy, "U777");

    assert.throws(() => parseCardCallbackPayload("not json"));
    assert.throws(() => parseCardCallbackPayload("[]"));
    assert.throws(() =>
      parseCardCallbackPayload(JSON.stringify({ swarmId: "swm", cardId: "card" })),
    );
    assert.throws(() =>
      parseCardCallbackPayload(JSON.stringify({ action: { value: { swarmId: "swm" } } })),
    );
    assert.throws(() =>
      parseCardCallbackPayload(JSON.stringify({ actions: [{ value: "{" }], user: {} })),
    );
  });
});

describe("POST /v1/webhooks/cards", () => {
  it("returns 503 WEBHOOK_NOT_CONFIGURED when no webhookSecret is configured", async () => {
    await withServer({}, async ({ server, store, stateDir }) => {
      const { swarmId, workerName } = seedSwarmWithWorker(store, stateDir);
      const card = openCard(store, swarmId, workerName);
      const rawBody = JSON.stringify({
        swarmId,
        cardId: card.cardId,
        selectedOption: "Approve",
      });
      const res = await postWebhook(server.url, rawBody, {
        "x-swarmloop-signature": signBody(rawBody),
      });
      assert.equal(res.status, 503);
      assert.equal((res.body.error as { code: string }).code, "WEBHOOK_NOT_CONFIGURED");
    });
  });

  it("answers an open card from a signed callback and wakes a blocked worker", async () => {
    await withServer({ webhookSecret: WEBHOOK_SECRET }, async ({ server, store, stateDir }) => {
      const { swarmId, workerName } = seedSwarmWithWorker(store, stateDir);
      const card = openCard(store, swarmId, workerName);
      assert.equal(store.getState().swarms[swarmId].members[workerName].state, "blocked_on_human");

      const claimBefore = await fetch(`${server.url}/v1/jobs/claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ swarmId, memberName: workerName, workerId: "w-before" }),
      });
      const claimBeforeBody = (await claimBefore.json()) as { job: unknown };
      assert.equal(claimBeforeBody.job, null);

      const rawBody = JSON.stringify({
        swarmId,
        cardId: card.cardId,
        selectedOption: "Approve",
        answeredBy: "alice@example.com",
        comment: "Looks good",
      });
      const res = await postWebhook(server.url, rawBody, {
        "x-swarmloop-signature": signBody(rawBody),
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      const events = res.body.events as LedgerEvent[];
      assert.ok(events.some((e) => e.type === "CardAnswered"));
      assert.ok(events.some((e) => e.type === "BoardPosted"));

      const swarmAfter = store.getState().swarms[swarmId];
      assert.equal(swarmAfter.cards[card.cardId].status, "answered");
      assert.equal(swarmAfter.cards[card.cardId].selectedOption, "Approve");
      assert.equal(swarmAfter.cards[card.cardId].answeredBy, "alice@example.com");
      assert.equal(swarmAfter.members[workerName].state, "waiting");
      assert.ok(
        swarmAfter.board.some(
          (p) => p.kind === "card_answer" && p.body.includes("Looks good") && p.mentions.includes(workerName),
        ),
      );

      const claimAfter = await fetch(`${server.url}/v1/jobs/claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ swarmId, memberName: workerName, workerId: "w-after" }),
      });
      const claimAfterBody = (await claimAfter.json()) as {
        job: { memberName: string; swarmId: string; triggerPostSeqs: number[] } | null;
      };
      assert.ok(claimAfterBody.job);
      assert.equal(claimAfterBody.job.memberName, workerName);
      assert.equal(claimAfterBody.job.swarmId, swarmId);
      assert.ok(claimAfterBody.job.triggerPostSeqs.length >= 1);
    });
  });

  it("rejects missing, malformed, wrong-length, tampered, and wrongly-signed requests with 401 INVALID_SIGNATURE", async () => {
    await withServer(
      { webhookSecret: WEBHOOK_SECRET, parseWebhookCardCallback: parseCardCallbackPayload },
      async ({ server, store, stateDir }) => {
        const { swarmId, workerName } = seedSwarmWithWorker(store, stateDir);
        const card = openCard(store, swarmId, workerName);
        const rawBody = JSON.stringify({
          swarmId,
          cardId: card.cardId,
          selectedOption: "Approve",
        });

        const badRequests: Array<{ body: string; headers: Record<string, string> }> = [
          { body: rawBody, headers: {} },
          { body: rawBody, headers: { "x-swarmloop-signature": "sha256=deadbeef" } },
          { body: rawBody, headers: { "x-swarmloop-signature": "z".repeat(64) } },
          { body: rawBody, headers: { "x-swarmloop-signature": signBody(rawBody, WEBHOOK_SECRET, false).slice(0, 62) } },
          { body: rawBody, headers: { "x-swarmloop-signature": signBody(rawBody, "wrong-secret") } },
          { body: `${rawBody} `, headers: { "x-swarmloop-signature": signBody(rawBody) } },
          { body: "{not-json", headers: {} },
          { body: "{not-json", headers: { "x-hub-signature-256": "sha256=nothex" } },
        ];

        for (const bad of badRequests) {
          const res = await postWebhook(server.url, bad.body, bad.headers);
          assert.equal(res.status, 401, `expected 401 for headers=${JSON.stringify(bad.headers)}`);
          assert.equal((res.body.error as { code: string }).code, "INVALID_SIGNATURE");
        }

        const swarmAfter = store.getState().swarms[swarmId];
        assert.equal(swarmAfter.cards[card.cardId].status, "open");
        assert.equal(swarmAfter.members[workerName].state, "blocked_on_human");

        // x-hub-signature-256 with raw hex is also accepted.
        const ok = await postWebhook(server.url, rawBody, {
          "x-hub-signature-256": signBody(rawBody, WEBHOOK_SECRET, false).toUpperCase(),
        });
        assert.equal(ok.status, 200);
        assert.equal(store.getState().swarms[swarmId].cards[card.cardId].status, "answered");
      },
    );
  });

  it("accepts generic, Feishu, and Slack payloads through the configured parser hook", async () => {
    await withServer(
      { webhookSecret: WEBHOOK_SECRET, parseWebhookCardCallback: parseCardCallbackPayload },
      async ({ server, store, stateDir }) => {
        const { swarmId, workerName } = seedSwarmWithWorker(store, stateDir);

        // 1. Generic JSON
        const genericCard = openCard(store, swarmId, workerName, { key: "generic" });
        const genericBody = JSON.stringify({
          swarmId,
          cardId: genericCard.cardId,
          selectedOption: "Approve",
          answeredBy: "generic-human",
          comment: "Generic comment",
        });
        const genericRes = await postWebhook(server.url, genericBody, {
          "x-swarmloop-signature": signBody(genericBody),
        });
        assert.equal(genericRes.status, 200);
        assert.equal(store.getState().swarms[swarmId].cards[genericCard.cardId].answeredBy, "generic-human");

        // 2. Feishu card action with stringified action.value and operator open_id
        const feishuCard = openCard(store, swarmId, workerName, { key: "feishu" });
        const feishuBody = JSON.stringify({
          action: {
            value: JSON.stringify({
              swarmId,
              cardId: feishuCard.cardId,
              selectedOption: "Reject",
              comment: "Feishu comment",
            }),
          },
          operator: { open_id: "ou_operator_1" },
        });
        const feishuRes = await postWebhook(server.url, feishuBody, {
          "x-swarmloop-signature": signBody(feishuBody),
        });
        assert.equal(feishuRes.status, 200);
        const feishuAfter = store.getState().swarms[swarmId].cards[feishuCard.cardId];
        assert.equal(feishuAfter.status, "answered");
        assert.equal(feishuAfter.selectedOption, "Reject");
        assert.equal(feishuAfter.answeredBy, "ou_operator_1");

        // 3. Slack interactive JSON
        const slackCard = openCard(store, swarmId, workerName, { key: "slack" });
        const slackBody = JSON.stringify({
          type: "block_actions",
          actions: [
            {
              value: JSON.stringify({
                swarmId,
                cardId: slackCard.cardId,
                selectedOption: "Approve",
                comment: "Slack comment",
              }),
            },
          ],
          user: { id: "U1", username: "slack-operator" },
        });
        const slackRes = await postWebhook(server.url, slackBody, {
          "x-swarmloop-signature": signBody(slackBody),
        });
        assert.equal(slackRes.status, 200);
        assert.equal(store.getState().swarms[swarmId].cards[slackCard.cardId].answeredBy, "slack-operator");

        // 4. Slack interactive form-urlencoded payload
        const slackFormCard = openCard(store, swarmId, workerName, { key: "slack-form" });
        const slackFormInner = JSON.stringify({
          type: "block_actions",
          actions: [
            {
              value: JSON.stringify({
                swarmId,
                cardId: slackFormCard.cardId,
                selectedOption: "Approve",
              }),
            },
          ],
          user: { id: "U_FORM", name: "form-operator" },
        });
        const slackFormBody = `payload=${encodeURIComponent(slackFormInner)}`;
        const slackFormRes = await postWebhook(server.url, slackFormBody, {
          "content-type": "application/x-www-form-urlencoded",
          "x-swarmloop-signature": signBody(slackFormBody),
        });
        assert.equal(slackFormRes.status, 200);
        assert.equal(
          store.getState().swarms[swarmId].cards[slackFormCard.cardId].answeredBy,
          "form-operator",
        );
      },
    );
  });

  it("returns 404 for missing swarm/card, 409 for replay, and 400 for invalid payloads", async () => {
    await withServer(
      { webhookSecret: WEBHOOK_SECRET, parseWebhookCardCallback: parseCardCallbackPayload },
      async ({ server, store, stateDir }) => {
        const { swarmId, workerName } = seedSwarmWithWorker(store, stateDir);

        const missingSwarmBody = JSON.stringify({
          swarmId: "swm-does-not-exist",
          cardId: "card-1",
          selectedOption: "Approve",
        });
        const missingSwarmRes = await postWebhook(server.url, missingSwarmBody, {
          "x-swarmloop-signature": signBody(missingSwarmBody),
        });
        assert.equal(missingSwarmRes.status, 404);
        assert.equal((missingSwarmRes.body.error as { code: string }).code, "SWARM_NOT_FOUND");

        const missingCardBody = JSON.stringify({
          swarmId,
          cardId: "card-does-not-exist",
          selectedOption: "Approve",
        });
        const missingCardRes = await postWebhook(server.url, missingCardBody, {
          "x-swarmloop-signature": signBody(missingCardBody),
        });
        assert.equal(missingCardRes.status, 404);
        assert.equal((missingCardRes.body.error as { code: string }).code, "CARD_NOT_FOUND");

        const card = openCard(store, swarmId, workerName);
        const validBody = JSON.stringify({
          swarmId,
          cardId: card.cardId,
          selectedOption: "Approve",
        });
        const first = await postWebhook(server.url, validBody, {
          "x-swarmloop-signature": signBody(validBody),
        });
        assert.equal(first.status, 200);
        const replay = await postWebhook(server.url, validBody, {
          "x-swarmloop-signature": signBody(validBody),
        });
        assert.equal(replay.status, 409);
        assert.equal((replay.body.error as { code: string }).code, "CARD_ALREADY_CLOSED");

        const invalidPayloadBody = JSON.stringify({ swarmId, cardId: card.cardId });
        const invalidPayloadRes = await postWebhook(server.url, invalidPayloadBody, {
          "x-swarmloop-signature": signBody(invalidPayloadBody),
        });
        assert.equal(invalidPayloadRes.status, 400);

        const invalidJsonBody = "{not valid json";
        const invalidJsonRes = await postWebhook(server.url, invalidJsonBody, {
          "x-swarmloop-signature": signBody(invalidJsonBody),
        });
        assert.equal(invalidJsonRes.status, 400);
      },
    );
  });

  it("supports the generic JSON fallback when no parser hook is provided and enforces the 2 MB body limit", async () => {
    await withServer(
      { webhookSecret: WEBHOOK_SECRET },
      async ({ server, store, stateDir }) => {
        const { swarmId, workerName } = seedSwarmWithWorker(store, stateDir);
        const card = openCard(store, swarmId, workerName);
        const body = JSON.stringify({
          swarmId,
          cardId: card.cardId,
          selectedOption: "Approve",
          answeredBy: "fallback-human",
        });
        const res = await postWebhook(server.url, body, {
          "x-swarmloop-signature": signBody(body),
        });
        assert.equal(res.status, 200);
        assert.equal(store.getState().swarms[swarmId].cards[card.cardId].answeredBy, "fallback-human");

        // Generic fallback does not understand vendor-specific payload shapes.
        const card2 = openCard(store, swarmId, workerName, { key: "fallback-vendor" });
        const vendorBody = JSON.stringify({
          action: {
            value: { swarmId, cardId: card2.cardId, selectedOption: "Approve" },
          },
          operator: { open_id: "ou_1" },
        });
        const vendorRes = await postWebhook(server.url, vendorBody, {
          "x-swarmloop-signature": signBody(vendorBody),
        });
        assert.equal(vendorRes.status, 400);
        assert.equal(store.getState().swarms[swarmId].cards[card2.cardId].status, "open");

        const oversizedBody = JSON.stringify({
          swarmId,
          cardId: card2.cardId,
          selectedOption: "Approve",
          comment: "x".repeat(2 * 1024 * 1024 + 32),
        });
        assert.ok(Buffer.byteLength(oversizedBody, "utf8") > 2 * 1024 * 1024);
        const oversizedRes = await postWebhook(server.url, oversizedBody, {
          "x-swarmloop-signature": signBody(oversizedBody),
        });
        assert.equal(oversizedRes.status, 400);
      },
    );
  });

  it("uses independent signature auth on operator-protected servers", async () => {
    const operatorToken = "op-secret-webhook-token-0123456789";
    await withServer(
      {
        webhookSecret: WEBHOOK_SECRET,
        operatorToken,
        parseWebhookCardCallback: parseCardCallbackPayload,
      },
      async ({ server, store, stateDir }) => {
        const { swarmId, workerName } = seedSwarmWithWorker(store, stateDir);
        const card = openCard(store, swarmId, workerName);
        const body = JSON.stringify({
          swarmId,
          cardId: card.cardId,
          selectedOption: "Approve",
        });

        // Operator-protected endpoints still require operator auth.
        const stateRes = await fetch(`${server.url}/v1/state`);
        assert.equal(stateRes.status, 401);

        // Webhook without Authorization is rejected with INVALID_SIGNATURE.
        const unsigned = await postWebhook(server.url, body);
        assert.equal(unsigned.status, 401);
        assert.equal((unsigned.body.error as { code: string }).code, "INVALID_SIGNATURE");

        // Webhook with valid HMAC signature works without any operator bearer token.
        const signed = await postWebhook(server.url, body, {
          "x-swarmloop-signature": signBody(body),
        });
        assert.equal(signed.status, 200);
        assert.equal(store.getState().swarms[swarmId].cards[card.cardId].status, "answered");
      },
    );
  });
});
