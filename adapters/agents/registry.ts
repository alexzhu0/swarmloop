import fs from "node:fs";
import path from "node:path";
import { acpAdapter } from "./acp.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";
import { commandAdapter } from "./command.ts";
import { dshAdapter } from "./dsh.ts";
import { openClawAdapter } from "./openclaw.ts";
import { piAdapter } from "./pi.ts";
import { scriptAdapter } from "./script.ts";
import type { AgentAdapter, RuntimeProfile } from "./types.ts";

const ADAPTER_BY_DRIVER: Record<RuntimeProfile["driver"], AgentAdapter> = {
  pi: piAdapter,
  openclaw: openClawAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  dsh: dshAdapter,
  acp: acpAdapter,
  command: commandAdapter,
  script: scriptAdapter,
};

export const DEFAULT_PROFILES: Record<string, RuntimeProfile> = {
  pi: {
    id: "pi",
    driver: "pi",
    description: "Pi Coding Agent (--print --session <file>.pi.jsonl + native Pi Extension)",
    program: "pi",
    config: { autoExtension: true },
  },
  openclaw: {
    id: "openclaw",
    driver: "openclaw",
    description: "OpenClaw Agent (resumable --local --session-id mode)",
    program: "openclaw",
    config: { mode: "session" },
  },
  "openclaw-exec": {
    id: "openclaw-exec",
    driver: "openclaw",
    description: "OpenClaw Ephemeral Exec Mode (openclaw agent exec)",
    program: "openclaw",
    config: { mode: "exec", timeoutSec: 600 },
  },
  claude: {
    id: "claude",
    driver: "claude",
    description: "Claude Code (-p --output-format json --resume)",
    program: "claude",
  },
  codex: {
    id: "codex",
    driver: "codex",
    description: "OpenAI Codex CLI (exec --json / exec resume)",
    program: "codex",
  },
  "gemini-acp": {
    id: "gemini-acp",
    driver: "acp",
    description: "Gemini CLI via Agent Client Protocol (gemini --acp)",
    command: ["gemini", "--acp"],
  },
  "opencode-acp": {
    id: "opencode-acp",
    driver: "acp",
    description: "OpenCode via Agent Client Protocol (opencode acp)",
    command: ["opencode", "acp"],
  },
  "agy-acp": {
    id: "agy-acp",
    driver: "acp",
    description: "Antigravity CLI via Agent Client Protocol (agy acp)",
    command: ["agy", "acp"],
  },
  dsh: {
    id: "dsh",
    driver: "dsh",
    description: "DeepSeek Harness (dsh headless --json --permission-mode workspace-write)",
    program: "dsh",
    config: { access: "edit" },
  },
  "dsh-readonly": {
    id: "dsh-readonly",
    driver: "dsh",
    description: "DeepSeek Harness Read-Only (dsh headless --json --permission-mode read-only)",
    program: "dsh",
    config: { access: "read" },
  },
  "dsh-headless": {
    id: "dsh-headless",
    driver: "dsh",
    description: "DeepSeek Harness headless CLI (dsh headless --json)",
    program: "dsh",
    config: { access: "edit" },
  },
  hermes: {
    id: "hermes",
    driver: "command",
    description: "Hermes Agent CLI",
    command: ["hermes", "chat", "-Q", "-q", "{prompt}"],
  },
  cursor: {
    id: "cursor",
    driver: "command",
    description: "Cursor Agent CLI",
    command: ["agent", "-p", "--trust", "{prompt}"],
  },
  script: {
    id: "script",
    driver: "script",
    description: "Deterministic local script/mock adapter for offline simulation & demos",
    config: { handler: "default" },
  },
};

export class ProfileRegistry {
  private profiles: Map<string, RuntimeProfile>;

  constructor(initial?: Record<string, RuntimeProfile>) {
    this.profiles = new Map();
    for (const [id, profile] of Object.entries(DEFAULT_PROFILES)) {
      this.profiles.set(id, { ...profile });
    }
    if (initial) {
      for (const [id, profile] of Object.entries(initial)) {
        this.profiles.set(id, { ...profile, id });
      }
    }
  }

  loadFromFile(filePath: string): void {
    if (!fs.existsSync(filePath)) return;
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as Record<string, Partial<RuntimeProfile>>;
    for (const [id, cfg] of Object.entries(parsed)) {
      if (!cfg || typeof cfg.driver !== "string") continue;
      if (!(cfg.driver in ADAPTER_BY_DRIVER)) continue;
      this.profiles.set(id, {
        id,
        driver: cfg.driver as RuntimeProfile["driver"],
        description: cfg.description ?? `${cfg.driver} profile '${id}'`,
        program: cfg.program,
        model: cfg.model,
        command: cfg.command,
        env: cfg.env,
        config: cfg.config,
        fallbackProfile: typeof cfg.fallbackProfile === "string" ? cfg.fallbackProfile : undefined,
        cooldownMs: typeof cfg.cooldownMs === "number" ? cfg.cooldownMs : undefined,
      });
    }
  }

  register(profile: RuntimeProfile): void {
    this.profiles.set(profile.id, profile);
  }

  getProfile(id: string): RuntimeProfile | undefined {
    return this.profiles.get(id);
  }

  resolve(profileId: string): { profile: RuntimeProfile; adapter: AgentAdapter } {
    const profile = this.profiles.get(profileId);
    if (!profile) {
      throw new Error(
        `Unknown runtime profile '${profileId}'. Available profiles: ${this.list().map((p) => p.id).join(", ")}`,
      );
    }
    const adapter = ADAPTER_BY_DRIVER[profile.driver];
    return { profile, adapter };
  }

  list(): RuntimeProfile[] {
    return Array.from(this.profiles.values());
  }
}

export function loadDefaultRegistry(stateDir?: string, explicitFile?: string): ProfileRegistry {
  const registry = new ProfileRegistry();
  if (stateDir) {
    registry.loadFromFile(path.join(path.resolve(stateDir), "profiles.json"));
  }
  if (explicitFile) {
    registry.loadFromFile(path.resolve(explicitFile));
  }
  return registry;
}
