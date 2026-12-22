import { isPostVisibleToMember } from "../kernel/query.ts";
import type { BoardPost, MemberState, SwarmState, TurnRecord } from "../kernel/types.ts";
import { getWorkspaceChangedFiles, type WorkspaceChangedFiles } from "../workspace/git-worktree.ts";

export type StopHookViolationCode =
  | "DIRTY_WORKTREE"
  | "DIRTY_WORKER_WORKTREE"
  | "OWNERSHIP_VIOLATION"
  | "NEW_MENTIONS_ARRIVED";

export interface StopHookViolation {
  code: StopHookViolationCode;
  message: string;
  files?: string[];
  postSeqs?: number[];
}

export interface StopHookEvaluation {
  ok: boolean;
  violations: StopHookViolation[];
  newMentionsDuringTurn: BoardPost[];
}

export type ChangedFilesInspector = (params: {
  rootWorkspace: string;
  workspacePath: string;
  branchName?: string;
  mode: MemberState["workspaceMode"];
}) => WorkspaceChangedFiles;

function normalizeRelPath(input: string): string {
  return input
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
}

const MAX_BRACE_EXPANSIONS = 256;

function expandBraces(pattern: string): string[] {
  const openIdx = pattern.indexOf("{");
  if (openIdx === -1) return [pattern];

  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < pattern.length; i++) {
    if (pattern[i] === "{") depth += 1;
    else if (pattern[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx === -1) return [pattern];

  const prefix = pattern.slice(0, openIdx);
  const body = pattern.slice(openIdx + 1, closeIdx);
  const suffix = pattern.slice(closeIdx + 1);

  const options: string[] = [];
  let part = "";
  let nested = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "{") nested += 1;
    else if (ch === "}") nested -= 1;
    if (ch === "," && nested === 0) {
      options.push(part);
      part = "";
    } else {
      part += ch;
    }
  }
  options.push(part);

  const tails = expandBraces(suffix);
  const expanded: string[] = [];
  for (const opt of options) {
    const innerExpanded = expandBraces(opt);
    for (const inner of innerExpanded) {
      for (const tail of tails) {
        expanded.push(`${prefix}${inner}${tail}`);
        if (expanded.length >= MAX_BRACE_EXPANSIONS) {
          return expanded;
        }
      }
    }
  }
  return expanded;
}

