import type { MemberState } from "./types.ts";

const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const MENTION_RE = /(?:^|[^\w@./-])@([a-z0-9][a-z0-9_-]{0,23})\b/g;

export const RESERVED_NAMES = new Set(["all", "human", "kernel"]);

export function isValidMemberName(name: string): boolean {
  if (!MEMBER_NAME_RE.test(name)) return false;
  if (RESERVED_NAMES.has(name)) return false;
  if (name === "coordinator" || name.startsWith("coordinator-")) return false;
  return true;
}

export function expandMemberNames(
  baseName: string,
  options: { n?: number; tasks?: string[] },
): { names: string[]; slices: Array<string | undefined> } {
  const { n, tasks } = options;
  if (tasks && tasks.length > 0) {
    const names = tasks.map((_, i) => `${baseName}-${i + 1}`);
    return { names, slices: tasks.slice() };
  }
  const count = n ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 32) {
    throw new Error(`Invalid worker count n=${String(count)}: must be an integer between 1 and 32.`);
  }
  if (count === 1) {
    return { names: [baseName], slices: [undefined] };
  }
  const names: string[] = [];
  const slices: Array<string | undefined> = [];
  for (let i = 1; i <= count; i++) {
    names.push(`${baseName}-${i}`);
    slices.push(undefined);
  }
  return { names, slices };
}

export function extractRawMentions(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null = MENTION_RE.exec(text);
  while (match !== null) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      found.push(name);
    }
    match = MENTION_RE.exec(text);
  }
  return found;
}

export function resolveMentions(params: {
  body: string;
  explicitMentions?: string[];
  author: string;
  members: Record<string, MemberState>;
}): string[] {
  const { body, explicitMentions, author, members } = params;
  const raw = [...extractRawMentions(body), ...(explicitMentions ?? [])];
  const resolved: string[] = [];
  const seen = new Set<string>();

  const allowBroadcast = author === "human" || author === "coordinator" || author === "kernel";

  for (const token of raw) {
    if (token === "all") {
      if (!allowBroadcast) continue;
      for (const member of Object.values(members)) {
        if (member.state === "killed") continue;
        if (member.name === author) continue;
        if (!seen.has(member.name)) {
          seen.add(member.name);
          resolved.push(member.name);
        }
      }
      continue;
    }
    const target = members[token];
    if (!target) continue;
    if (target.state === "killed") continue;
    if (target.name === author) continue;
    if (!seen.has(target.name)) {
      seen.add(target.name);
      resolved.push(target.name);
    }
  }

  return resolved;
}
