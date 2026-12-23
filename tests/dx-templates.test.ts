import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ProfileRegistry } from "../adapters/agents/registry.ts";
import { handleMcpMessage } from "../cli/mcp.ts";
import { SwarmHttpClient } from "../protocol/client.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("Phase 4 DX Templates, Local Installer & Release Metadata", () => {
  const expectedTemplates: Record<string, string[]> = {
    "codex-dsh-openclaw.json": ["codex", "dsh", "openclaw", "dsh-readonly"],
    "claude-codex-pi.json": ["claude", "pi", "codex"],
    "local-all.json": [
      "codex",
      "dsh",
      "dsh-readonly",
      "openclaw",
      "pi",
      "claude",
      "gemini-acp",
      "opencode-acp",
    ],
  };

  for (const [filename, expectedIds] of Object.entries(expectedTemplates)) {
    it(`loads examples/profiles/${filename} via ProfileRegistry.loadFromFile with valid adapters and failover chains`, () => {
      const filePath = path.join(ROOT, "examples", "profiles", filename);
      assert.ok(fs.existsSync(filePath), `expected template ${filePath} to exist`);

      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, { driver?: string; fallbackProfile?: string }>;
      const declaredIds = Object.keys(raw);
      for (const id of expectedIds) {
        assert.ok(declaredIds.includes(id), `expected profile '${id}' in ${filename}`);
      }

      const registry = new ProfileRegistry();
      registry.loadFromFile(filePath);

      for (const id of declaredIds) {
        const { profile, adapter } = registry.resolve(id);
        assert.equal(profile.id, id);
        assert.equal(profile.driver, raw[id].driver);
        assert.equal(adapter.driver, profile.driver);
        if (profile.fallbackProfile) {
          assert.notEqual(
            profile.fallbackProfile,
            id,
            `profile '${id}' in ${filename} must not set itself as fallbackProfile`,
          );
          const fallback = registry.resolve(profile.fallbackProfile);
          assert.ok(
            fallback.profile.id === profile.fallbackProfile,
            `fallbackProfile '${profile.fallbackProfile}' for '${id}' in ${filename} must resolve`,
          );
        }
      }
    });
  }

  it("scripts/install-local.sh refuses implicit global installs when --bin-dir is omitted", () => {
    const scriptPath = path.join(ROOT, "scripts", "install-local.sh");
    fs.accessSync(scriptPath, fs.constants.X_OK);

    const res = spawnSync(scriptPath, [], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.notEqual(res.status, 0, "expected non-zero exit when --bin-dir is omitted");
    assert.match(res.stderr, /--bin-dir/i);
  });

  it("scripts/install-local.sh --bin-dir <tmpDir> creates a working executable swarmloop symlink", () => {
    const scriptPath = path.join(ROOT, "scripts", "install-local.sh");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-install-test-"));
    const binDir = path.join(tmpDir, "bin");
    try {
      const installRes = spawnSync(scriptPath, ["--bin-dir", binDir], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(
        installRes.status,
        0,
        `install-local.sh failed: stdout=${installRes.stdout} stderr=${installRes.stderr}`,
      );
      assert.match(installRes.stdout, /swarmloop doctor/);
      assert.match(installRes.stdout, /swarmloop demo/);

      const linkPath = path.join(binDir, "swarmloop");
      const lstat = fs.lstatSync(linkPath);
      assert.ok(lstat.isSymbolicLink(), "expected swarmloop to be a symbolic link");
      const linkTarget = fs.readlinkSync(linkPath);
      assert.equal(
        fs.realpathSync(linkPath),
        fs.realpathSync(path.join(ROOT, "bin", "swarmloop.ts")),
        `symlink target '${linkTarget}' did not resolve to bin/swarmloop.ts`,
      );
      fs.accessSync(linkPath, fs.constants.X_OK);

      const helpRes = spawnSync(linkPath, ["--help"], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(
        helpRes.status,
        0,
        `symlinked swarmloop --help failed: stdout=${helpRes.stdout} stderr=${helpRes.stderr}`,
      );
      assert.match(helpRes.stdout, /swarmloop doctor/);
      assert.match(helpRes.stdout, /swarmloop logs/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports version 1.0.1 consistently across package.json, MCP serverInfo, and ACP clientInfo", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      version: string;
      dependencies?: Record<string, string>;
    };
    assert.equal(pkg.version, "1.0.1");
    assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);

    const initRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      { client: new SwarmHttpClient({ apiUrl: "http://127.0.0.1:7788" }) },
    );
    assert.ok(initRes && initRes.result);
    const serverInfo = (initRes.result as { serverInfo?: { name?: string; version?: string } }).serverInfo;
    assert.equal(serverInfo?.name, "swarmloop");
    assert.equal(serverInfo?.version, "1.0.1");

    const acpSource = fs.readFileSync(path.join(ROOT, "adapters", "agents", "acp.ts"), "utf8");
    assert.match(acpSource, /clientInfo:\s*\{\s*name:\s*"swarmloop",\s*version:\s*"1\.0\.1"\s*\}/);
  });
});
