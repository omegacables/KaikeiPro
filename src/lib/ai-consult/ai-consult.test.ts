import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConsultError, replayable, runConsult, type ConsultInput } from "./engine";
import { affordableOutput, meter, usagePercent } from "./pricing";
import { companyContext, consultRules, threadTitle, toTurns } from "./prompt";

describe("使用量と金額", () => {
  it("トークンの種類ごとの単価で計算する", () => {
    const r = meter("claude-opus-5-6", { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 2000 });
    expect(r.usd).toBeCloseTo((1000 * 4 + 500 * 20 + 10_000 * 0.2 + 2000 * 5) / 1e6, 10);
  });
  it("別のモデルが答え直したときは、断った分も足す", () => {
    const r = meter("claude-opus-4-8", {
      input_tokens: 412,
      output_tokens: 264,
      iterations: [
        { type: "message", model: "claude-opus-5-6", input_tokens: 535, output_tokens: 10 },
        { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 412, output_tokens: 264 },
      ],
    });
    expect(r.tokens).toMatchObject({ input: 947, output: 274 });
    expect(r.usd).toBeCloseTo((535 * 4 + 10 * 20 + 412 * 5 + 264 * 25) / 1e6, 10);
  });
  it("知らないモデルは高い方で数える", () => {
    expect(meter("claude-new", { input_tokens: 1e6, output_tokens: 0 }).usd).toBe(5);
  });
  it("利用率は、使い始めで1％・使い切るまで99％", () => {
    expect([usagePercent(0, 5), usagePercent(0.001, 5), usagePercent(2.1, 5), usagePercent(4.99, 5), usagePercent(6, 5), usagePercent(0, 0)]).toEqual([0, 1, 42, 99, 100, 100]);
  });
  it("残りの額で書ける長さだけにする", () => {
    expect(affordableOutput(1, 0.02, 6000)).toBe(6000);
    expect(affordableOutput(0.05, 0.02, 6000)).toBe(1500);
    expect(affordableOutput(0.01, 0.02, 6000)).toBe(0);
  });
});

describe("AIに渡す文", () => {
  it("税理士がいるときだけ、下書きの道具を案内する", () => {
    expect(consultRules(true)).toContain("prepare_for_advisor");
    expect(consultRules(false)).not.toContain("prepare_for_advisor");
  });
  it("帳簿を見せないときは、数字を入れない", () => {
    const c = { entityType: "corporation" as const, industry: null, taxStatus: "免税事業者", hasAdvisor: false };
    expect(companyContext(c, null)).toContain("帳簿の数字は渡されていない");
    const text = companyContext(c, { period: { start: "2026-04-01", end: "2027-03-31" }, balances: [{ name: "消耗品費", category: "expense", amount: 12345 }, { name: "雑費", category: "expense", amount: 0 }], months: [], reviewCount: 2 });
    expect(text).toContain("消耗品費 12,345円");
    expect(text).not.toContain("雑費");
    expect(text).toContain("確かめ待ちの仕訳が2件");
  });
  it("やり取りは相手の発言から始め、税理士の返事も渡す", () => {
    const t = toTurns([{ role: "assistant", content: "a" }, { role: "user", content: "b" }, { role: "advisor", content: "c" }, { role: "user", content: "d" }]);
    expect(t.map((x) => x.role)).toEqual(["user", "user", "user"]);
    expect(t[1].content).toContain("税理士からの返事");
  });
  it("題は30字まで", () => expect(threadTitle("あ".repeat(40))).toBe(`${"あ".repeat(30)}…`));
});

