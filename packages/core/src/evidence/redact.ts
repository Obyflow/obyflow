import { Event } from "../event-model/event.schema.js";

export interface RedactionConfig {
  enabled: boolean;
  fields: string[];
  applied_at: "ingestion" | "evidence";
}

export const DEFAULT_REDACTION_CONFIG: RedactionConfig = {
  enabled: true,
  fields: ["password", "token", "authorization", "creditcard", "ssn", "apikey"],
  applied_at: "ingestion",
};

const REDACTED_PLACEHOLDER = "[REDACTED]";

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Minimum normalized-key length required to match via the reverse
// (field-contains-key) direction. Without this floor, very short keys
// like "t" or "s" spuriously match long field names like "token" or
// "ssn" purely because they're single-character substrings.
const MIN_REVERSE_MATCH_LENGTH = 4;

// Keys that are substrings of a sensitive field name but are harmless
// metadata in their own right. `author` is contained in `authorization`,
// so the reverse (field-contains-key) direction would otherwise redact it.
// Exact and forward matches are unaffected: a custom config that lists
// `author` or `authorization` still redacts those keys.
const NON_SENSITIVE_KEYS = new Set(["author"]);

function keyMatchesField(key: string, fields: string[]): boolean {
  const normalizedKey = normalizeKey(key);
  if (normalizedKey.length === 0) return false;
  return fields.some((field) => {
    const normalizedField = normalizeKey(field);
    if (normalizedField.length === 0) return false;
    if (normalizedKey.includes(normalizedField)) return true;
    if (normalizedKey.length < MIN_REVERSE_MATCH_LENGTH) return false;
    if (NON_SENSITIVE_KEYS.has(normalizedKey)) return false;
    return normalizedField.includes(normalizedKey);
  });
}

