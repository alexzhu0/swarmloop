import type { MemberArchetype, WorkspaceMode } from "../kernel/types.ts";

export class ValidationError extends Error {
  readonly code = "INVALID_PAYLOAD";

  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireString(obj: Record<string, unknown>, field: string): string {
  const val = obj[field];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new ValidationError(`Field '${field}' must be a non-empty string.`);
  }
  return val.trim();
}

export function optionalString(obj: Record<string, unknown>, field: string): string | undefined {
  const val = obj[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    throw new ValidationError(`Field '${field}' must be a string.`);
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function optionalBoolean(obj: Record<string, unknown>, field: string): boolean | undefined {
  const val = obj[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "boolean") {
    throw new ValidationError(`Field '${field}' must be a boolean.`);
  }
  return val;
}

export function optionalStringArray(obj: Record<string, unknown>, field: string): string[] | undefined {
  const val = obj[field];
  if (val === undefined || val === null) return undefined;
  if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) {
    throw new ValidationError(`Field '${field}' must be an array of strings.`);
  }
  return val.map((s) => s.trim()).filter(Boolean);
}

export function optionalPositiveInt(obj: Record<string, unknown>, field: string): number | undefined {
  const val = obj[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "number" || !Number.isInteger(val) || val < 1) {
    throw new ValidationError(`Field '${field}' must be a positive integer.`);
  }
  return val;
}

export function parseWorkspaceMode(val: unknown): WorkspaceMode {
  if (val === undefined || val === null) return "inherit";
  if (val === "inherit" || val === "share" || val === "branch") return val;
  throw new ValidationError(`Invalid workspace mode '${String(val)}': expected inherit, share, or branch.`);
}

export function parseOptionalMemberArchetype(val: unknown): MemberArchetype | undefined {
  if (val === undefined || val === null || val === "") return undefined;
  if (val === "coordinator" || val === "author" || val === "verifier") return val;
  throw new ValidationError(
    `Invalid member archetype '${String(val)}': expected coordinator, author, or verifier.`,
  );
}

export interface SwarmReceiptAdd {
  name: string;
  archetype?: MemberArchetype;
  profile?: string;
  model?: string;
  brief: string;
  workspace?: WorkspaceMode;
  fork?: string;
  owns?: string[];
  n?: number;
  tasks?: string[];
}

export interface SwarmReceiptAsk {
  key: string;
  title: string;
  text: string;
  options: string[];
}

export interface SwarmReceiptModelSwitch {
  name: string;
  profile: string;
  model?: string;
  reason?: string;
}

export interface SwarmReceiptKill {
  name: string;
  merge?: boolean;
  discard?: boolean;
  reason?: string;
  verifyCommand?: string;
}

export interface ParsedReceiptOps {
  post?: string;
  title?: string;
  add?: SwarmReceiptAdd[];
  model?: SwarmReceiptModelSwitch[];
  kill?: SwarmReceiptKill[];
  ask?: SwarmReceiptAsk[];
  complete?: string;
}

export function validateReceiptOps(raw: unknown): ParsedReceiptOps {
  if (!isRecord(raw)) {
    throw new ValidationError("Receipt JSON block must be an object.");
  }
  const result: ParsedReceiptOps = {};
  result.post = optionalString(raw, "post");
  result.title = optionalString(raw, "title");
  result.complete = optionalString(raw, "complete");

  if (raw.add !== undefined) {
    if (!Array.isArray(raw.add)) throw new ValidationError("Receipt 'add' must be an array.");
    result.add = raw.add.map((item) => {
      if (!isRecord(item)) throw new ValidationError("Each 'add' item must be an object.");
      return {
        name: requireString(item, "name"),
        archetype: parseOptionalMemberArchetype(item.archetype),
        profile: optionalString(item, "profile"),
        model: optionalString(item, "model"),
        brief: requireString(item, "brief"),
        workspace: parseWorkspaceMode(item.workspace),
        fork: optionalString(item, "fork"),
        owns: optionalStringArray(item, "owns"),
        n: optionalPositiveInt(item, "n"),
        tasks: optionalStringArray(item, "tasks"),
      };
    });
  }

  if (raw.model !== undefined) {
    const arr = Array.isArray(raw.model) ? raw.model : [raw.model];
    result.model = arr.map((item) => {
      if (!isRecord(item)) throw new ValidationError("Each 'model' switch item must be an object.");
      return {
        name: requireString(item, "name"),
        profile: requireString(item, "profile"),
        model: optionalString(item, "model"),
        reason: optionalString(item, "reason"),
      };
    });
  }

  if (raw.kill !== undefined) {
    const arr = Array.isArray(raw.kill) ? raw.kill : [raw.kill];
    result.kill = arr.map((item) => {
      if (!isRecord(item)) throw new ValidationError("Each 'kill' item must be an object.");
      return {
        name: requireString(item, "name"),
        merge: optionalBoolean(item, "merge"),
        discard: optionalBoolean(item, "discard"),
        reason: optionalString(item, "reason"),
        verifyCommand: optionalString(item, "verifyCommand"),
      };
    });
  }

  if (raw.ask !== undefined) {
    if (!Array.isArray(raw.ask)) throw new ValidationError("Receipt 'ask' must be an array.");
    result.ask = raw.ask.map((item) => {
      if (!isRecord(item)) throw new ValidationError("Each 'ask' item must be an object.");
      const options = optionalStringArray(item, "options") ?? [];
      if (options.length === 0) {
        throw new ValidationError("Each 'ask' item must include non-empty 'options'.");
      }
      return {
        key: requireString(item, "key"),
        title: requireString(item, "title"),
        text: requireString(item, "text"),
        options,
      };
    });
  }

  return result;
}
