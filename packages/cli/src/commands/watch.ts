import { InvalidArgumentError } from "commander";

export function parseWatch(value: string): number {
  const seconds = Number(value);
  if (value.trim() === "" || !Number.isFinite(seconds) || seconds <= 0) {
    throw new InvalidArgumentError("Watch interval must be a positive number of seconds.");
  }
  return seconds;
}

export function resolveWatchInterval(value: number | true): number {
  return value === true ? 2 : value;
}
