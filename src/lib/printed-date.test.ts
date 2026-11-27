import { describe, it, expect } from "vitest";
import { parsePrintedDate, resolvePrintedDate } from "./printed-date";

const REF = "2026-11-25";

describe("parsePrintedDate", () => {
  it("通帳の「26-03-02」は 2026年（平成26年＝2014年と取り違えない）", () => {
    expect(parsePrintedDate("26-03-02", REF)).toBe("2026-03-02");
    expect(parsePrintedDate("26/3/31", REF)).toBe("2026-03-31");
  });
  it("「08.03.02」は令和8年＝2026年（2008年より読み込んだ日に近い）", () => {
    expect(parsePrintedDate("08.03.02", REF)).toBe("2026-03-02");
  });
  it("前の年の分も近い年に読む（25-12-01 → 2025年）", () => {
    expect(parsePrintedDate("25-12-01", REF)).toBe("2025-12-01");
  });
  it("読み込んだ日よりずっと先の日付は選ばない（27-03-02 は2027年・令和27年が先なので、平成27年＝2015年）", () => {
    expect(parsePrintedDate("27-03-02", REF)).toBe("2015-03-02");
  });
  it("読み込んだ日の1か月先までは認める（引落予定日など）", () => {
    expect(parsePrintedDate("26-12-10", REF)).toBe("2026-12-10");
  });
  it("元号つき・4桁の年は書いてあるとおり", () => {
    expect(parsePrintedDate("令和8年3月2日", REF)).toBe("2026-03-02");
    expect(parsePrintedDate("R8.3.2", REF)).toBe("2026-03-02");
    expect(parsePrintedDate("H26.3.2", REF)).toBe("2014-03-02");
    expect(parsePrintedDate("令和元年5月1日", REF)).toBe("2019-05-01");
    expect(parsePrintedDate("2026/03/02", REF)).toBe("2026-03-02");
    expect(parsePrintedDate("２０２６年３月２日", REF)).toBe("2026-03-02");
  });
  it("日付でない・無い日は null", () => {
    expect(parsePrintedDate("前月繰越", REF)).toBe(null);
    expect(parsePrintedDate("26-02-30", REF)).toBe(null);
    expect(parsePrintedDate(null, REF)).toBe(null);
  });
});

describe("resolvePrintedDate", () => {
  it("印字どおりの文字が読めれば AI の日付より優先する", () => {
    expect(resolvePrintedDate("2014-03-02", "26-03-02", REF)).toBe("2026-03-02");
  });
  it("印字どおりの文字が無ければ AI の日付", () => {
    expect(resolvePrintedDate("2026-03-02", null, REF)).toBe("2026-03-02");
    expect(resolvePrintedDate("3月2日", null, REF)).toBe(null);
  });
});
