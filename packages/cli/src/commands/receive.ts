import { Command, InvalidArgumentError } from "commander";
import chalk from "chalk";
import { dirname, resolve } from "node:path";
import { SqliteStore } from "@obyflow/core";
import { createCollectorServer, isLoopbackHost } from "../collector/server.js";
import { loadRedactionConfig } from "../render/redaction.js";

interface ReceiveCommandOptions {
  db: string;
  host: string;
  port: number;
  token?: string;
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || port > 65535) {
    throw new InvalidArgumentError("Port must be a number from 0 to 65535.");
  }
  return port;
}

export function registerReceiveCommand(program: Command): void {
  program
    .command("receive")
    .description("Collect traces and logs from other services over OTLP/HTTP JSON")
    .option("--db <path>", "path to the obyflow SQLite database", "obyflow.db")
    .option("--host <address>", "address to listen on", "127.0.0.1")
    .option("--port <n>", "port to listen on", parsePort, 4318)
    .option("--token <token>", "require this bearer token (or set OBYFLOW_TOKEN)")
    .action((options: ReceiveCommandOptions) => {
      const token = options.token ?? process.env["OBYFLOW_TOKEN"];
      if (!token && !isLoopbackHost(options.host)) {
        console.error(chalk.red(`Listening on ${options.host} requires --token or OBYFLOW_TOKEN.`));
        process.exitCode = 1;
        return;
      }

      const redaction = loadRedactionConfig(dirname(resolve(options.db)));
      const store = new SqliteStore(options.db, redaction);
      const server = createCollectorServer({ store, redaction, token });

      server.on("error", (err) => {
        console.error(chalk.red(err.message));
        store.close();
        process.exitCode = 1;
      });
      server.listen(options.port, options.host, () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : options.port;
        console.log(chalk.green(`Receiving on http://${options.host}:${port} into ${options.db}`));
      });

      const shutdown = (): void => {
        server.close(() => store.close());
        server.closeAllConnections();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
}
