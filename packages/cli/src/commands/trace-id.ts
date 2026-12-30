import chalk from "chalk";
import type { ResolveTraceIdOptions, SqliteStore } from "@obyflow/core";

export interface ResolveCliTraceIdOptions extends ResolveTraceIdOptions {
  /** Custom formatted message printed when no matching trace is found. */
  notFoundMessage?: string;
}

/**
 * Resolves a CLI-supplied trace ID or prefix against the store.
 * Prints a clear error and sets `process.exitCode = 1` on unknown or ambiguous input.
 */
export function resolveCliTraceId(
  store: SqliteStore,
  input: string,
  options: ResolveCliTraceIdOptions = {},
): string | null {
  const resolution = store.resolveTraceId(input, {
    scope: options.scope,
    maxMatches: options.maxMatches,
  });

  if (resolution.status === "exact" || resolution.status === "unique") {
    return resolution.traceId;
  }

  if (resolution.status === "ambiguous") {
    console.log(
      chalk.red(`Ambiguous trace ID prefix "${input}". Matching trace IDs:`),
    );
    for (const match of resolution.matches) {
      console.log(`  ${match}`);
    }
    process.exitCode = 1;
    return null;
  }

  console.log(options.notFoundMessage ?? chalk.red(`Trace not found: ${input}`));
  process.exitCode = 1;
  return null;
}
