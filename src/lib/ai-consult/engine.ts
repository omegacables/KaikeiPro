/**
 * Claude に相談を送り、返事を少しずつ受け取る。枠を超えないよう、送るたびに残りの額から返事の長さを決める。
 * データベースには触らない（道具の中身・記録は呼び出し側が渡す）。サーバーからだけ使う。
 */

import Anthropic from "@anthropic-ai/sdk";
import { CONSULT_MODEL, MAX_OUTPUT, MIN_OUTPUT, NO_TOKENS, addMeter, affordableOutput, estimateInputUsd, meter, type Tokens } from "./pricing";
import type { Turn } from "./prompt";

type Beta = Anthropic.Beta.Messages.BetaMessageParam;
type Block = Anthropic.Beta.Messages.BetaContentBlock;

export type EntryQuery = { keyword?: string; account?: string; from?: string; to?: string };
export type AdvisorDraft = { question: string; draft: string };

export type ConsultInput = {
  apiKey: string;
  /** 会社が違っても変わらない指示 */
  rules: string;
  /** 会社と今日の情報 */
  context: string;
  turns: Turn[];
  budgetUsd: number;
  /** 仕訳を探す道具。渡さない設定のときは null */
  searchEntries: ((q: EntryQuery) => Promise<string>) | null;
  hasAdvisor: boolean;
  onText: (delta: string) => void;
  /** 帳簿を調べ始めたとき（画面の「考え中」の言葉を変える） */
  onSearch: () => void;
};

export type ConsultResult = {
  text: string;
  advisor: AdvisorDraft | null;
  model: string;
  tokens: Tokens;
  usd: number;
  ended: "ok" | "refused" | "cut" | "budget";
};

/** 途中で失敗しても、そこまでに使った量を記録できるように持たせる */
export class ConsultError extends Error {
  constructor(message: string, readonly tokens: Tokens, readonly usd: number, readonly cause_: unknown) {
    super(message);
  }
}

const SEARCH_TOOL: Anthropic.Beta.Messages.BetaTool = {
  name: "search_entries",
  description:
    "この会社の仕訳を探して、日付・摘要・科目・金額を新しい順に最大30件返す。「先月の交際費は何に使ったか」「タクシー代はどの科目に入っているか」など、残高だけでは答えられないときに使う。",
  input_schema: {
    type: "object",
    properties: {
      keyword: { type: "string", description: "摘要に含まれる言葉。例: タクシー" },
      account: { type: "string", description: "科目名。例: 接待交際費" },
      from: { type: "string", description: "この日から（YYYY-MM-DD）" },
      to: { type: "string", description: "この日まで（YYYY-MM-DD）" },
    },
    additionalProperties: false,
  },
  eager_input_streaming: true,
};

const ADVISOR_TOOL: Anthropic.Beta.Messages.BetaTool = {
  name: "prepare_for_advisor",
  description:
    "この会社の個別の税務の判断が要る質問を、顧問の税理士の確認に回すための下書きを作る。相手が画面のボタンを押すと税理士に届く。下書きは税理士だけが読み、相手には見えない。一般的な質問では使わない。",
  input_schema: {
    type: "object",
    properties: {
      question: { type: "string", description: "税理士に聞きたいことの要約（です・ます調。前提の事実と金額を含める。300字まで）" },
      draft: { type: "string", description: "税理士が直して使う回答の下書き（考え方・確かめる点・足りない情報。800字まで）" },
    },
    required: ["question", "draft"],
    additionalProperties: false,
  },
  eager_input_streaming: true,
};

const MAX_ROUNDS = 4;

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const day = (v: unknown): string | undefined => (typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v) ? v : undefined);

/** 別のモデルに引き継がれたあとは、引き継ぐ前の考えと道具の呼び出しを送り返さない */
export function replayable(content: Block[]): Block[] {
  const last = content.map((b) => b.type).lastIndexOf("fallback");
  return content.filter((b, i) => i >= last || !["thinking", "redacted_thinking", "tool_use"].includes(b.type));
}

/** Claude の失敗を、利用者に見せる日本語にする */
export function friendlyError(e: unknown): string {
  if (e instanceof Anthropic.APIConnectionError) return "AIにつながりませんでした。少し待ってから、もう一度送ってください。";
  if (e instanceof Anthropic.APIError) {
    if (e.status === 401 || e.status === 403) return "AIの設定に問題があり、答えられません。管理者に知らせてください。";
    if (/credit balance/i.test(e.message)) return "AIの利用料の残高が足りず、答えられません。管理者に知らせてください。";
    if (e.status === 429 || (e.status ?? 0) >= 500) return "AIが混み合っています。少し待ってから、もう一度送ってください。";
  }
  return "AIの返事を受け取れませんでした。もう一度送ってください。";
}

