import { describe, it, expect } from "vitest";
import { redactAttributes } from "./redact.js";

describe("redactAttributes harmless metadata keys", () => {
  it("keeps author while still redacting authorization", () => {
    const result = redactAttributes({
      author: "Jane",
      authorization: "opaque-value",
      nested: { author: "Jane", authorization: "opaque-value" },
    });
    expect(result["author"]).toBe("Jane");
    expect(result["authorization"]).toBe("[REDACTED]");
    expect(result["nested"]).toEqual({
      author: "Jane",
      authorization: "[REDACTED]",
    });
  });

  it("keeps author regardless of casing", () => {
    const result = redactAttributes({ Author: "Jane", AUTHOR: "Jane" });
    expect(result["Author"]).toBe("Jane");
    expect(result["AUTHOR"]).toBe("Jane");
  });

  it("still honors an explicit author entry in a custom config", () => {
    const result = redactAttributes(
      { author: "Jane" },
      { enabled: true, fields: ["author"], applied_at: "ingestion" },
    );
    expect(result["author"]).toBe("[REDACTED]");
  });
});
