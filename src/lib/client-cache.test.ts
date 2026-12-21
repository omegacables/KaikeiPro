import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const getClients = vi.fn();
vi.mock("@/actions/clients", () => ({ getClients: () => getClients() }));
vi.mock("@/actions/loans", () => ({ getStatutoryInterestRates: vi.fn() }));

const row = (name: string) => ({ id: name, name });

describe("会社の一覧のキャッシュ", () => {
  let mod: typeof import("./client-cache");
  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    getClients.mockReset();
    mod = await import("./client-cache");
  });
  afterEach(() => vi.useRealTimers());

  it("ログイン直後に1回失敗しても、少し待って読み直す（「選択中の会社」が出ないままにならない）", async () => {
    getClients.mockRejectedValueOnce(new Error("認証が必要です")).mockResolvedValueOnce([row("A"), row("B")]);
    const p = mod.loadClients();
    await vi.runAllTimersAsync();
    expect((await p).map((c) => c.name)).toEqual(["A", "B"]);
    expect(getClients).toHaveBeenCalledTimes(2);
  });
  it("何度も失敗したら空を返し、次に呼ばれたらもう一度試す", async () => {
    getClients.mockRejectedValue(new Error("x"));
    const p = mod.loadClients();
    await vi.runAllTimersAsync();
    expect(await p).toEqual([]);
    getClients.mockReset().mockResolvedValue([row("A")]);
    expect((await mod.loadClients()).map((c) => c.name)).toEqual(["A"]);
  });
  it("別の人でログインし直したら、前の人の一覧を使わない", async () => {
    mod.setClientCacheUser("u1");
    getClients.mockResolvedValueOnce([row("前の人の会社")]);
    await mod.loadClients();
    mod.setClientCacheUser(null);
    mod.setClientCacheUser("u2");
    getClients.mockResolvedValueOnce([row("A"), row("B")]);
    expect((await mod.loadClients()).map((c) => c.name)).toEqual(["A", "B"]);
  });
  it("読んでいる途中で人が変わったら、前の人の結果は捨てて読み直す", async () => {
    mod.setClientCacheUser("u1");
    let finish: (v: unknown) => void = () => {};
    getClients.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const old = mod.loadClients();
    mod.setClientCacheUser("u2");
    getClients.mockResolvedValue([row("新しい人の会社")]);
    finish([row("前の人の会社")]);
    expect((await old).map((c) => c.name)).toEqual(["新しい人の会社"]);
    expect((await mod.loadClients()).map((c) => c.name)).toEqual(["新しい人の会社"]);
  });
  it("最初にログインした人が決まっただけなら、2回読まない", async () => {
    getClients.mockResolvedValue([row("A")]);
    const p = mod.loadClients();
    mod.setClientCacheUser("u1");
    await p;
    await mod.loadClients();
    expect(getClients).toHaveBeenCalledTimes(1);
  });
});
