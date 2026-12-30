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

function decimalDigit(character: string): number {
  const codePoint = character.codePointAt(0)!;
  if (codePoint >= 48 && codePoint <= 57) return codePoint - 48;
  // Unicode decimal digits occur in ordered runs of ten (sometimes adjacent).
  // Counting from the run's start gives the decimal value, including non-ASCII digits.
  let start = codePoint;
  while (start > 0 && /\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
  return (codePoint - start) % 10;
}

function luhnCheck(digits: string): boolean {
  const characters = Array.from(digits);
  let sum = 0;
  let shouldDouble = false;
  for (let i = characters.length - 1; i >= 0; i -= 1) {
    let digit = decimalDigit(characters[i]!);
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
  if (!/^(?:\p{Nd}[ -]?){13,19}$/u.test(trimmed)) return false;
  const digits = trimmed.replace(/[ -]/g, "");
  const length = Array.from(digits).length;
  if (length < 13 || length > 19) return false;
  return luhnCheck(digits);
}

function looksLikeSsn(value: string): boolean {
  return /^\p{Nd}{3}-\p{Nd}{2}-\p{Nd}{4}$/u.test(value.trim());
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

const NUMERIC_RUN = /\p{Nd}+(?:[ \t\u00a0\u202f-]+\p{Nd}+)*/gu;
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
    const serialized = JSON.stringify(redactValue(key, JSON.parse(json), fields));
    // Re-serialization changes offsets. Omit a sensitive object if a numeric
    // identifier survives in a key or unquoted value.
    for (const run of serialized.matchAll(NUMERIC_RUN)) {
      if (run[0].length >= 11 && numericMasks(run[0]).length) return REDACTED_PLACEHOLDER;
    }
    return serialized;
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

// Detect assignments and numbers on the same text. Inserting placeholders
// early can break a field name or alter the nesting of a secret value.
function redactAssignments(value: string, fields: string[]): string {
  const spans: Array<{ start: number; end: number; masked: string }> = [];
  const names = new RegExp(ASSIGNED_NAME);
  let match: RegExpExecArray | null;
  while ((match = names.exec(value))) {
    const start = names.lastIndex;
    const found = maskAssigned(match[1]!, value, start, /["']/.test(match[0]), fields);
    if (!found) continue;
    names.lastIndex = start + found.length;
    spans.push({ start, end: names.lastIndex, masked: found.masked });
  }
  for (const run of value.matchAll(NUMERIC_RUN)) {
    if (run[0].length < 11) continue;
    for (const { start, end } of numericMasks(run[0])) {
      spans.push({ start: run.index + start, end: run.index + end, masked: REDACTED_PLACEHOLDER });
    }
  }
  // A bare assignment may cover only the first group of a spaced card.
  let result = "";
  let copied = 0;
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    if (span.start >= copied) result += value.slice(copied, span.start) + span.masked;
    copied = Math.max(copied, span.end);
  }
  return result + value.slice(copied);
}

// A maximal formatted numeric run may include adjacent order numbers or two
// cards. Check every group-aligned window of at most 19 digits, then merge
// overlapping matches before replacing anything (so one match cannot hide another).
function numericMasks(run: string) {
  const groups = Array.from(run.matchAll(/\p{Nd}+/gu));
  // Prefix sums for both Luhn parities allow constant-time window checks.
  const sums = [[0], [0]];
  const ends = new Map<number, number>();
  const values = new Map<string, number>();
  let count = 0;
  for (const group of groups) {
    for (const char of group[0]) {
      const digit = values.get(char) ?? decimalDigit(char);
      values.set(char, digit);
      const doubled = digit < 5 ? 2 * digit : 2 * digit - 9;
      for (const [parity, prefix] of sums.entries()) {
        prefix.push(prefix[count]! + (count % 2 === parity ? doubled : digit));
      }
      count++;
    }
    ends.set(count, group.index + group[0].length);
  }
  const masks: Array<{ start: number; end: number }> = [];
  let offsetDigits = 0;
  for (const group of groups) {
    const first = { start: group.index };
    let end = first.start;
    const ssnEnd = ends.get(offsetDigits + 9);
    if (ssnEnd && ssnEnd - first.start <= 20 && looksLikeSsn(run.slice(first.start, ssnEnd))) {
      end = ssnEnd;
    }
    for (let size = 19; size >= 13; size--) {
      const stop = offsetDigits + size;
      const boundary = ends.get(stop);
      const prefix = sums[stop % 2]!;
      if (boundary && (prefix[stop]! - prefix[offsetDigits]!) % 10 === 0) {
        end = boundary;
        break;
      }
    }
    offsetDigits += Array.from(group[0]).length;
    if (end === first.start) continue;
    const previous = masks.at(-1);
    if (previous && previous.end >= first.start) previous.end = Math.max(previous.end, end);
    else masks.push({ start: first.start, end });
  }
  return masks;
}

function redactText(value: string, fields: string[]): string {
  const masked = value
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