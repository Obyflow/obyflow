import { describe, expect, it } from "vitest";
import { estimateCostUsd, normalizeUsage } from "./token-usage.js";

describe("estimateCostUsd", () => {
  it("preserves costs smaller than the display precision", () => {
    expect(estimateCostUsd(normalizeUsage(200, 30), "gpt-4o-mini")).toBeCloseTo(0.000048, 12);
  });

  it("keeps higher-cost estimates without premature rounding", () => {
    expect(estimateCostUsd(normalizeUsage(1001, 201), "gpt-4o-mini")).toBeCloseTo(0.00027075, 12);
  });

  it("retains zero for a known model and null for an unpriced model", () => {
    expect(estimateCostUsd(normalizeUsage(0, 0), "gpt-4o-mini")).toBe(0);
    expect(estimateCostUsd(normalizeUsage(200, 30), "unpriced-example")).toBeNull();
  });
});
