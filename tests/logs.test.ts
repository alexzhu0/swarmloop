import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { formatLedgerEvent, formatLogHistory, readSseFrames, runLogsCommand } from "../cli/logs.ts";
import { startKernelHttpServer } from "../kernel/http.ts";
import { EventSourcedStore } from "../kernel/store.ts";
import type { KernelCommand } from "../kernel/types.ts";
import { SwarmHttpClient } from "../protocol/client.ts";

const swarmId = "swm-logs";
const operatorToken = "logs-test-operator";
const cli = path.resolve(import.meta.dirname, "../bin/swarmloop.ts");
const exec = promisify(execFile);

function logsCli(args: string[], env: NodeJS.ProcessEnv = {}) {
  return exec(process.execPath, [cli, "logs", ...args], { env, timeout: 10000, killSignal: "SIGKILL" });
}

async function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-logs-"));
  const store = new EventSourcedStore(root);
  const server = await startKernelHttpServer({ store, port: 0, operatorToken });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const apiUrl = server.url;
  const client = new SwarmHttpClient({ apiUrl, operatorToken });
  await client.createSwarm({ swarmId, title: "Logs", goal: "Test log history", rootWorkspace: root });
  const output: string[] = [];
  const options = { swarmId, apiUrl, operatorToken, write: (line: string) => output.push(line) };
  return { store, server, client, options, output, root };
}

