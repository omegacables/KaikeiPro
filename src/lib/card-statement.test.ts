import { describe, it, expect } from "vitest";
import { parseCardStatement } from "./card-statement";

const want = [
  { date: "2026-03-02", description: "テストクラウド サーバー利用料", amount: 11000 },
  { date: "2026-03-08", description: "テスト書店 業界誌", amount: 3300 },
];

describe("parseCardStatement", () => {
  it("カンマ区切りのテキスト", () => {
    expect(parseCardStatement("2026-03-02,テストクラウド サーバー利用料,11000\n2026-03-08,テスト書店 業界誌,3300\n")).toEqual(want);
  });
  it("Numbers・Excel からコピーした表（タブ区切り・スラッシュの日付・桁区切りの金額）", () => {
    expect(parseCardStatement("2026/3/2\tテストクラウド サーバー利用料\t11,000\r\n2026/03/08\tテスト書店 業界誌\t¥3,300")).toEqual(want);
  });
  it("見出しの行・空の行は飛ばす。金額に桁区切りがあっても引用符の中なら1列", () => {
    expect(parseCardStatement('利用日,利用店舗,利用金額\n\n2026年3月2日,テストクラウド サーバー利用料,"11,000"\n2026-03-08,テスト書店 業界誌,3300円')).toEqual(want);
  });
  it("ありえない日付・金額でない行は読まない", () => {
    expect(parseCardStatement("2026-02-30,どこか,100\n2026-03-01,どこか,不明")).toEqual([]);
  });
});
