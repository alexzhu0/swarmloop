import crypto from "node:crypto";
import { ValidationError } from "../../protocol/schema.ts";

export interface CardCallbackPayload {
  swarmId: string;
  cardId: string;
  selectedOption: string;
  answeredBy?: string;
  comment?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.length > 0) return item;
      }
    }
  }
  return undefined;
}

function parseSignatureHex(signatureHeader: string): Buffer | null {
  const trimmed = signatureHeader.trim();
  if (!trimmed) return null;
  let hex = trimmed;
  if (/^sha256=/i.test(hex)) {
    hex = hex.slice("sha256=".length).trim();
  }
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return Buffer.from(hex, "hex");
}

export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (typeof signatureHeader !== "string" || typeof secret !== "string") return false;
  if (!secret || !signatureHeader.trim()) return false;
  const provided = parseSignatureHex(signatureHeader);
  if (!provided) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest();
  if (provided.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(provided, expected);
  } catch {
    return false;
  }
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ValidationError(`Webhook callback ${label} must not be empty.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new ValidationError(`Invalid JSON in webhook callback ${label}.`);
  }
  if (!isRecord(parsed)) {
    throw new ValidationError(`Webhook callback ${label} must be a JSON object.`);
  }
  return parsed;
}

function decodeFormPayload(
  rawBody: string,
  headers?: Record<string, string | string[] | undefined>,
): string {
  const contentType = getHeader(headers, "content-type")?.toLowerCase() ?? "";
  const trimmed = rawBody.trimStart();
  const looksLikeForm =
    contentType.includes("application/x-www-form-urlencoded") || trimmed.startsWith("payload=");
  if (!looksLikeForm) return rawBody;
  const params = new URLSearchParams(rawBody);
  const payload = params.get("payload");
  if (payload !== null) return payload;
  return rawBody;
}

function requireField(source: Record<string, unknown>, field: string, label: string): string {
  const raw = source[field];
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new ValidationError(`Webhook callback ${label} field '${field}' must be a non-empty string.`);
  }
  return raw.trim();
}

function optionalField(
  source: Record<string, unknown>,
  field: string,
  label: string,
): string | undefined {
  const raw = source[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new ValidationError(`Webhook callback ${label} field '${field}' must be a string.`);
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function pickFirstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function extractValueObject(rawValue: unknown, label: string): Record<string, unknown> {
  if (typeof rawValue === "string") {
    return parseJsonObject(rawValue, label);
  }
  if (isRecord(rawValue)) {
    return rawValue;
  }
  throw new ValidationError(`Webhook callback ${label} must be an object or JSON string.`);
}

function buildPayload(
  source: Record<string, unknown>,
  label: string,
  fallbackAnsweredBy?: string,
): CardCallbackPayload {
  const swarmId = requireField(source, "swarmId", label);
  const cardId = requireField(source, "cardId", label);
  const selectedOption = requireField(source, "selectedOption", label);
  const answeredBy = optionalField(source, "answeredBy", label) ?? fallbackAnsweredBy;
  const comment = optionalField(source, "comment", label);
  return {
    swarmId,
    cardId,
    selectedOption,
    ...(answeredBy ? { answeredBy } : {}),
    ...(comment ? { comment } : {}),
  };
}

export function parseCardCallbackPayload(
  rawBody: string,
  headers?: Record<string, string | string[] | undefined>,
): CardCallbackPayload {
  const jsonBody = decodeFormPayload(rawBody, headers);
  const body = parseJsonObject(jsonBody, "payload");

  // Slack interactive payload: { actions: [{ value: JSON.stringify({...}) }], user? }
  if (Array.isArray(body.actions)) {
    const firstAction = body.actions[0];
    if (!isRecord(firstAction)) {
      throw new ValidationError("Webhook callback Slack field 'actions[0]' must be an object.");
    }
    if (firstAction.value === undefined || firstAction.value === null) {
      throw new ValidationError("Webhook callback Slack field 'actions[0].value' is required.");
    }
    const valueObj = extractValueObject(firstAction.value, "Slack actions[0].value");
    const user = isRecord(body.user) ? body.user : undefined;
    const answeredBy = pickFirstNonEmptyString(user?.username, user?.name, user?.id);
    return buildPayload(valueObj, "payload", answeredBy);
  }

  // Feishu card action payload: { action: { value: {...} | "json" }, operator?: { open_id? } }
  if (body.action !== undefined) {
    const action =
      typeof body.action === "string"
        ? parseJsonObject(body.action, "action")
        : isRecord(body.action)
          ? body.action
          : null;
    if (!action) {
      throw new ValidationError("Webhook callback field 'action' must be an object or JSON string.");
    }
    if (action.value === undefined || action.value === null) {
      throw new ValidationError("Webhook callback field 'action.value' is required.");
    }
    const valueObj = extractValueObject(action.value, "action.value");
    const operator = isRecord(body.operator) ? body.operator : undefined;
    const answeredBy = pickFirstNonEmptyString(operator?.open_id);
    return buildPayload(valueObj, "payload", answeredBy);
  }

  // Generic JSON payload: { swarmId, cardId, selectedOption, answeredBy?, comment? }
  return buildPayload(body, "payload");
}
