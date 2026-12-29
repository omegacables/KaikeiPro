import { afterEach, describe, expect, it, vi } from "vitest";
import { BankApiError, gmoAccounts, gmoAllowed, gmoAuthorizeUrl, gmoConfig, gmoExchangeCode, gmoRefresh, gmoTransactions, type GmoTransaction } from "./gmo-aozora";
import { byMonth, nextDay, syncFrom, toBankLines, validStartDate } from "./lines";
import { seal, unseal } from "./seal";

const env = { GMO_AOZORA_CLIENT_ID: "id", GMO_AOZORA_CLIENT_SECRET: "se:cret", GMO_AOZORA_REDIRECT_URI: "https://example.test/cb", GMO_AOZORA_API_BASE: "https://bank.test/api/" };
const cfg = gmoConfig(env)!;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const stub = (...res: Response[]) => {
  const f = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  for (const r of res) f.mockResolvedValueOnce(r);
  vi.stubGlobal("fetch", f);
  return f;
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tx = (o: Partial<GmoTransaction>): GmoTransaction => ({ transactionDate: "2026-12-01", transactionType: "1", amount: "100", balance: "100", ...o });

describe("設定", () => {
  it("1つでも欠けていれば使わない", () => {
    expect(gmoConfig({ ...env, GMO_AOZORA_CLIENT_SECRET: " " })).toBeNull();
    expect(cfg.base).toBe("https://bank.test/api");
  });
  it("並べた会社だけ使える。何も無ければどの会社も使えない", () => {
    expect(gmoAllowed("a", { GMO_AOZORA_ALLOWED_CLIENTS: "b, a" })).toBe(true);
    expect(gmoAllowed("c", { GMO_AOZORA_ALLOWED_CLIENTS: "b, a" })).toBe(false);
    expect(gmoAllowed("", { GMO_AOZORA_ALLOWED_CLIENTS: "" })).toBe(false);
  });
});

describe("銀行とのやり取り", () => {
  it("許可の画面のURL。求めるのは口座情報を見る権限だけ", () => {
    const u = new URL(gmoAuthorizeUrl(cfg, "st"));
    expect(u.origin + u.pathname).toBe("https://bank.test/api/auth/v1/authorization");
    expect(Object.fromEntries(u.searchParams)).toEqual({ response_type: "code", scope: "private:account", client_id: "id", state: "st", redirect_uri: "https://example.test/cb" });
  });
  it("トークンをもらう", async () => {
    const f = stub(json({ access_token: "A", refresh_token: "R", expires_in: 2592000 }));
    const t = await gmoExchangeCode(cfg, "code1");
    expect(t).toMatchObject({ accessToken: "A", refreshToken: "R" });
    expect(Math.round((t.expiresAt.getTime() - Date.now()) / 86_400_000)).toBe(30);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://bank.test/api/auth/v1/token");
    expect((init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from("id:se:cret").toString("base64")}`);
    expect(Object.fromEntries(new URLSearchParams(init.body as string))).toEqual({ grant_type: "authorization_code", code: "code1", redirect_uri: "https://example.test/cb" });
  });
  it("更新用のトークンが切れていたら、つなぎ直し", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stub(json({ error: "invalid_grant" }, 400));
    await expect(gmoRefresh(cfg, "x")).rejects.toMatchObject({ kind: "reauth" });
  });
  it("401 はつなぎ直し・503 はあとで・つながらないときもあとで", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stub(json({ errorCode: "W" }, 401), json({}, 503));
    await expect(gmoAccounts(cfg, "A")).rejects.toMatchObject({ kind: "reauth" });
    await expect(gmoAccounts(cfg, "A")).rejects.toMatchObject({ kind: "busy" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("net")));
    await expect(gmoAccounts(cfg, "A")).rejects.toBeInstanceOf(BankApiError);
  });
  it("円の普通預金だけを残す", async () => {
    stub(json({ accounts: [{ accountId: "1", accountTypeCode: "01", accountNumber: "1234567" }, { accountId: "2", accountTypeCode: "11" }, { accountId: "3", accountTypeCode: "02" }] }));
    expect((await gmoAccounts(cfg, "A")).map((a) => a.accountId)).toEqual(["1", "3"]);
  });
  it("明細は続きがなくなるまで取る", async () => {
    const f = stub(json({ hasNext: true, nextItemKey: "k1", transactions: [tx({ itemKey: "a" })] }), json({ hasNext: false, transactions: [tx({ itemKey: "b" })] }));
    expect((await gmoTransactions(cfg, "A", "acc", "2026-12-01", "2026-12-29")).map((t) => t.itemKey)).toEqual(["a", "b"]);
    expect(new URL(f.mock.calls[1][0]).searchParams.get("nextItemKey")).toBe("k1");
    expect((f.mock.calls[0][1].headers as Record<string, string>)["x-access-token"]).toBe("A");
  });
  it("続きの印が進まないときは、途中までの明細を返さずに止める", async () => {
    stub(json({ hasNext: true, nextItemKey: "k1", transactions: [] }), json({ hasNext: true, nextItemKey: "k1", transactions: [] }));
    await expect(gmoTransactions(cfg, "A", "acc", "2026-12-01", "2026-12-29")).rejects.toThrow("続き");
  });
});

describe("明細の行", () => {
  it("入金はプラス、出金はマイナス。金額に符号があっても同じ", () => {
    const { lines, gap } = toBankLines("acc", [tx({ amount: "1000", balance: "1000", itemKey: "1", remarks: " カ）テスト " }), tx({ transactionType: "2", amount: "300", balance: "700", itemKey: "2" }), tx({ transactionType: "2", amount: "-200", balance: "500", itemKey: "3" })]);
    expect(lines.map((l) => l.amount)).toEqual([1000, -300, -200]);
    expect(lines[0]).toMatchObject({ key: "gmo_aozora:acc:1", description: "カ）テスト", balance: 1000 });
    expect(gap).toBe(false);
  });
  it("残高がつながらなければ知らせる。向きが逆のときは残高に合わせる", () => {
    expect(toBankLines("a", [tx({ balance: "100" }), tx({ amount: "50", balance: "999" })]).gap).toBe(true);
    const r = toBankLines("a", [tx({ balance: "100" }), tx({ transactionType: "1", amount: "30", balance: "70" })]);
    expect([r.lines[1].amount, r.gap]).toEqual([-30, false]);
  });
  it("明細キーが無くても、取り直せば同じ鍵になり、同じ内容の2件は分かれる", () => {
    const txs = [tx({ amount: "0", balance: "5" }), tx({ amount: "0", balance: "5" })];
    const a = toBankLines("a", txs).lines.map((l) => l.key);
    expect(new Set(a).size).toBe(2);
    expect(toBankLines("a", txs).lines.map((l) => l.key)).toEqual(a);
  });
  it("読めない金額・日付・種別は、黙って飛ばさずに止める", () => {
    expect(() => toBankLines("a", [tx({ amount: "1.5" })])).toThrow();
    expect(() => toBankLines("a", [tx({ amount: "" , balance: "x" })])).toThrow();
    expect(() => toBankLines("a", [tx({ transactionDate: "20261201" })])).toThrow();
    expect(() => toBankLines("a", [tx({ transactionType: "3" })])).toThrow();
  });
  it("月ごとに分ける", () => {
    const { lines } = toBankLines("a", [tx({ transactionDate: "2026-11-30", balance: "100" }), tx({ balance: "200" })]);
    expect([...byMonth(lines).keys()]).toEqual(["2026-11", "2026-12"]);
  });
  it("取り込む期間は、前回の7日前から。始める日より前には戻らない", () => {
    expect(syncFrom("2026-10-31", null)).toBe("2026-10-31");
    expect(syncFrom("2026-10-31", "2026-12-29")).toBe("2026-12-22");
    expect(syncFrom("2026-12-27", "2026-12-29")).toBe("2026-12-27");
    expect(nextDay("2026-12-31")).toBe("2027-01-01");
  });
  it("始める日の確かめ", () => {
    expect(validStartDate("2026-12-29", "2026-12-29")).toBe(true);
    for (const d of ["2026-12-30", "2026-02-30", "2010-01-01", "x", ""]) expect(validStartDate(d, "2026-12-29")).toBe(false);
  });
});

describe("トークンの暗号", () => {
  it("戻せる。鍵・会社が違う、書き換えられたときは開かない", () => {
    const s = seal("token", "secret", "gmo:A");
    expect(s).not.toContain("token");
    expect(unseal(s, "secret", "gmo:A")).toBe("token");
    expect(unseal(s, "other", "gmo:A")).toBeNull();
    expect(unseal(s, "secret", "gmo:B")).toBeNull();
    expect(unseal(s.slice(0, -2) + (s.endsWith("AA") ? "BB" : "AA"), "secret", "gmo:A")).toBeNull();
    expect(unseal("こわれた", "secret", "gmo:A")).toBeNull();
    expect(seal("token", "secret", "gmo:A")).not.toBe(s);
  });
});
