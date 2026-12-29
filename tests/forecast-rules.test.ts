// The rules that keep a forecast checkable and stop hindsight leaking into scores.
import { describe, expect, it } from "vitest";
import { checkResolvable } from "../packages/core/src/tree.js";
import { isFrozen, stateFromConfirmation } from "../packages/core/src/greening.js";
import { applyCalibration } from "../packages/core/src/calibration.js";
import { horizonEndOfDay } from "../packages/db/src/horizon.js";

const GOOD_TEST = "TRUE if Brent closes above 95 on ICE on or before the horizon";
const reason = (outcome: string, test = GOOD_TEST, horizon?: string) => {
  const r = checkResolvable(outcome, test, horizon);
  return r.ok ? "ok" : r.reason;
};

describe("a forecast must be checkable", () => {
  it("accepts a specific outcome with a named, measurable test", () => {
    expect(reason("Brent closes above $95")).toBe("ok");
  });
  it("rejects hedges, but not the month of May", () => {
    expect(reason("Oil may rise above $95")).toMatch(/hedged/);
    expect(reason("Brent closes above $95 by May 2027")).toBe("ok");
  });
  it("rejects outcomes that cover both directions", () => {
    expect(reason("Inflation rises or falls sharply")).toBe("two-sided outcome");
  });
  it("rejects tests that name nothing observable", () => {
    expect(reason("Tensions escalate", "TRUE if several countries announce new measures")).toMatch(/vague/);
    expect(reason("A deal is signed", "TRUE if the outcome is reported by 2027")).toMatch(/no observable/);
  });
  it("rejects deadlines too far away to check", () => {
    expect(reason("Brent closes above $95", GOOD_TEST, "2099-01-01")).toMatch(/horizon/);
  });
});

describe("a forecast stops moving at its deadline", () => {
  const live = { resolved: null, state: "greening", mergedInto: null };
  it("freezes after the deadline and stays open before it", () => {
    expect(isFrozen({ ...live, horizon: new Date(Date.now() - 1000) })).toBe(true);
    expect(isFrozen({ ...live, horizon: new Date(Date.now() + 60_000) })).toBe(false);
  });
  it("freezes once resolved or merged", () => {
    expect(isFrozen({ ...live, resolved: true, horizon: null })).toBe(true);
    expect(isFrozen({ ...live, mergedInto: "N-1", horizon: null })).toBe(true);
  });
  it("treats a deadline date as the end of that day", () => {
    expect(horizonEndOfDay(new Date("2026-09-30")).toISOString()).toBe("2026-09-30T23:59:59.999Z");
    expect(horizonEndOfDay(new Date("2026-09-30T14:00:00Z")).toISOString()).toBe("2026-09-30T14:00:00.000Z");
  });
});

describe("calibration", () => {
  const map = (a: number, b: number) => ({ a, b }) as Parameters<typeof applyCalibration>[1];
  it("leaves the score alone when there is no fitted map", () => {
    expect(applyCalibration(0.7, null)).toBeCloseTo(0.7);
    expect(applyCalibration(0.7, map(1, 0))).toBeCloseTo(0.7);
  });
  it("a zero slope gives everyone the base rate", () => {
    expect(applyCalibration(0.9, map(0, -1))).toBeCloseTo(applyCalibration(0.1, map(0, -1)));
  });
  it("keeps the order of forecasts", () => {
    expect(applyCalibration(0.8, map(0.6, -0.5))).toBeGreaterThan(applyCalibration(0.4, map(0.6, -0.5)));
  });
});

it("a fragile forecast is not shown as corroborated", () => {
  expect(stateFromConfirmation(0.95, null, null, 0.1)).not.toBe(stateFromConfirmation(0.95, null, null, 0.9));
});