// ---- Claude の代わりをする手元のサーバー ----
type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: unknown };
type Reply = { status?: number; blocks?: Block[]; stop?: string; cutAfter?: number };
let server: Server;
let replies: Reply[] = [];
let requests: { max_tokens: number; messages: { role: string; content: unknown }[]; tools?: { name: string }[]; tool_choice?: { type: string }; fallbacks?: unknown }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      requests.push(JSON.parse(body));
      const r = replies.shift() ?? { blocks: [{ type: "text", text: "はい" }] };
      if (r.status) {
        res.writeHead(r.status, { "content-type": "application/json", "x-should-retry": "false" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "x" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (o: { type: string } & Record<string, unknown>) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
      send({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } });
      (r.blocks ?? []).forEach((b, index) => {
        send({ type: "content_block_start", index, content_block: b.type === "text" ? { type: "text", text: "" } : { type: "tool_use", id: `t${index}`, name: b.name, input: {} } });
        send({ type: "content_block_delta", index, delta: b.type === "text" ? { type: "text_delta", text: b.text } : { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
        send({ type: "content_block_stop", index });
      });
      if (r.cutAfter !== undefined) {
        setTimeout(() => res.destroy(), 20);
        return;
      }
      send({ type: "message_delta", delta: { stop_reason: r.stop ?? "end_turn", stop_sequence: null }, usage: { input_tokens: 100, output_tokens: 50 } });
      send({ type: "message_stop" });
      res.end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  delete process.env.ANTHROPIC_BASE_URL;
  server.close();
});
beforeEach(() => {
  replies = [];
  requests = [];
});

const ask = (over: Partial<ConsultInput> = {}) => {
  let streamed = "";
  const p = runConsult({ apiKey: "test", rules: "R", context: "C", turns: [{ role: "user", content: "質問" }], budgetUsd: 0.35, searchEntries: async () => "2026-12-01 タクシー", hasAdvisor: true, onText: (d) => (streamed += d), onSearch: () => {}, ...over });
  return p.then((r) => ({ ...r, streamed }));
};
const ONE = (100 * 4 + 50 * 20) / 1e6;

describe("Claude とのやり取り", () => {
  it("返事を流し、使った額を返す", async () => {
    replies = [{ blocks: [{ type: "text", text: "会議費です。" }] }];
    const r = await ask();
    expect(r).toMatchObject({ text: "会議費です。", streamed: "会議費です。", ended: "ok", advisor: null });
    expect(r.usd).toBeCloseTo(ONE, 10);
    expect(requests[0].fallbacks).toBe("default");
  });
  it("帳簿を調べてから答え、2回分を足す", async () => {
    replies = [{ blocks: [{ type: "tool_use", name: "search_entries", input: { keyword: "タクシー", from: "まちがい" } }], stop: "tool_use" }, { blocks: [{ type: "text", text: "1件です。" }] }];
    let q: unknown;
    const r = await ask({ searchEntries: async (x) => ((q = x), "結果") });
    expect(q).toEqual({ keyword: "タクシー", account: undefined, from: undefined, to: undefined });
    expect(r.text).toBe("1件です。");
    expect(r.usd).toBeCloseTo(ONE * 2, 10);
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain("結果");
  });
  it("税理士への下書きは、返事の文には入れず別に返す", async () => {
    replies = [{ blocks: [{ type: "tool_use", name: "prepare_for_advisor", input: { question: "Q", draft: "結論は30万円" } }], stop: "tool_use" }, { blocks: [{ type: "text", text: "一般には…" }] }];
    const r = await ask();
    expect(r.advisor).toEqual({ question: "Q", draft: "結論は30万円" });
    expect(r.text + r.streamed).not.toContain("30万円");
  });
  it("許していない道具は渡さず、呼ばれても動かさない", async () => {
    replies = [{ blocks: [{ type: "tool_use", name: "prepare_for_advisor", input: { question: "Q", draft: "D" } }], stop: "tool_use" }];
    const r = await ask({ hasAdvisor: false, searchEntries: null });
    expect(requests[0].tools).toBeUndefined();
    expect(r.advisor).toBeNull();
  });
  it("道具を呼び続けても4回で止める", async () => {
    const loop: Reply = { blocks: [{ type: "tool_use", name: "search_entries", input: {} }], stop: "tool_use" };
    replies = [loop, loop, loop, { blocks: [{ type: "text", text: "ここまで" }] }];
    await ask();
    expect(requests.map((r) => r.tool_choice?.type)).toEqual(["auto", "auto", "auto", "none"]);
  });
  it("残りの額が少なければ、返事を短くするか、始めない", async () => {
    await ask({ budgetUsd: 0.06 });
    expect(requests[0].max_tokens).toBeLessThan(3000);
    requests = [];
    expect((await ask({ budgetUsd: 0.02 })).ended).toBe("budget");
    expect(requests).toHaveLength(0);
  });
  it("断られたときと、長すぎて切れたときを分ける", async () => {
    replies = [{ blocks: [], stop: "refusal" }, { blocks: [{ type: "text", text: "途中" }], stop: "max_tokens" }];
    expect((await ask()).ended).toBe("refused");
    expect((await ask()).ended).toBe("cut");
  });
  it("始まる前の失敗は0円、途中で切れたら使った分を数える", async () => {
    replies = [{ status: 401 }, { status: 529 }, { blocks: [{ type: "text", text: "とちゅう" }], cutAfter: 1 }];
    const errors: ConsultError[] = [];
    for (let i = 0; i < 3; i++) await ask().catch((e) => errors.push(e));
    expect(errors.map((e) => e instanceof ConsultError)).toEqual([true, true, true]);
    expect(errors[0].message).toContain("設定");
    expect(errors[1].message).toContain("混み合って");
    expect([errors[0].usd, errors[1].usd]).toEqual([0, 0]);
    expect(errors[2].usd).toBeGreaterThan(0);
  });
  it("引き継ぐ前の考えと道具の呼び出しは送り返さない", () => {
    const blocks = [{ type: "thinking" }, { type: "text" }, { type: "tool_use" }, { type: "fallback" }, { type: "tool_use" }] as never;
    expect(replayable(blocks).map((b) => b.type)).toEqual(["text", "fallback", "tool_use"]);
  });
});
