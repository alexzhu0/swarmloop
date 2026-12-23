import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(SCRIPT_FILE), "..");

export type TscResolutionSource =
  | "local_node_modules"
  | "sibling_tools"
  | "env_tools_dir"
  | "path"
  | "missing";

export interface TscResolution {
  found: boolean;
  tscPath: string | null;
  typeRoots: string | null;
  source: TscResolutionSource;
}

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

function hasNodeTypesDir(typesDir: string): boolean {
  try {
    return fs.statSync(path.join(typesDir, "node")).isDirectory();
  } catch {
    return false;
  }
}

function findBinaryOnPath(binaryName: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolveWorktreeMainRepoRoot(repoRoot: string): string | null {
  const dotGitPath = path.join(repoRoot, ".git");
  try {
    const stat = fs.lstatSync(dotGitPath);
    if (!stat.isFile()) return null;
    const raw = fs.readFileSync(dotGitPath, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/.exec(raw);
    if (!match) return null;
    const gitDirRaw = match[1].trim();
    const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(repoRoot, gitDirRaw);
    const commonDirFile = path.join(gitDir, "commondir");
    let commonDir: string | null = null;
    if (fs.existsSync(commonDirFile)) {
      const rel = fs.readFileSync(commonDirFile, "utf8").trim();
      if (rel) commonDir = path.resolve(gitDir, rel);
    }
    if (!commonDir && path.basename(path.dirname(gitDir)) === "worktrees") {
      commonDir = path.dirname(path.dirname(gitDir));
    }
    if (commonDir && path.basename(commonDir) === ".git") {
      return path.dirname(commonDir);
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveTscToolchain(options?: {
  repoRoot?: string;
  toolsDir?: string;
  pathEnv?: string;
}): TscResolution {
  const repoRoot = path.resolve(options?.repoRoot ?? DEFAULT_REPO_ROOT);
  const envToolsDir = (options?.toolsDir ?? process.env.SWARMLOOP_TOOLS_DIR)?.trim() || undefined;
  const pathEnv = options?.pathEnv ?? process.env.PATH ?? "";
  const binName = process.platform === "win32" ? "tsc.cmd" : "tsc";

  const localPrefix = repoRoot;
  const siblingToolsPrefix = path.resolve(repoRoot, "../.tools");
  const repoToolsPrefix = path.resolve(repoRoot, ".tools");
  const mainRepoRoot = resolveWorktreeMainRepoRoot(repoRoot);
  const mainRepoPrefixes = mainRepoRoot
    ? [mainRepoRoot, path.resolve(mainRepoRoot, "../.tools"), path.resolve(mainRepoRoot, ".tools")]
    : [];

  const typeRootCandidates: string[] = [];
  if (envToolsDir) {
    typeRootCandidates.push(path.join(path.resolve(envToolsDir), "node_modules", "@types"));
  }
  typeRootCandidates.push(
    path.join(localPrefix, "node_modules", "@types"),
    path.join(siblingToolsPrefix, "node_modules", "@types"),
    path.join(repoToolsPrefix, "node_modules", "@types"),
    ...mainRepoPrefixes.map((p) => path.join(p, "node_modules", "@types")),
  );

  const resolveTypesForPrefix = (preferredPrefix?: string): string | null => {
    const ordered: string[] = [];
    if (preferredPrefix) {
      ordered.push(path.join(preferredPrefix, "node_modules", "@types"));
    }
    for (const cand of typeRootCandidates) {
      if (!ordered.includes(cand)) ordered.push(cand);
    }
    for (const cand of ordered) {
      if (hasNodeTypesDir(cand)) {
        return cand;
      }
    }
    return null;
  };

  // (a) Explicit SWARMLOOP_TOOLS_DIR override (wins over host-OS sibling .tools on shared cross-OS mounts)
  if (envToolsDir) {
    const resolvedEnvDir = path.resolve(envToolsDir);
    const envTsc = path.join(resolvedEnvDir, "node_modules", ".bin", binName);
    if (isExecutableFile(envTsc)) {
      return {
        found: true,
        tscPath: envTsc,
        typeRoots: resolveTypesForPrefix(resolvedEnvDir),
        source: "env_tools_dir",
      };
    }
  }

  // (b) ./node_modules/.bin/tsc
  const localTsc = path.join(localPrefix, "node_modules", ".bin", binName);
  if (isExecutableFile(localTsc)) {
    return {
      found: true,
      tscPath: localTsc,
      typeRoots: resolveTypesForPrefix(localPrefix),
      source: "local_node_modules",
    };
  }

  // (c) ../.tools/node_modules/.bin/tsc (or ./.tools/node_modules/.bin/tsc, or main repo's sibling .tools for linked worktrees)
  for (const prefix of [siblingToolsPrefix, repoToolsPrefix, ...mainRepoPrefixes]) {
    const candidate = path.join(prefix, "node_modules", ".bin", binName);
    if (isExecutableFile(candidate)) {
      return {
        found: true,
        tscPath: candidate,
        typeRoots: resolveTypesForPrefix(prefix),
        source: "sibling_tools",
      };
    }
  }

  // (d) tsc on PATH
  const pathTsc = findBinaryOnPath(binName, pathEnv);
  if (pathTsc) {
    return {
      found: true,
      tscPath: pathTsc,
      typeRoots: resolveTypesForPrefix(),
      source: "path",
    };
  }

  return {
    found: false,
    tscPath: null,
    typeRoots: resolveTypesForPrefix(),
    source: "missing",
  };
}

export function buildTscArgs(resolution: TscResolution, tsconfigPath = "tsconfig.json"): string[] {
  const args = ["-p", tsconfigPath, "--noEmit"];
  if (resolution.typeRoots) {
    args.push("--types", "node", "--typeRoots", resolution.typeRoots);
  }
  return args;
}

export function runTypecheckCli(): number {
  const repoRoot = DEFAULT_REPO_ROOT;
  const resolution = resolveTscToolchain({ repoRoot });
  if (!resolution.found || !resolution.tscPath) {
    console.error(
      "typecheck error: could not locate 'tsc'. Install sandboxed tools via:\n" +
        "  npm install --prefix ../.tools typescript @types/node\n" +
        "or set SWARMLOOP_TOOLS_DIR to a directory containing node_modules/.bin/tsc.",
    );
    return 1;
  }

  const args = buildTscArgs(resolution, "tsconfig.json");
  const result = spawnSync(resolution.tscPath, args, {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  });

  if (result.error) {
    console.error(`typecheck error: failed to execute ${resolution.tscPath}: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_FILE) {
  process.exit(runTypecheckCli());
}