function luhnCheck(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function looksLikeCreditCard(value: string): boolean {
  const trimmed = value.trim();
  if (!/^(?:\d[ -]?){13,19}$/.test(trimmed)) return false;
  const digits = trimmed.replace(/[ -]/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  return luhnCheck(digits);
}

function looksLikeSsn(value: string): boolean {
  return /^\d{3}-\d{2}-\d{4}$/.test(value.trim());
}

function looksLikeBearerToken(value: string): boolean {
  return /^Bearer\s+\S{10,}$/i.test(value.trim());
}

function valueLooksSensitive(value: string): boolean {
  return (
    looksLikeCreditCard(value) ||
    looksLikeSsn(value) ||
    looksLikeBearerToken(value)
  );
}

function isSecretName(name: string, fields: string[]): boolean {
  const normalizedName = normalizeKey(name);
  return fields.some((field) => {
    const normalizedField = normalizeKey(field);
    return normalizedField.length > 0 && normalizedName.endsWith(normalizedField);
  });
}

const ASSIGNED_NAME =
  /(?<![A-Za-z0-9_-])([A-Za-z][A-Za-z0-9_-]*)(?:\\{0,8}["'])?[ \t]*(?:=(?![=>])|:(?!:|\/\/))[ \t]*/g;
// The closing quote has as many backslashes as the opening one (group 2). Before it, a run of
// backslashes is read in pairs: twice (group 2 + 1) is a backslash in the value, and one less
// before a quote is a quote in the value. A run that does not end at a quote is part of the value.
const ESCAPED_QUOTED_VALUE =
  /((\\{1,8})["'])(?:(?=\\+["'])(?:\2\\\2\\|\2\\\2["']|(?!\1)\2["'])|\\+(?![\\"'])|[^\\\r\n])*\1/y;
const QUOTED_VALUE = /(["'])((?:\\.|(?!\1)[^\\\r\n])*)\1/y;
const UNCLOSED_VALUE = /(\\{0,8}["'])(?!["'\s])[^\r\n]+/y;
const BARE_VALUE = /(?:(?:Basic|Bearer|Digest|Token|ApiKey)[ \t]+)?[^\s&#;,"']+/iy;

function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function bracketedLength(text: string, start: number): number {
  let depth = 0;
  let quote = "";
  for (let i = start; i < text.length; i += 1) {
    const char = text[i]!;
    if (char === "\\") i += 1;
    else if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "{" || char === "[") depth += 1;
    else if ((char === "}" || char === "]") && --depth === 0) return i + 1 - start;
  }
  return text.length - start;
}

function maskValue(
  text: string,
  start: number,
  quotedName: boolean,
): { masked: string; length: number } | null {
  if (text[start] === "{" || text[start] === "[") {
    return { masked: REDACTED_PLACEHOLDER, length: bracketedLength(text, start) };
  }
  const escaped = matchAt(ESCAPED_QUOTED_VALUE, text, start);
  if (escaped) {
    return {
      masked: `${escaped[1]}${REDACTED_PLACEHOLDER}${escaped[1]}`,
      length: escaped[0].length,
    };
  }
  const quoted = matchAt(QUOTED_VALUE, text, start);
  if (quoted) {
    return quoted[2]
      ? { masked: `${quoted[1]}${REDACTED_PLACEHOLDER}${quoted[1]}`, length: quoted[0].length }
      : null;
  }
  const unclosed = matchAt(UNCLOSED_VALUE, text, start);
  if (unclosed) {
    return { masked: `${unclosed[1]}${REDACTED_PLACEHOLDER}`, length: unclosed[0].length };
  }
  const bare = matchAt(BARE_VALUE, text, start)?.[0];
  if (!bare) return null;
  const length = quotedName ? bare.replace(/[}\]]+$/, "").length : bare.length;
  return length > 0 ? { masked: REDACTED_PLACEHOLDER, length } : null;
}

function redactJson(key: string, json: string, fields: string[]): string {
  try {
    return JSON.stringify(redactValue(key, JSON.parse(json), fields));
  } catch {
    return REDACTED_PLACEHOLDER; // cut off, or not JSON
  }
}

/**
 * A name in plain text is secret only if it ends with a sensitive field, so
 * `max_tokens=100` stays. A quoted name is a key of an object that was turned
 * into text, for example in a preview. If its value is a string, list or object,
 * it is matched like the key of a real object. A bare value is a number or a
 * boolean, which is kept there too unless the name is secret.
 */
function maskAssigned(
  name: string,
  text: string,
  start: number,
  quotedName: boolean,
  fields: string[],
): { masked: string; length: number } | null {
  if (isSecretName(name, fields)) return maskValue(text, start, quotedName);
  if (!quotedName || !/["'\\{[]/.test(text[start] ?? "")) return null;
  if (!keyMatchesField(name, fields)) return null;
  const found = maskValue(text, start, quotedName);
  if (!found || (text[start] !== "{" && text[start] !== "[")) return found;
  const json = text.slice(start, start + found.length);
  return { masked: redactJson(name, json, fields), length: found.length };
}

function redactAssignments(value: string, fields: string[]): string {
  const names = new RegExp(ASSIGNED_NAME);
  let result = "";
  let copied = 0;
  let match: RegExpExecArray | null;
  while ((match = names.exec(value))) {
    const start = names.lastIndex;
    const found = maskAssigned(match[1]!, value, start, /["']/.test(match[0]), fields);
    if (!found) continue;
    result += value.slice(copied, start) + found.masked;
    copied = start + found.length;
    names.lastIndex = copied;
  }
  return result + value.slice(copied);
}

function redactText(value: string, fields: string[]): string {
  const cardsMasked = value.replace(/(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])/g,
    (candidate) => looksLikeCreditCard(candidate) ? REDACTED_PLACEHOLDER : candidate);
  const masked = cardsMasked
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{10,}/gi, REDACTED_PLACEHOLDER)
    .replace(
      /((?:https?|wss?):\/\/)[^\s/?#"]+@/gi,
      `$1${REDACTED_PLACEHOLDER}@`,
    )
    .replace(
      /:\/\/[^\s/?#@:"]*:[^\s/?#"]+@/g,
      `://${REDACTED_PLACEHOLDER}@`,
    );
  return redactAssignments(masked, fields);
}

function redactValue(
  key: string,
  value: unknown,
  fields: string[],
  sensitiveParent = false,
): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === "number" && isSecretName(key, fields)) return REDACTED_PLACEHOLDER;

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(key, item, fields, sensitiveParent));
  }

  if (typeof value === "object") {
    const sensitive = sensitiveParent || keyMatchesField(key, fields);
    const result: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(
      value as Record<string, unknown>,
    )) {
      result[childKey] = redactValue(childKey, childValue, fields, sensitive);
    }
    return result;
  }

  if (typeof value === "string") {
    if (sensitiveParent || keyMatchesField(key, fields)) return REDACTED_PLACEHOLDER;
    if (valueLooksSensitive(value)) return REDACTED_PLACEHOLDER;
    return redactText(value, fields);
  }

  return value;
}

export function redactAttributes(
  attributes: Record<string, unknown>,
  config: RedactionConfig = DEFAULT_REDACTION_CONFIG,
): Record<string, unknown> {
  if (!config.enabled) return attributes;
  return redactValue("", attributes, config.fields) as Record<
    string,
    unknown
  >;
}

export function redactEvent(
  event: Event,
  config: RedactionConfig = DEFAULT_REDACTION_CONFIG,
): Event {
  if (!config.enabled) return event;
  return {
    ...event,
    attributes: redactAttributes(event.attributes, config),
    ...(event.resource_attributes
      ? { resource_attributes: redactAttributes(event.resource_attributes, config) }
      : {}),
  };
}