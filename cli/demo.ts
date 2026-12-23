import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProfileRegistry } from "../adapters/agents/registry.ts";
import { registerScriptHandler } from "../adapters/agents/script.ts";
import { startKernelHttpServer } from "../kernel/http.ts";
import { explainWhy } from "../kernel/query.ts";
import { EventSourcedStore } from "../kernel/store.ts";
import { SwarmHttpClient } from "../protocol/client.ts";
import { renderDashboardHtml } from "../ui/dashboard.ts";
import { SwarmSupervisor } from "../worker/supervisor.ts";

function runGit(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function waitUntil(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Demo timed out after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, 40);
    };
    tick();
  });
}

export async function runDemo(): Promise<void> {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-demo-")));
  const repoDir = path.join(tmpRoot, "sample-repo");
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(repoDir, { recursive: true });

  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Swarmloop Demo"]);
  runGit(repoDir, ["config", "user.email", "demo@swarmloop.local"]);
  runGit(repoDir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Sample Service\n", "utf8");
  runGit(repoDir, ["add", "README.md"]);
  runGit(repoDir, ["commit", "-m", "chore: initial repo"]);

  const registry = new ProfileRegistry({
    "claude-sim": {
      id: "claude-sim",
      driver: "script",
      description: "Simulated Claude Coordinator",
      config: { handler: "demo-coordinator" },
    },
    "pi-sim": {
      id: "pi-sim",
      driver: "script",
      description: "Simulated Pi Coder",
      config: { handler: "demo-coder" },
    },
    "openclaw-sim": {
      id: "openclaw-sim",
      driver: "script",
      description: "Simulated OpenClaw Coder",
      config: { handler: "demo-coder" },
    },
    "codex-sim": {
      id: "codex-sim",
      driver: "script",
      description: "Simulated Codex Reviewer",
      config: { handler: "demo-reviewer" },
    },
  });

  const cleanups: Array<() => void> = [];
  let coordinatorTurn = 0;

  cleanups.push(
    registerScriptHandler("demo-coordinator", async (input) => {
      coordinatorTurn += 1;
      if (coordinatorTurn === 1) {
        return {
          text: [
            "Decomposing work across Pi (`coder-api`), OpenClaw (`coder-cli`), and Codex (`reviewer`).",
            "```swarmloop",
            JSON.stringify({
              add: [
                {
                  name: "reviewer",
                  profile: "codex-sim",
                  workspace: "inherit",
                  brief: "Wait for both @coder-api and @coder-cli to report commits, then audit and request human merge approval.",
                },
                {
                  name: "coder-api",
                  profile: "pi-sim",
                  workspace: "share",
                  brief: "Create src/api.ts in your isolated worktree, commit, and @reviewer.",
                },
                {
                  name: "coder-cli",
                  profile: "openclaw-sim",
                  workspace: "share",
                  brief: "Create src/cli.ts in your isolated worktree, commit, and @reviewer.",
                },
              ],
            }),
            "```",
          ].join("\n"),
          sessionRef: { profile: input.profile.id, sessionId: "demo-coord-sess-1" },
          usage: { inputTokens: 420, outputTokens: 160 },
        };
      }

      return {
        text: [
          "Human approved merge! Landing both worktree branches cleanly into main and closing swarm.",
          "```swarmloop",
          JSON.stringify({
            kill: [
              { name: "coder-api", merge: true, reason: "Merged API worktree branch" },
              { name: "coder-cli", merge: true, reason: "Merged CLI worktree branch" },
              { name: "reviewer", discard: true, reason: "Review completed" },
            ],
            complete: "Both Pi and OpenClaw worktree branches audited, approved by human, and merged into main.",
          }),
          "```",
        ].join("\n"),
        sessionRef: { profile: input.profile.id, sessionId: "demo-coord-sess-1" },
        usage: { inputTokens: 310, outputTokens: 140 },
      };
    }),
  );

  cleanups.push(
    registerScriptHandler("demo-coder", async (input) => {
      const targetFile = input.memberName === "coder-api" ? "src/api.ts" : "src/cli.ts";
      const fullPath = path.join(input.cwd, targetFile);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(
        fullPath,
        `export const moduleName = ${JSON.stringify(input.memberName)};\nexport const status = "ready";\n`,
        "utf8",
      );
      runGit(input.cwd, ["add", targetFile]);
      runGit(input.cwd, ["commit", "-m", `feat(${input.memberName}): add ${targetFile}`]);
      return {
        text: `Implemented and committed ${targetFile} in isolated git worktree (${input.cwd}). @reviewer please audit.`,
        sessionRef: { profile: input.profile.id, sessionId: `sess-${input.memberName}` },
        usage: { inputTokens: 280, outputTokens: 95 },
      };
    }),
  );

  let reviewerSawApi = false;
  let reviewerSawCli = false;
  let reviewerAsked = false;

  cleanups.push(
    registerScriptHandler("demo-reviewer", async (input) => {
      if (input.prompt.includes("committed src/api.ts")) reviewerSawApi = true;
      if (input.prompt.includes("committed src/cli.ts")) reviewerSawCli = true;

      if (input.prompt.includes("[Human Decision on")) {
        return {
          text: "Human approved merge. @coordinator please merge coder-api and coder-cli branches and complete the swarm.",
          sessionRef: { profile: input.profile.id, sessionId: "sess-reviewer" },
          usage: { inputTokens: 190, outputTokens: 70 },
        };
      }

      if (reviewerSawApi && reviewerSawCli && !reviewerAsked) {
        reviewerAsked = true;
        return {
          text: [
            "Audited both worktree branches (`coder-api` & `coder-cli`). No conflicts found; requesting human approval before merging into main.",
            "```swarmloop",
            JSON.stringify({
              ask: [
                {
                  key: "merge-approval",
                  title: "Approve & Merge Parallel Worktrees?",
                  text: "Pi (coder-api -> src/api.ts) and OpenClaw (coder-cli -> src/cli.ts) committed cleanly on isolated branches.",
                  options: ["Approve & Merge", "Hold for manual review"],
                },
              ],
            }),
            "```",
          ].join("\n"),
          sessionRef: { profile: input.profile.id, sessionId: "sess-reviewer" },
          usage: { inputTokens: 350, outputTokens: 120 },
        };
      }

      return {
        text: "Acknowledged first coder commit; waiting silently for the second coder before requesting merge.",
        sessionRef: { profile: input.profile.id, sessionId: "sess-reviewer" },
        usage: { inputTokens: 160, outputTokens: 50 },
      };
    }),
  );

  const store = new EventSourcedStore(stateDir);
  const server = await startKernelHttpServer({
    store,
    host: "127.0.0.1",
    port: 0,
    defaultCoordinatorProfile: "claude-sim",
    listProfiles: () => registry.list().map((p) => ({ id: p.id, driver: p.driver, description: p.description })),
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

    console.log("🚀 Swarmloop Cross-Architecture Live Demo");
    console.log(`   Temp Git repo : ${repoDir}`);
    console.log(`   Kernel API/UI : ${server.url}`);

    const { swarmId } = await client.createSwarm({
      swarmId: "swm-demo",
      title: "Cross-Architecture Parallel Feature Build",
      goal: "Build API module (Pi) and CLI module (OpenClaw) in parallel git worktrees, audit with Codex, get human approval, and merge to main.",
      rootWorkspace: repoDir,
      coordinatorProfile: "claude-sim",
    });

    await waitUntil(() => {
      const s = store.getState().swarms[swarmId];
      return Object.values(s.cards).some((c) => c.status === "open");
    });

    const pausedSwarm = store.getState().swarms[swarmId];
    const openCard = Object.values(pausedSwarm.cards).find((c) => c.status === "open")!;
    console.log(
      `\n📜 [Approval Card Opened] "${openCard.title}" by @${openCard.memberName} (member state=${pausedSwarm.members[openCard.memberName].state}, 0 idle tokens)`,
    );
    console.log(`   Simulating human decision -> "${openCard.options[0]}"`);

    await client.action(swarmId, {
      action: "answer",
      cardId: openCard.cardId,
      selectedOption: openCard.options[0],
      answeredBy: "human",
    });

    await waitUntil(() => store.getState().swarms[swarmId].status === "completed");

    const landedApi = fs.existsSync(path.join(repoDir, "src/api.ts"));
    const landedCli = fs.existsSync(path.join(repoDir, "src/cli.ts"));
    console.log(`\n✅ Swarm completed! Merged files verified on main: src/api.ts=${landedApi}, src/cli.ts=${landedCli}\n`);
    console.log(explainWhy(store.getState().swarms[swarmId], store.getEvents()));
  } finally {
    await supervisor.stop();
    await server.close();
    for (const c of cleanups) c();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
