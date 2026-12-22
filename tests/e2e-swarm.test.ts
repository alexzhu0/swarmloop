import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ProfileRegistry } from "../adapters/agents/registry.ts";
import { registerScriptHandler } from "../adapters/agents/script.ts";
import { startKernelHttpServer } from "../kernel/http.ts";
import { EventSourcedStore } from "../kernel/store.ts";
import { SwarmHttpClient } from "../protocol/client.ts";
import { renderDashboardHtml } from "../ui/dashboard.ts";
import { SwarmSupervisor } from "../worker/supervisor.ts";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out after ${timeoutMs}ms`));
        return;
      }
      setTimeout(check, 25);
    };
    check();
  });
}

describe("End-to-End Multi-Agent Swarm Lifecycle", () => {
  it("coordinates parallel git worktrees, mid-turn HTTP API calls (no double-post), human card pause/resume, and merge", async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-e2e-")));
    const repoDir = path.join(tmpRoot, "repo");
    const stateDir = path.join(tmpRoot, "state");
    fs.mkdirSync(repoDir, { recursive: true });

    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.name", "E2E Test"]);
    git(repoDir, ["config", "user.email", "e2e@example.com"]);
    git(repoDir, ["config", "commit.gpgsign", "false"]);
    fs.writeFileSync(path.join(repoDir, "index.ts"), "export const version = 1;\n", "utf8");
    git(repoDir, ["add", "index.ts"]);
    git(repoDir, ["commit", "-m", "initial commit"]);

    const registry = new ProfileRegistry({
      "coord-prof": {
        id: "coord-prof",
        driver: "script",
        description: "E2E Coordinator",
        config: { handler: "e2e-coord" },
      },
      "coder-prof": {
        id: "coder-prof",
        driver: "script",
        description: "E2E Coder",
        config: { handler: "e2e-coder" },
      },
      "review-prof": {
        id: "review-prof",
        driver: "script",
        description: "E2E Reviewer",
        config: { handler: "e2e-review" },
      },
    });

    const cleanups: Array<() => void> = [];
    let coordCalls = 0;
    let reviewerSaw1 = false;
    let reviewerSaw2 = false;
    let reviewerAsked = false;

    // Coordinator uses mid-turn authenticated SwarmHttpClient (like MCP / Pi Extension) AND prints stdout
    cleanups.push(
      registerScriptHandler("e2e-coord", async (input) => {
        coordCalls += 1;
        const turnClient = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });

        if (coordCalls === 1) {
          await turnClient.action(input.swarmId, {
            action: "add",
            name: "reviewer",
            profile: "review-prof",
            workspace: "inherit",
            brief: "Review @coder-1 and @coder-2 then ask human",
          });
          await turnClient.action(input.swarmId, {
            action: "add",
            name: "coder",
            profile: "coder-prof",
            workspace: "share",
            brief: "Write your module and @reviewer",
            tasks: ["mod-a", "mod-b"],
          });
          // Return noisy stdout; supervisor MUST NOT double-post because mid-turn actions happened!
          return { text: "Internal log that should not be double-posted." };
        }

        // Turn 2: merge both worktrees and complete
        await turnClient.action(input.swarmId, { action: "kill", name: "coder-1", merge: true });
        await turnClient.action(input.swarmId, { action: "kill", name: "coder-2", merge: true });
        await turnClient.action(input.swarmId, { action: "complete", summary: "All merged cleanly." });
        return { text: "Done." };
      }),
    );

    // Parallel worktree coders using plain stdout @mentions
    cleanups.push(
      registerScriptHandler("e2e-coder", async (input) => {
        const fname = `${input.memberName}.ts`;
        fs.writeFileSync(path.join(input.cwd, fname), `export const who = "${input.memberName}";\n`, "utf8");
        git(input.cwd, ["add", fname]);
        git(input.cwd, ["commit", "-m", `feat: ${fname}`]);
        return { text: `Committed ${fname}. @reviewer please audit.` };
      }),
    );

    // Reviewer uses trailing ```swarmloop``` receipt block to open human approval card
    cleanups.push(
      registerScriptHandler("e2e-review", async (input) => {
        if (input.prompt.includes("coder-1.ts")) reviewerSaw1 = true;
        if (input.prompt.includes("coder-2.ts")) reviewerSaw2 = true;

        if (input.prompt.includes("[Human Decision on")) {
          return { text: "Approved by human! @coordinator please merge and complete." };
        }
        if (reviewerSaw1 && reviewerSaw2 && !reviewerAsked) {
          reviewerAsked = true;
          return {
            text: [
              "Both coders committed cleanly.",
              "```swarmloop",
              JSON.stringify({
                ask: [
                  {
                    key: "merge-gate",
                    title: "Merge coder-1 & coder-2?",
                    text: "Both isolated worktrees are ready.",
                    options: ["Merge now", "Cancel"],
                  },
                ],
              }),
              "```",
            ].join("\n"),
          };
        }
        return { text: "Waiting for the other coder." };
      }),
    );

    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({
      store,
      host: "127.0.0.1",
      port: 0,
      defaultCoordinatorProfile: "coord-prof",
      listProfiles: () =>
        registry.list().map((p) => ({ id: p.id, driver: p.driver, description: p.description })),
      renderDashboard: renderDashboardHtml,
    });
    const supervisor = new SwarmSupervisor({
      store,
      registry,
      apiUrl: server.url,
      stallPollMs: 5000,
    });

    try {
      supervisor.start();
      const client = new SwarmHttpClient({ apiUrl: server.url });

      // Dashboard HTML responds 200
      const dashResp = await fetch(`${server.url}/`);
      assert.equal(dashResp.status, 200);
      assert.match(await dashResp.text(), /SWARMLOOP/);

      const { swarmId } = await client.createSwarm({
        swarmId: "swm-e2e",
        title: "E2E Swarm",
        goal: "Build mod-a and mod-b in parallel",
        rootWorkspace: repoDir,
        coordinatorProfile: "coord-prof",
      });

      // Wait until reviewer pauses at human card (blocked_on_human = 0 idle processes)
      await waitUntil(() => {
        const s = store.getState().swarms[swarmId];
        return Object.values(s.cards).some((c) => c.status === "open");
      });

      const pausedSwarm = store.getState().swarms[swarmId];
      assert.equal(pausedSwarm.members.reviewer.state, "blocked_on_human");

      // Confirm coordinator's internal stdout was NOT double-posted
      assert.equal(
        pausedSwarm.board.some((p) => p.body.includes("should not be double-posted")),
        false,
      );

      // Worker turn token cannot self-approve human card; human answers it
      const openCard = Object.values(pausedSwarm.cards).find((c) => c.status === "open")!;
      await client.action(swarmId, {
        action: "answer",
        cardId: openCard.cardId,
        selectedOption: "Merge now",
        answeredBy: "human",
      });

      // Wait for swarm completion
      await waitUntil(() => store.getState().swarms[swarmId].status === "completed");

      assert.equal(fs.existsSync(path.join(repoDir, "coder-1.ts")), true);
      assert.equal(fs.existsSync(path.join(repoDir, "coder-2.ts")), true);
      assert.equal(store.getState().swarms[swarmId].members["coder-1"].state, "killed");
      assert.equal(store.getState().swarms[swarmId].members["coder-2"].state, "killed");
    } finally {
      await supervisor.stop();
      await server.close();
      for (const c of cleanups) c();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
