import { describe, expect, it } from "vitest";
import { estimateCostUsd, normalizeUsage } from "./token-usage.js";

describe("OpenAI token pricing", () => {
  const millionEach = normalizeUsage(1_000_000, 1_000_000);

  it.each([
    ["gpt-4o-mini", 0.15, 0.6],
    ["gpt-4o-mini-2024-07-18", 0.15, 0.6],
    ["gpt-4o", 2.5, 10],
    ["gpt-4o-2024-05-13", 5, 15],
    ["gpt-4o-2024-08-06", 2.5, 10],
    ["gpt-4o-2024-11-20", 2.5, 10],
    ["gpt-4.1", 2, 8],
    ["gpt-4.1-2025-04-14", 2, 8],
    ["gpt-4.1-mini", 0.4, 1.6],
    ["gpt-4.1-mini-2025-04-14", 0.4, 1.6],
    ["gpt-4.1-nano", 0.1, 0.4],
    ["gpt-4.1-nano-2025-04-14", 0.1, 0.4],
    ["gpt-5", 1.25, 10],
    ["gpt-5-2025-08-07", 1.25, 10],
    ["gpt-5-mini", 0.25, 2],
    ["gpt-5-mini-2025-08-07", 0.25, 2],
    ["gpt-5-nano", 0.05, 0.4],
    ["gpt-5-nano-2025-08-07", 0.05, 0.4],
    ["GPT-5-NANO", 0.05, 0.4],
  ] as const)("prices %s using its explicit standard text rate", (model, input, output) => {
    expect(estimateCostUsd(normalizeUsage(1_000_000, 0), model)).toBeCloseTo(input);
    expect(estimateCostUsd(normalizeUsage(0, 1_000_000), model)).toBeCloseTo(output);
  });

  it.each([
    "gpt-5-pro-unlisted",
    "gpt-5.9",
    "gpt-5-nano-2099-01-01",
    "gpt-4o-mini-audio-preview",
    "gpt-4o-realtime-preview",
    "gpt-4.1-custom",
  ])("does not guess a family rate for %s", (model) => {
    expect(estimateCostUsd(millionEach, model)).toBeNull();
  });

  it("leaves non-OpenAI pricing unchanged", () => {
    expect(estimateCostUsd(millionEach, "claude-sonnet-4")).toBe(18);
    expect(estimateCostUsd(millionEach, "gemini-2.0-flash")).toBe(0.375);
  });
});
