import type { Command } from "commander";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { SqliteStore } from "@obyflow/core";

/**
 * Opens a database that must already exist. SqliteStore creates a missing file, so a typo in --db
 * would look like an empty database.
 */
export function openExistingStore(program: Command, dbPath: string): SqliteStore {
  if (dbPath !== ":memory:" && !existsSync(dbPath)) {
    program.error(`Database not found: ${resolve(dbPath)}`);
  }
  return new SqliteStore(dbPath);
}
