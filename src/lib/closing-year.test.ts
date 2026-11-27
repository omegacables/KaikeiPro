import { describe, it, expect } from "vitest";
import { pickDefaultClosingYear, pickPendingClosingYear } from "./closing-year";

const fy = (id: string, start: string, end: string, status: string) => ({ id, start_date: start, end_date: end, status });

describe("pickDefaultClosingYear", () => {
  it("期末が過ぎてまだ締めていない年度（前期）を開く", () => {
    const rows = [fy("y25", "2025-04-01", "2026-03-31", "open"), fy("y26", "2026-04-01", "2027-03-31", "open")];
    expect(pickDefaultClosingYear(rows, "2026-11-27")?.id).toBe("y25");
  });
  it("前期を締めたあとは、今日を含む年度を開く", () => {
    const rows = [fy("y25", "2025-04-01", "2026-03-31", "locked"), fy("y26", "2026-04-01", "2027-03-31", "open")];
    expect(pickDefaultClosingYear(rows, "2026-11-27")?.id).toBe("y26");
  });
  it("締めていない過去の年度が複数あれば新しい方。年度が無ければ null", () => {
    const rows = [fy("y24", "2024-04-01", "2025-03-31", "open"), fy("y25", "2025-04-01", "2026-03-31", "open")];
    expect(pickDefaultClosingYear(rows, "2026-11-27")?.id).toBe("y25");
    expect(pickDefaultClosingYear([], "2026-11-27")).toBeNull();
  });
  it("今日を含む年度も無ければ、いちばん新しい年度", () => {
    const rows = [fy("y25", "2025-04-01", "2026-03-31", "locked")];
    expect(pickDefaultClosingYear(rows, "2026-11-27")?.id).toBe("y25");
  });
});

describe("pickPendingClosingYear", () => {
  it("期末が過ぎてまだ締めていない年度のうち新しい方。無ければ null（各画面は今の期を開く）", () => {
    const rows = [fy("y24", "2024-04-01", "2025-03-31", "open"), fy("y25", "2025-04-01", "2026-03-31", "closed"), fy("y26", "2026-04-01", "2027-03-31", "open")];
    expect(pickPendingClosingYear(rows, "2026-11-27")?.id).toBe("y25");
    const locked = [fy("y25", "2025-04-01", "2026-03-31", "locked"), fy("y26", "2026-04-01", "2027-03-31", "open")];
    expect(pickPendingClosingYear(locked, "2026-11-27")).toBeNull();
    expect(pickPendingClosingYear([], "2026-11-27")).toBeNull();
  });
});
