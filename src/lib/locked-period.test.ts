import { describe, it, expect } from "vitest";
import { isInLockedPeriod, lockedEntryMessage } from "./locked-period";

const locked = [{ startDate: "2025-04-01", endDate: "2026-03-31" }];

describe("isInLockedPeriod", () => {
  it("締めた年度の初日・末日を含めて判定する", () => {
    expect(isInLockedPeriod("2025-04-01", locked)).toBe(true);
    expect(isInLockedPeriod("2026-03-31", locked)).toBe(true);
    expect(isInLockedPeriod("2026-04-01", locked)).toBe(false);
    expect(isInLockedPeriod("2025-03-31", locked)).toBe(false);
    expect(isInLockedPeriod("2025-10-01", [])).toBe(false);
  });
  it("締めた年度の仕訳には期間とロック解除の案内を出す", () => {
    expect(lockedEntryMessage("2026-03-28", locked)).toContain("2025-04-01 〜 2026-03-31");
    expect(lockedEntryMessage("2026-04-02", locked)).toBeNull();
  });
});
