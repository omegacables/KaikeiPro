import { describe, expect, it } from "vitest";
import { decodeText, parseCsv } from "./parse-tabular";
import { encodeSjis } from "./sjis";

const bytes = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
const CSV = "取引日,入金額,摘要\r\n2026/12/01,11000,振込 サクラデンキ\r\n2026/12/02,22000,振込 株式会社青葉工業\r\n";

describe("decodeText", () => {
  it("銀行のCSVに多い Shift_JIS を文字化けさせずに読む", () => {
    expect(parseCsv(decodeText(bytes(encodeSjis(CSV).bytes)))[2]).toEqual(["2026/12/02", "22000", "振込 株式会社青葉工業"]);
  });
  it("UTF-8 はそのまま。先頭の印（BOM）は外す", () => {
    expect(decodeText(bytes(new TextEncoder().encode("\uFEFF" + CSV)))).toBe(CSV);
  });
});
