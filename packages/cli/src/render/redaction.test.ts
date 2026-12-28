import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig, DEFAULT_REDACTION_CONFIG } from "@obyflow/core";
import { loadRedactionConfig } from "./redaction.js";

describe("loadRedactionConfig", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-redaction-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(contents: string): void {
    writeFileSync(join(dir, "obyflow.config.json"), contents, "utf-8");
  }

  it("uses the defaults when there is no config file", () => {
    expect(loadRedactionConfig(dir)).toEqual(DEFAULT_REDACTION_CONFIG);
  });

  it("honours custom fields from a valid config", () => {
    const config = createDefaultConfig("demo");
    config.redaction.fields = ["email"];
    writeConfig(JSON.stringify(config));
    expect(loadRedactionConfig(dir).fields).toEqual(["email"]);
  });

  it("throws a clear error for malformed JSON instead of using defaults", () => {
    writeConfig("{ nope");
    expect(() => loadRedactionConfig(dir)).toThrow(/not valid JSON/);
  });

  it("throws when an unrelated section is invalid, keeping no silent fallback", () => {
    const config = createDefaultConfig("demo");
    config.redaction.fields = ["email"];
    const raw = JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
    raw.llm = { provider: "bogus", model: null };
    writeConfig(JSON.stringify(raw));
    expect(() => loadRedactionConfig(dir)).toThrow(/llm\.provider/);
  });
});
