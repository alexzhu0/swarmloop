import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveToolProgram } from "../adapters/agents/types.ts";
import { resolveTscToolchain, type TscResolutionSource } from "../scripts/typecheck.ts";
import { detectSandboxBackend, type SandboxBackend } from "../workspace/sandbox.ts";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface DoctorNodeCheck {
  ok: boolean;
  version: string;
  major: number;
  requiredMajor: number;
  nativeTypeStripping: boolean;
}

export interface DoctorGitCheck {
  ok: boolean;
  path: string | null;
  version: string | null;
  worktreeAvailable: boolean;
}

export interface DoctorSandboxCheck {
  ok: boolean;
  platform: NodeJS.Platform;
  backend: SandboxBackend;
  binaryPath: string | null;
  smokeTestPassed: boolean;
  detail: string;
}

export interface DoctorTscCheck {
  ok: boolean;
  path: string | null;
  version: string | null;
  source: TscResolutionSource;
  typeRoots: string | null;
}

export interface DoctorAgentCliCheck {
  name: string;
  status: "ready" | "missing";
  path: string | null;
  version: string | null;
}

export interface DoctorReport {
  ok: boolean;
  node: DoctorNodeCheck;
  git: DoctorGitCheck;
  sandbox: DoctorSandboxCheck;
  tsc: DoctorTscCheck;
  agentClis: DoctorAgentCliCheck[];
}

