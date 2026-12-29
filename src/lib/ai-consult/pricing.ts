/**
 * Claude の使用量からドルの金額を出す（純粋関数）。
 * 単価は 100万トークンあたり。https://platform.claude.com/docs/en/about-claude/pricing（2026-12-29 に確認）
 */

export const CONSULT_MODEL = "claude-opus-5-6";

type Price = { input: number; output: number; cacheRead: number; cacheWrite: number };

const PRICES: Record<string, Price> = {
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};
/** 表に無いモデルが答えたときは、少なく数えないよう高い方で計算する */
const HIGHEST = PRICES["claude-opus-4-8"];

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };
export const NO_TOKENS: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export type RawUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  /** 断られて別のモデルが答え直したときは、1回ごとの使用量が入る */
  iterations?: { type: string; model?: string | null; input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }[] | null;
};

const tokensOf = (u: Omit<RawUsage, "iterations">): Tokens => ({
  input: u.input_tokens ?? 0,
  output: u.output_tokens ?? 0,
  cacheRead: u.cache_read_input_tokens ?? 0,
  cacheWrite: u.cache_creation_input_tokens ?? 0,
});

const add = (a: Tokens, b: Tokens): Tokens => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
});

function costOf(model: string, t: Tokens): number {
  const p = PRICES[model] ?? HIGHEST;
  return (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite * p.cacheWrite) / 1_000_000;
}

/** 1回の返事の使用量と金額。model は返事に書かれている、実際に答えたモデル */
export function meter(model: string, usage: RawUsage): { tokens: Tokens; usd: number } {
  const attempts = usage.iterations?.length ? usage.iterations : null;
  if (!attempts) {
    const tokens = tokensOf(usage);
    return { tokens, usd: costOf(model, tokens) };
  }
  return attempts.reduce(
    (sum, a) => {
      const t = tokensOf(a);
      return { tokens: add(sum.tokens, t), usd: sum.usd + costOf(a.model ?? (a.type === "fallback_message" ? model : CONSULT_MODEL), t) };
    },
    { tokens: NO_TOKENS, usd: 0 }
  );
}

export const addMeter = (a: { tokens: Tokens; usd: number }, b: { tokens: Tokens; usd: number }) => ({
  tokens: add(a.tokens, b.tokens),
  usd: a.usd + b.usd,
});

/** 送る文字の量から、入力にかかる額を多めに見積もる（日本語は1文字がおよそ1トークン。数字や記号の分を足す） */
export function estimateInputUsd(chars: number): number {
  return (chars * 1.3 * PRICES[CONSULT_MODEL].cacheWrite) / 1_000_000;
}

/** 残りの額で書ける返事の長さ（トークン）。上限は max */
export function affordableOutput(leftUsd: number, inputUsd: number, max: number): number {
  return Math.max(0, Math.min(max, Math.floor(((leftUsd - inputUsd) * 1_000_000) / PRICES[CONSULT_MODEL].output)));
}

/** 返事を1回書くのに最低限ほしい長さ。これより短くしか書けないなら、始めない */
export const MIN_OUTPUT = 1500;
export const MAX_OUTPUT = 6000;
export const outputUsd = (tokens: number) => (tokens * PRICES[CONSULT_MODEL].output) / 1_000_000;

/** 使った割合（％）。使い始めは 0% と見せず 1% から、使い切るまで 100% にしない */
export function usagePercent(used: number, limit: number): number {
  if (limit <= 0) return 100;
  const p = (used / limit) * 100;
  if (p <= 0) return 0;
  if (p >= 100) return 100;
  return Math.min(99, Math.max(1, Math.round(p)));
}
