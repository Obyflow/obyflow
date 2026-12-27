import { Command } from "commander";
import chalk from "chalk";
import { parseSince, parseTimeWindowOption } from "../render/time.js";
import { openExistingStore } from "../open-store.js";

interface PruneCommandOptions {
  db: string;
  olderThan: string;
  yes?: boolean;
  dryRun?: boolean;
}

export function registerPruneCommand(program: Command): void {
  program
    .command("prune")
    .description("Delete stored events and telemetry failure records older than a given age, freeing up database space")
    .option("--db <path>", "path to the obyflow SQLite database", "obyflow.db")
    .option("--older-than <window>", "age threshold, e.g. 30d, 12h, 45m", parseTimeWindowOption, "30d")
    .option("--yes", "skip the confirmation prompt and delete immediately")
    .option("--dry-run", "show what would be deleted without deleting")
    .action((options: PruneCommandOptions) => {
      const beforeIso = parseSince(options.olderThan);
      if (!beforeIso) {
        console.log(
          chalk.red(
            `Invalid --older-than value "${options.olderThan}". Use formats like 30d, 12h, 45m.`,
          ),
        );
        return;
      }

      const store = openExistingStore(program, options.db);
      try {
        if (options.dryRun) {
          const counts = store.countPrunableRecords(beforeIso);
          console.log(chalk.green(`${counts.events} event(s) would be deleted.`));
          console.log(
            chalk.green(`${counts.telemetryFailures} telemetry failure record(s) would be deleted.`),
          );
          return;
        }

        if (!options.yes) {
          const counts = store.countPrunableRecords(beforeIso);
          console.log(
            chalk.yellow(
              `This will permanently delete events and telemetry failure records older than ${beforeIso} from ${options.db} ` +
                `(${counts.events} event(s) and ${counts.telemetryFailures} telemetry failure record(s) would be deleted).`,
            ),
          );
          console.log(chalk.dim("Re-run with --yes to confirm."));
          return;
        }

        const deleted = store.pruneWithCounts(beforeIso);
        console.log(chalk.green(`Deleted ${deleted.events} event(s) older than ${beforeIso}.`));
        console.log(
          chalk.green(`Deleted ${deleted.telemetryFailures} telemetry failure record(s) older than ${beforeIso}.`),
        );
        console.log(chalk.dim(`${store.countAll()} event(s) remain in ${options.db}.`));
        console.log(
          chalk.dim(`${store.getTelemetryFailureCount()} telemetry failure record(s) remain in ${options.db}.`),
        );
      } finally {
        store.close();
      }
    });
}
