import { describe, expect, it } from "vitest";
import { estimateCostUsd, normalizeUsage } from "./token-usage.js";

describe("estimateCostUsd", () => {
  it("preserves costs smaller than the display precision", () => {
    expect(estimateCostUsd(normalizeUsage(200, 30), "gpt-4o-mini")).toBeCloseTo(0.000048, 12);
  });

  it("keeps higher-cost estimates without premature rounding", () => {
    expect(estimateCostUsd(normalizeUsage(1001, 201), "gpt-4o-mini")).toBeCloseTo(0.00027075, 12);
  });

  it("uses explicit custom rates for unknown and built-in model names", () => {
    const usage = normalizeUsage(200, 30);
    expect(estimateCostUsd(usage, "custom/model", {
      inputUsdPerMillionTokens: 0.1,
      outputUsdPerMillionTokens: 0.2,
    })).toBeCloseTo(0.000026, 12);
    expect(estimateCostUsd(usage, "gpt-4o-mini", {
      inputUsdPerMillionTokens: 0,
      outputUsdPerMillionTokens: 0,
    })).toBe(0);
  });

  it("retains zero for a known model and null for an unpriced model", () => {
    expect(estimateCostUsd(normalizeUsage(0, 0), "gpt-4o-mini")).toBe(0);
    expect(estimateCostUsd(normalizeUsage(200, 30), "unpriced-example")).toBeNull();
  });
});