const REGISTERED_AGENT_CLIS = ["codex", "dsh", "openclaw", "pi", "claude", "gemini"] as const;

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutableOnPath(binaryName: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function readCommandVersion(binPath: string, args: string[] = ["--version"]): string | null {
  try {
    const res = spawnSync(binPath, args, {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const text = (res.stdout || res.stderr || "").trim();
    if (!text) return null;
    const firstLine = text.split(/\r?\n/).find((line) => line.trim().length > 0);
    return firstLine ? firstLine.trim() : null;
  } catch {
    return null;
  }
}

function checkNode(): DoctorNodeCheck {
  const version = process.version;
  const majorMatch = /^v?(\d+)/.exec(version);
  const major = majorMatch ? Number.parseInt(majorMatch[1], 10) : 0;
  const features = process.features as unknown as Record<string, unknown>;
  const nativeTypeStripping = Boolean(features.typescript) || major >= 24;
  return {
    ok: major >= 24 && nativeTypeStripping,
    version,
    major,
    requiredMajor: 24,
    nativeTypeStripping,
  };
}

function checkGit(pathEnv: string): DoctorGitCheck {
  const gitPath = findExecutableOnPath(process.platform === "win32" ? "git.exe" : "git", pathEnv);
  if (!gitPath) {
    return { ok: false, path: null, version: null, worktreeAvailable: false };
  }
  const version = readCommandVersion(gitPath, ["--version"]);
  let worktreeAvailable = false;
  try {
    const wtRes = spawnSync(gitPath, ["worktree", "-h"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const combined = `${wtRes.stdout ?? ""}\n${wtRes.stderr ?? ""}`;
    worktreeAvailable = /usage:\s*git worktree/i.test(combined);
  } catch {
    worktreeAvailable = false;
  }
  return {
    ok: Boolean(version) && worktreeAvailable,
    path: gitPath,
    version,
    worktreeAvailable,
  };
}

function checkSandbox(pathEnv: string): DoctorSandboxCheck {
  const platform = process.platform;
  const detected = detectSandboxBackend({ platform, pathEnv });
  if (detected.backend === "none" || !detected.binaryPath) {
    return {
      ok: false,
      platform,
      backend: detected.backend,
      binaryPath: null,
      smokeTestPassed: false,
      detail: detected.reason ?? "No OS sandbox backend available",
    };
  }

  if (detected.backend === "macos-seatbelt") {
    try {
      const smoke = spawnSync(
        detected.binaryPath,
        ["-p", "(version 1)(allow default)", "--", "/usr/bin/true"],
        {
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const passed = smoke.status === 0;
      return {
        ok: passed,
        platform,
        backend: detected.backend,
        binaryPath: detected.binaryPath,
        smokeTestPassed: passed,
        detail: passed
          ? "macOS Seatbelt sandbox-exec smoke test passed"
          : `sandbox-exec smoke test failed (exit ${String(smoke.status)}): ${(smoke.stderr || "").trim()}`.trim(),
      };
    } catch (err) {
      return {
        ok: false,
        platform,
        backend: detected.backend,
        binaryPath: detected.binaryPath,
        smokeTestPassed: false,
        detail: `sandbox-exec error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Linux bubblewrap
  const bwrapVersion = readCommandVersion(detected.binaryPath, ["--version"]);
  let smokeTestPassed = false;
  let detail = bwrapVersion ? `bubblewrap (${bwrapVersion})` : "bubblewrap found";
  try {
    const smoke = spawnSync(
      detected.binaryPath,
      ["--ro-bind", "/", "/", "--", "/bin/true"],
      {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    smokeTestPassed = smoke.status === 0;
    detail = smokeTestPassed
      ? `${detail} — smoke test passed`
      : `${detail} — binary present (namespace smoke exit ${String(smoke.status)})`;
  } catch {
    smokeTestPassed = false;
  }
  return {
    ok: true,
    platform,
    backend: detected.backend,
    binaryPath: detected.binaryPath,
    smokeTestPassed,
    detail,
  };
}

function checkTsc(repoRoot: string, pathEnv: string): DoctorTscCheck {
  const resolution = resolveTscToolchain({ repoRoot, pathEnv });
  if (!resolution.found || !resolution.tscPath) {
    return {
      ok: false,
      path: null,
      version: null,
      source: resolution.source,
      typeRoots: resolution.typeRoots,
    };
  }
  const version = readCommandVersion(resolution.tscPath, ["--version"]);
  return {
    ok: Boolean(version),
    path: resolution.tscPath,
    version,
    source: resolution.source,
    typeRoots: resolution.typeRoots,
  };
}

function resolveAgentCliPath(cliName: string, repoRoot: string, pathEnv: string): string | null {
  const onPath = findExecutableOnPath(cliName, pathEnv);
  if (onPath) return onPath;

  const home = os.homedir();
  const candidates = [
    path.resolve(repoRoot, "../.tools/node_modules/.bin", cliName),
    path.resolve(repoRoot, ".tools/node_modules/.bin", cliName),
    path.join(home, ".local", "bin", cliName),
    path.join(home, ".local", "node", "bin", cliName),
  ];
  const resolved = resolveToolProgram(cliName, undefined, {
    pathEnv,
    fallbackPaths: candidates,
  });
  if (resolved !== cliName && isExecutableFile(resolved)) {
    return resolved;
  }
  for (const cand of candidates) {
    if (isExecutableFile(cand)) return cand;
  }
  return null;
}

function checkAgentClis(repoRoot: string, pathEnv: string): DoctorAgentCliCheck[] {
  return REGISTERED_AGENT_CLIS.map((name) => {
    const binPath = resolveAgentCliPath(name, repoRoot, pathEnv);
    if (!binPath) {
      return { name, status: "missing", path: null, version: null };
    }
    const version = readCommandVersion(binPath, ["--version"]);
    return {
      name,
      status: "ready",
      path: binPath,
      version,
    };
  });
}

export function runDoctor(options?: { repoRoot?: string; pathEnv?: string }): DoctorReport {
  const repoRoot = path.resolve(options?.repoRoot ?? DEFAULT_REPO_ROOT);
  const pathEnv = options?.pathEnv ?? process.env.PATH ?? "";

  const node = checkNode();
  const git = checkGit(pathEnv);
  const sandbox = checkSandbox(pathEnv);
  const tsc = checkTsc(repoRoot, pathEnv);
  const agentClis = checkAgentClis(repoRoot, pathEnv);

  return {
    ok: node.ok && git.ok,
    node,
    git,
    sandbox,
    tsc,
    agentClis,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const mark = (ok: boolean) => (ok ? "PASS" : "WARN");
  const lines: string[] = [
    "Swarmloop Doctor",
    "================",
    `[${report.node.ok ? "PASS" : "FAIL"}] Node.js  : ${report.node.version} (required >=${report.node.requiredMajor}, native TS strip=${report.node.nativeTypeStripping})`,
    `[${report.git.ok ? "PASS" : "FAIL"}] Git      : ${report.git.version ?? "missing"} (worktree=${report.git.worktreeAvailable}${report.git.path ? `, path=${report.git.path}` : ""})`,
    `[${mark(report.sandbox.ok)}] Sandbox  : ${report.sandbox.backend} (${report.sandbox.detail})`,
    `[${mark(report.tsc.ok)}] TypeScript: ${report.tsc.version ?? "missing"}${report.tsc.path ? ` (${report.tsc.path}, source=${report.tsc.source})` : ""}`,
    "",
    "Registered Agent CLIs:",
  ];

  for (const cli of report.agentClis) {
    const statusLabel = cli.status === "ready" ? "READY  " : "MISSING";
    const info =
      cli.status === "ready"
        ? `${cli.path}${cli.version ? ` (${cli.version})` : ""}`
        : "not found on PATH or .tools";
    lines.push(`  [${statusLabel}] ${cli.name.padEnd(10)} ${info}`);
  }

  lines.push("");
  lines.push(`Overall: ${report.ok ? "OK" : "FAILED (core runtime prerequisites missing)"}`);
  return lines.join("\n");
}