describe("swarmloop logs", () => {
  it("CLI dumps authenticated history using environment defaults or overriding flags", async (t) => {
    const { store, server } = await setup(t);
    store.dispatch({ type: "PostMessage", swarmId, actor: "human", body: "latest entry" });
    const args = ["--swarm", swarmId, "--lines", "1", "--no-follow"];
    const env = { SWARMLOOP_API_URL: server.url, SWARMLOOP_OPERATOR_TOKEN: operatorToken };
    const { stdout } = await logsCli(args, env);
    assert.match(stdout, /^[^\n]*@human latest entry\n$/);
    const explicit = await logsCli([...args, "--api", server.url, "--operator-token", operatorToken], {
      SWARMLOOP_API_URL: "invalid",
      SWARMLOOP_OPERATOR_TOKEN: "wrong",
    });
    assert.equal(explicit.stdout, stdout);
    await assert.rejects(logsCli([...args, "--operator-token", "wrong"], env), { code: 1, stderr: /401/ });
  });

  it("CLI rejects missing values, invalid limits and conflicting follow flags", async () => {
    for (const [args, message] of [
      [[], /--swarm/],
      [["--swarm", swarmId, "--lines"], /--lines/],
      [["--swarm", swarmId, "--lines", "2x"], /--lines/],
      [["--swarm", swarmId, "--operator-token"], /--operator-token/],
      [["--swarm", swarmId, "--api"], /--api/],
      [["--swarm", swarmId, "--follow", "--no-follow"], /--follow/],
    ] as const) {
      await assert.rejects(logsCli([...args], { SWARMLOOP_API_URL: "invalid" }), { code: 1, stderr: message });
    }
  });

  for (const follow of [[], ["--follow"]]) {
    it(`CLI follows ${follow[0] ?? "by default"} and exits cleanly on SIGINT`, async (t) => {
      const { store, server } = await setup(t);
      server.server.on("request", (req) => {
        if (req.url === "/v1/events/stream") {
          store.dispatch({ type: "PostMessage", swarmId, actor: "human", body: "live CLI post" });
        }
      });
      const result = logsCli(["--swarm", swarmId, "--lines", "0", ...follow], {
        SWARMLOOP_API_URL: server.url,
        SWARMLOOP_OPERATOR_TOKEN: operatorToken,
      });
      let output = "";
      result.child.stdout!.setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
        if (output.includes("live CLI post\n") && !result.child.killed) result.child.kill("SIGINT");
      });
      const { stdout } = await result;
      assert.match(stdout, /^[^\n]*@human live CLI post\n$/);
    });
  }

  it("limits history to the last N events (default 20) and never subscribes with --no-follow", async (t) => {
    const { store, server, options, output } = await setup(t);
    const requests: string[] = [];
    server.server.on("request", (req) => requests.push(req.url!));
    for (let i = 1; i <= 25; i++) {
      store.dispatch({ type: "PostMessage", swarmId, actor: "human", body: `entry ${i}` });
    }
    await runLogsCommand({ ...options, follow: false, lines: "2" });
    assert.equal(output.length, 2);
    assert.match(output[0], /@human entry 24$/);
    assert.match(output[1], /@human entry 25$/);

    output.length = 0;
    await runLogsCommand({ ...options, follow: false });
    assert.equal(output.length, 20);
    assert.match(output[0], /entry 6$/);
    assert.match(output[19], /entry 25$/);

    output.length = 0;
    await runLogsCommand({ ...options, follow: false, lines: 0 });
    assert.deepEqual(output, []);
    assert.deepEqual(requests, Array(3).fill(`/v1/swarms/${swarmId}`));
  });

  it("validates --lines before opening a connection", async () => {
    for (const lines of ["", "-1", "2.1", "1abc", Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(runLogsCommand({ swarmId, lines }), /--lines/);
    }
  });

  it("rejects bad credentials and accepts the environment token, with explicit token taking precedence", async (t) => {
    const { options, output } = await setup(t);
    const old = process.env.SWARMLOOP_OPERATOR_TOKEN;
    const listeners = process.listenerCount("SIGINT");
    try {
      process.env.SWARMLOOP_OPERATOR_TOKEN = operatorToken;
      await assert.rejects(runLogsCommand({ ...options, follow: false, operatorToken: "wrong" }), /401/);
      assert.deepEqual(output, []);
      await runLogsCommand({ ...options, operatorToken: undefined, follow: false });
      assert.match(output[0], /Test log history/);
      assert.equal(process.listenerCount("SIGINT"), listeners);
    } finally {
      if (old === undefined) delete process.env.SWARMLOOP_OPERATOR_TOKEN;
      else process.env.SWARMLOOP_OPERATOR_TOKEN = old;
    }
  });

  it("follows authenticated board and turn streams for just one swarm and closes on abort", { timeout: 10000 }, async (t) => {
    const { store, server, client, options, output, root } = await setup(t);
    const other = "swm-other";
    await client.createSwarm({ swarmId: other, title: "Other", goal: "unrelated", rootWorkspace: root });
    const { job: otherJob } = await client.claimJob({ swarmId: other });
    assert.ok(otherJob);
    const requests: [string, string | undefined][] = [];
    const subscribed = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    server.server.on("request", (req, res) => {
      if (req.method !== "GET") return;
      requests.push([req.url!, req.headers.authorization]);
      if (req.url === "/v1/events/stream") {
        res.once("close", () => closed.resolve());
        subscribed.resolve();
      }
    });

    const listeners = process.listenerCount("SIGINT");
    const stop = new AbortController();
    const timeout = AbortSignal.timeout(5000);
    const tail = runLogsCommand({
      ...options,
      signal: AbortSignal.any([stop.signal, timeout]),
      write(line) {
        output.push(line);
        if (output.length === 1) {
          // Force a change between the initial GET and the SSE snapshot.
          store.dispatch({ type: "PostMessage", swarmId, actor: "human", body: "during setup" });
        }
        if (line.includes("live chunk")) stop.abort();
      },
    });
    try {
      await Promise.race([subscribed.promise, tail]);
      assert.deepEqual(requests, [
        [`/v1/swarms/${swarmId}`, `Bearer ${operatorToken}`],
        ["/v1/events/stream", `Bearer ${operatorToken}`],
      ]);
      store.dispatch({ type: "PostMessage", swarmId: other, actor: "human", body: "unrelated post" });
      await client.streamJob(otherJob.jobId, { text: "unrelated stream" });
      store.dispatch({ type: "PostMessage", swarmId, actor: "human", body: "live board post" });
      const { job } = await client.claimJob({ swarmId });
      assert.ok(job);
      await client.streamJob(job.jobId, { kind: "tool", phase: "read", text: "live chunk" });
      await tail;
      assert.equal(stop.signal.aborted, true, "timed out awaiting live output");
      assert.equal(output.length, 5);
      assert.match(output[0], /Test log history/);
      assert.match(output[1], /during setup/);
      assert.match(output[2], /live board post/);
      assert.match(output[3], /claimed\] @coordinator/);
      assert.match(output[4], /tool read\] @coordinator live chunk/);
      assert.equal(process.listenerCount("SIGINT"), listeners);
      await closed.promise;
    } finally {
      stop.abort();
      await tail;
    }
  });

  it("formats turn and card transitions consistently in history and live batches", async (t) => {
    const { store } = await setup(t);
    let nowMs = store.getState().swarms[swarmId].createdAtMs;
    const dispatch = (command: KernelCommand) => store.dispatch(command, { nowMs: ++nowMs });
    const events = dispatch({ type: "ClaimNextTurn", swarmId, turnTokenHash: "private" });
    const memberName = "coordinator";
    const turnId = store.getState().swarms[swarmId].members[memberName].activeTurnId!;
    events.push(...dispatch({
      type: "AskHumanCard", swarmId, actor: memberName, key: "ship", title: "Ship?",
      text: "Choose", options: ["yes", "no"],
    }));
    const [cardId] = Object.keys(store.getState().swarms[swarmId].cards);
    events.push(...dispatch({ type: "CompleteTurn", swarmId, memberName, turnId, summary: "ready" }));
    events.push(...dispatch({ type: "AnswerHumanCard", swarmId, cardId, answeredBy: "Lee", selectedOption: "yes" }));
    events.push(...dispatch({ type: "ClaimNextTurn", swarmId, turnTokenHash: "private" }));
    events.push(...dispatch({
      type: "FailTurn", swarmId, memberName,
      turnId: store.getState().swarms[swarmId].members[memberName].activeTurnId!,
      error: "\x1b[31mworker\nfailed\x1b[0m",
    }));
    const live = events.map(formatLedgerEvent);
    const history = formatLogHistory(store.getState().swarms[swarmId]);
    assert.deepEqual(history.slice(1), live);
    const text = live.join(" ");
    assert.match(text, /completed\] @coordinator ready/);
    assert.match(text, /asked\] @coordinator Ship\?/);
    assert.match(text, /answered\] @Lee yes/);
    assert.match(text, /failed\] @coordinator worker failed/);
    assert.doesNotMatch(text, /private|\x1b|\n/);
  });

  it("decodes split UTF-8, CRLF, multiple data lines, comments and coalesced frames", async () => {
    async function* chunks() {
      for (const byte of Buffer.from(": ping\r\n\r\nevent: ledger\r\ndata: [\"✓\",\r\ndata: 1]\r\n\r\n")) {
        yield Uint8Array.of(byte);
      }
      yield Buffer.from("event:turn_stream\ndata:{}\n\nevent: ledger\ndata: []\n\ndata: unfinished");
    }
    const frames = [];
    for await (const frame of readSseFrames(chunks())) frames.push(frame);
    assert.deepEqual(frames, [
      { event: "ledger", data: "[\"✓\",\n1]" },
      { event: "turn_stream", data: "{}" },
      { event: "ledger", data: "[]" },
    ]);
  });
});
