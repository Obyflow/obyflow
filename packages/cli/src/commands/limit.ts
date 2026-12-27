import { InvalidArgumentError } from "commander";

export function parseLimit(value: string): number {
  const limit = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new InvalidArgumentError("Limit must be a positive integer.");
  }
  return limit;
}
