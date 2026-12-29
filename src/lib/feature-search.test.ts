import { describe, it, expect } from "vitest";
import { searchFeatures, featureHref, FEATURES } from "@/lib/feature-search";

const labels = (q: string, o: Partial<Parameters<typeof searchFeatures>[1]> = {}) =>
  searchFeatures(q, { inClient: true, entityType: "corporation", ...o }).map((f) => f.label);

describe("機能を探す", () => {
  it("名前で探す（頭が当たるものが先）", () => {
    // 画面（消費税の集計）とその中の表（消費税集計表）が上に並ぶ
    expect(labels("消費税").slice(0, 2)).toEqual(expect.arrayContaining(["消費税の集計", "消費税集計表"]));
    expect(labels("消費税")).toEqual(expect.arrayContaining(["消費税申告書", "消費税の設定", "科目別税区分表"]));
  });

  it("ひらがな・カタカナ・ローマ字でも探せる", () => {
    expect(labels("しょうひぜいしゅう")[0]).toBe("消費税集計表");
    expect(labels("ソウカンジョウ")[0]).toBe("総勘定元帳");
    expect(labels("soukanjou")[0]).toBe("総勘定元帳");
  });

  it("言い換えの言葉で探せる（メニューの名前と違っても）", () => {
    expect(labels("内訳")).toContain("総勘定元帳");
    expect(labels("BS")).toContain("貸借対照表");
    expect(labels("家事按分")).toContain("私的利用の按分");
    expect(labels("減価償却")[0]).toBe("固定資産・減価償却");
  });

  it("個人事業主には法人税申告書を、法人には青色申告決算書を出さない", () => {
    expect(labels("申告", { entityType: "individual" })).not.toContain("法人税申告書");
    expect(labels("青色")).not.toContain("青色申告決算書");
    expect(labels("青色", { entityType: "individual" })).toContain("青色申告決算書");
  });

  it("顧問先を選んでいないときは全体の画面だけ", () => {
    expect(labels("仕訳", { inClient: false })).toEqual([]);
    expect(labels("顧問先", { inClient: false })).toEqual(["顧問先一覧", "顧問先からの質問"]);
  });

  it("移る先: 顧問先の中の画面は顧問先の ID をつける", () => {
    const f = FEATURES.find((x) => x.label === "消費税集計表")!;
    expect(featureHref(f, "abc")).toBe("/clients/abc/tax-summary?view=table");
    expect(featureHref(FEATURES.find((x) => x.label === "ダッシュボード")!, "abc")).toBe("/dashboard");
  });

  it("定期仕訳は名前・読み・取引の言葉（家賃・リース料など）で探せる", () => {
    expect(labels("定期")[0]).toBe("定期仕訳");
    expect(labels("teiki")[0]).toBe("定期仕訳");
    expect(labels("家賃")).toContain("定期仕訳");
    expect(labels("リース料")).toContain("定期仕訳");
  });
});

// 画面を足したのに「機能を探す」に入れ忘れると、その画面は探せなくなる。
// メニューと各画面のタブの一覧（ソースの中の定義）を読み、すべて探す対象に入っているか確かめる
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const paths = new Set(FEATURES.map((f) => f.path));
/** ソースの中の { key: "xxx", label: … } の key を、tabsStart から次の ]; までで集める */
const tabKeys = (file: string, tabsStart: string) => {
  const s = src(file);
  const from = s.indexOf(tabsStart);
  const block = s.slice(from, s.indexOf("];", from));
  return [...block.matchAll(/\{\s*key:\s*"([^"]+)"/g)].map((m) => m[1]);
};

describe("機能を探す: 入れ忘れが無いか", () => {
  it("左のメニューの画面（コメントで隠したものを除く）はすべて探せる", () => {
    const menu = src("src/components/layout/sidebar.tsx")
      .split("\n")
      .filter((l) => !l.trim().startsWith("//"))
      .flatMap((l) => [...l.matchAll(/href: "(\/[^"]+)"/g)].map((m) => m[1]));
    expect(menu.length).toBeGreaterThan(20);
    expect(menu.filter((h) => !paths.has(h))).toEqual([]);
  });
  it("会社の設定のタブはすべて探せる", () => {
    const keys = tabKeys("src/app/(dashboard)/clients/[id]/settings/page.tsx", "const tabs");
    expect(keys.filter((k) => !paths.has(`/settings?tab=${k}`))).toEqual([]);
  });
  it("試算表・財務諸表のタブはすべて探せる", () => {
    const keys = tabKeys("src/app/(dashboard)/clients/[id]/statements/page.tsx", "{ key: \"trial_balance\"");
    expect(keys.filter((k) => !paths.has(`/statements?tab=${k}`))).toEqual([]);
  });
  it("帳簿閲覧のタブはすべて探せる（税区分別は消費税の集計の画面に移したので除く）", () => {
    const keys = tabKeys("src/app/(dashboard)/clients/[id]/ledgers/ledger-browser.tsx", "{ key: \"journal\"").filter((k) => k !== "tax");
    expect(keys.filter((k) => !paths.has(`/ledgers?tab=${k}`))).toEqual([]);
  });
  it("証憑管理のタブはすべて探せる", () => {
    const keys = tabKeys("src/app/(dashboard)/clients/[id]/documents/page.tsx", "const tabs");
    expect(keys.filter((k) => !paths.has(`/documents?tab=${k}`))).toEqual([]);
  });
  it("マイアカウントのタブはすべて探せる", () => {
    const f = "src/app/(dashboard)/settings/page.tsx";
    const keys = [...tabKeys(f, "const firmTabs"), ...tabKeys(f, "const clientTabs")];
    expect(keys.filter((k) => !paths.has(`~/settings?tab=${k}`))).toEqual([]);
  });
  it("見られない人には出さない（顧問先の人に事務所の画面・システム管理者以外に事務所管理）", () => {
    expect(labels("事務所", { role: "client", inClient: false })).not.toContain("事務所情報");
    expect(labels("税理士事務所管理", { role: "staff", inClient: false })).toEqual([]);
    expect(labels("税理士事務所管理", { role: "super_admin", inClient: false })).toEqual(["税理士事務所管理"]);
  });
  it("帳簿の名前で探せる", () => {
    expect(labels("現金出納帳")[0]).toBe("現金出納帳");
    expect(labels("固定資産台帳")[0]).toBe("固定資産台帳");
    expect(labels("APIキー")).toContain("外部連携（APIキー）");
    // ローマ字は名前の途中でも（3文字から）
    expect(labels("suitou")).toEqual(expect.arrayContaining(["現金出納帳", "預金出納帳"]));
  });
});