export async function runConsult(input: ConsultInput): Promise<ConsultResult> {
  const client = new Anthropic({ apiKey: input.apiKey, maxRetries: 1, timeout: 100_000 });
  const tools = [...(input.searchEntries ? [SEARCH_TOOL] : []), ...(input.hasAdvisor ? [ADVISOR_TOOL] : [])];
  const messages: Beta[] = input.turns.map((t) => ({ role: t.role, content: t.content }));
  let used = { tokens: NO_TOKENS, usd: 0 };
  let text = "";
  let advisor: AdvisorDraft | null = null;
  let model: string = CONSULT_MODEL;
  const done = (ended: ConsultResult["ended"]): ConsultResult => ({ text: text.trim(), advisor, model, ...used, ended });

  for (let round = 1; ; round++) {
    const chars = input.rules.length + input.context.length + JSON.stringify(tools).length + JSON.stringify(messages).length;
    const inputUsd = estimateInputUsd(chars);
    const maxTokens = affordableOutput(input.budgetUsd - used.usd, inputUsd, MAX_OUTPUT);
    if (maxTokens < MIN_OUTPUT) return done("budget");

    let message: Anthropic.Beta.Messages.BetaMessage;
    let started = false;
    try {
      const stream = client.beta.messages.stream({
        model: CONSULT_MODEL,
        max_tokens: maxTokens,
        betas: ["server-side-fallback-2026-07-01"],
        // 安全の仕組みに誤って断られたときは、別の Claude が答え直す
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: "medium" },
        system: [
          { type: "text", text: input.rules },
          { type: "text", text: input.context, cache_control: { type: "ephemeral" } },
        ],
        ...(tools.length ? { tools, tool_choice: { type: round < MAX_ROUNDS ? "auto" : "none" } as const } : {}),
        messages,
      });
      stream.on("streamEvent", (ev) => {
        started = true;
        if (ev.type === "content_block_start" && ev.content_block.type === "text" && text) {
          text += "\n\n";
          input.onText("\n\n");
        }
        if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
          text += ev.delta.text;
          input.onText(ev.delta.text);
        }
      });
      message = await stream.finalMessage();
    } catch (e) {
      // 返事が始まってから切れたときは、送った分と書かれた分がかかっている
      const lost = started ? inputUsd + estimateInputUsd(text.length) * 4 : 0;
      throw new ConsultError(friendlyError(e), used.tokens, used.usd + lost, e);
    }

    model = message.model;
    used = addMeter(used, meter(message.model, message.usage));
    if (message.stop_reason === "refusal") return done("refused");
    if (message.stop_reason !== "tool_use") return done(message.stop_reason === "max_tokens" ? "cut" : "ok");

    const content = replayable(message.content);
    const results: Anthropic.Beta.Messages.BetaToolResultBlockParam[] = [];
    for (const b of content) {
      if (b.type !== "tool_use") continue;
      const args = (b.input && typeof b.input === "object" ? b.input : {}) as Record<string, unknown>;
      let out = "この道具は使えません。";
      let bad = true;
      if (b.name === "search_entries" && input.searchEntries) {
        input.onSearch();
        try {
          out = await input.searchEntries({ keyword: str(args.keyword, 50), account: str(args.account, 50), from: day(args.from), to: day(args.to) });
          bad = false;
        } catch {
          out = "仕訳を読めませんでした。残高の数字だけで答えてください。";
        }
      } else if (b.name === "prepare_for_advisor" && input.hasAdvisor) {
        const question = str(args.question, 1000);
        const draft = str(args.draft, 4000);
        if (question && draft) {
          advisor = { question, draft };
          bad = false;
          out = "下書きを用意しました。相手には一般的な説明だけを短く書き、［税理士に聞く］のボタンを案内してください。下書きの結論や税額は書かないでください。";
        } else {
          out = "question と draft の両方が必要です。";
        }
      }
      results.push({ type: "tool_result", tool_use_id: b.id, content: out, ...(bad ? { is_error: true } : {}) });
    }
    messages.push({ role: "assistant", content: content as Anthropic.Beta.Messages.BetaContentBlockParam[] }, { role: "user", content: results });
  }
}