function compileSingleGlob(rawPattern: string): RegExp {
  let pattern = normalizeRelPath(rawPattern.trim());
  if (pattern.endsWith("/")) {
    pattern = `${pattern}**`;
  }

  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const nextAfterStars = pattern[i + 2];
        if (nextAfterStars === "/") {
          // "**/" matches zero or more directories
          regex += "(?:.*/)?";
          i += 3;
        } else {
          regex += ".*";
          i += 2;
        }
      } else {
        regex += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchFileGlob(filePath: string, pattern: string): boolean {
  const normalizedFile = normalizeRelPath(filePath);
  const variants = expandBraces(pattern);
  for (const variant of variants) {
    if (compileSingleGlob(variant).test(normalizedFile)) {
      return true;
    }
  }
  return false;
}

const DONE_LINE_START_RE =
  /^\s*(?:@[#a-z0-9][a-z0-9_-]*[\s,:\-—]*)*\[done\](?=$|[\s.,!?:;)\]-])/im;
const DONE_SENTENCE_START_RE =
  /[.!?]\s+(?:@[#a-z0-9][a-z0-9_-]*[\s,:\-—]*)*\[done\](?=$|[\s.,!?:;)\]-])/i;
const DONE_LINE_END_RE =
  /(?:^|[\s,:\-—(])(?:@[#a-z0-9][a-z0-9_-]*[\s,:\-—]*)*\[done\](?:[\s,:\-—]*@[#a-z0-9][a-z0-9_-]*)*[\s.!?]*$/im;
const NEGATED_OR_QUOTED_DONE_RE =
  /\b(?:not|never|don't|dont|isn't|isnt|aren't|arent|post|say|reply|write|emit|send)\s+(?:with\s+|to\s+)?(?:@[#a-z0-9][a-z0-9_-]*[\s,:\-—]*)*\[done\]/i;

export function isDoneClaimText(text: string): boolean {
  const trimmed = text.trim();
  if (!/\[done\]/i.test(trimmed)) return false;
  if (DONE_LINE_START_RE.test(trimmed)) return true;
  if (DONE_SENTENCE_START_RE.test(trimmed)) {
    return !NEGATED_OR_QUOTED_DONE_RE.test(trimmed);
  }
  if (DONE_LINE_END_RE.test(trimmed) && !NEGATED_OR_QUOTED_DONE_RE.test(trimmed)) {
    return true;
  }
  return false;
}

export function findOwnershipViolations(changedFiles: string[], owns: string[]): string[] {
  if (owns.length === 0 || changedFiles.length === 0) return [];
  const violations: string[] = [];
  for (const file of changedFiles) {
    const allowed = owns.some((pattern) => matchFileGlob(file, pattern));
    if (!allowed) {
      violations.push(file);
    }
  }
  return violations;
}

export function evaluateTurnStopHooks(params: {
  swarm: SwarmState;
  member: MemberState;
  turn: TurnRecord;
  claimsDone: boolean;
  hasOpenApprovalCard: boolean;
  inspectChangedFiles?: ChangedFilesInspector;
}): StopHookEvaluation {
  const { swarm, member, turn, claimsDone, hasOpenApprovalCard } = params;
  const inspectFiles = params.inspectChangedFiles ?? getWorkspaceChangedFiles;
  const violations: StopHookViolation[] = [];

  const isIsolatedWorkspace =
    member.workspaceMode === "share" || member.workspaceMode === "branch";
  const hasOwns = Boolean(member.owns && member.owns.length > 0);

  if (isIsolatedWorkspace || hasOwns) {
    const changed = inspectFiles({
      rootWorkspace: swarm.rootWorkspace,
      workspacePath: member.workspacePath,
      branchName: member.branchName,
      mode: member.workspaceMode,
    });

    if (hasOwns && member.owns) {
      const outOfBounds = findOwnershipViolations(changed.allChangedFiles, member.owns);
      if (outOfBounds.length > 0) {
        violations.push({
          code: "OWNERSHIP_VIOLATION",
          files: outOfBounds,
          message: `Modified file(s) outside allowed 'owns' globs [${member.owns.join(", ")}]: ${outOfBounds.join(", ")}. Revert out-of-bounds edits or request scope expansion.`,
        });
      }
    }

    if (isIsolatedWorkspace && (claimsDone || !hasOpenApprovalCard) && changed.dirtyFiles.length > 0) {
      violations.push({
        code: "DIRTY_WORKTREE",
        files: changed.dirtyFiles,
        message: `Isolated '${member.workspaceMode}' worktree still has uncommitted dirty file(s): ${changed.dirtyFiles.join(", ")}. Stage and commit (or remove) them before finishing your turn.`,
      });
    }
  }

  // If coordinator claims [done] / complete, verify no living isolated worker has uncommitted dirty worktrees
  if (member.role === "coordinator" && claimsDone) {
    const dirtyWorkers: string[] = [];
    for (const m of Object.values(swarm.members)) {
      if (m.state === "killed") continue;
      if (m.workspaceMode !== "share" && m.workspaceMode !== "branch") continue;
      const workerChanged = inspectFiles({
        rootWorkspace: swarm.rootWorkspace,
        workspacePath: m.workspacePath,
        branchName: m.branchName,
        mode: m.workspaceMode,
      });
      if (workerChanged.dirtyFiles.length > 0) {
        dirtyWorkers.push(`${m.name}(${workerChanged.dirtyFiles.join(", ")})`);
      }
    }
    if (dirtyWorkers.length > 0) {
      violations.push({
        code: "DIRTY_WORKER_WORKTREE",
        message: `Cannot accept [done]/complete while isolated worker worktree(s) have uncommitted dirty files: ${dirtyWorkers.join("; ")}.`,
      });
    }
  }

  // Check for newly arrived @mentions during this turn (seq > turn.boardCursorEnd)
  const newMentionsDuringTurn = swarm.board.filter((p) => {
    if (p.seq <= turn.boardCursorEnd) return false;
    if (p.author === member.name) return false;
    if (!isPostVisibleToMember(p, member)) return false;
    if (p.mentions.includes(member.name)) return true;
    // For coordinator claiming [done]/complete, also catch unaddressed worker/human posts that arrived mid-turn
    if (member.role === "coordinator" && claimsDone && p.author !== "kernel") {
      return true;
    }
    return false;
  });

  // Verifiers service a parallel review queue of independent authors; do not discard a
  // completed audit just because another author finished mid-review (the kernel will
  // immediately wake the verifier for the new mention on the next turn).
  if (claimsDone && member.archetype !== "verifier" && newMentionsDuringTurn.length > 0) {
    const seqs = newMentionsDuringTurn.map((p) => p.seq);
    violations.push({
      code: "NEW_MENTIONS_ARRIVED",
      postSeqs: seqs,
      message: `Cannot accept [done]/complete because new board message(s) arrived during your turn (#${seqs.join(", #")}). Review and address them before concluding.`,
    });
  }

  return {
    ok: violations.length === 0,
    violations,
    newMentionsDuringTurn,
  };
}
