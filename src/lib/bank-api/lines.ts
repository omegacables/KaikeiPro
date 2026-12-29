/** 銀行APIの明細を、明細書の行にする（純粋関数） */

import type { GmoTransaction } from "./gmo-aozora";

export type BankLine = {
  /** 同じ明細を2回入れないための鍵 */
  key: string;
  date: string;
  description: string;
  /** 符号付き（+入金 / -出金） */
  amount: number;
  balance: number;
};

const INT_MAX = 2_147_483_647;

function yen(text: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || Math.abs(n) > INT_MAX) throw new Error("銀行の明細に、読めない金額がありました");
  return n;
}

/**
 * gap: 残高がつながらない所があるか（明細が抜けている・並びが違うなど）。
 * 入金か出金かは transactionType で決め、前の行の残高との差がちょうど逆向きなら、残高のほうに合わせる（取り消しの明細など）
 */
export function toBankLines(accountId: string, txs: GmoTransaction[]): { lines: BankLine[]; gap: boolean } {
  const seen = new Map<string, number>();
  let prev: number | null = null;
  let gap = false;
  const lines = txs.map((t) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t.transactionDate) || (t.transactionType !== "1" && t.transactionType !== "2")) throw new Error("銀行の明細に、読めない行がありました");
    const abs = Math.abs(yen(t.amount));
    const balance = yen(t.balance);
    let amount = t.transactionType === "1" ? abs : -abs;
    if (prev !== null) {
      const delta = balance - prev;
      if (delta === -amount) amount = delta;
      else if (delta !== amount) gap = true;
    }
    prev = balance;
    // 明細キーが無いときは、日付・金額・残高と、その中で何番目かで決める（取り直しても同じになる）
    let id = t.itemKey;
    if (!id) {
      const base = `${t.transactionDate}:${amount}:${balance}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      id = `${base}:${n}`;
    }
    return { key: `gmo_aozora:${accountId}:${id}`, date: t.transactionDate, description: (t.remarks ?? "").trim(), amount, balance };
  });
  return { lines, gap };
}

/** 月ごとに分ける（明細書は、口座ごと・月ごとに1枚） */
export function byMonth(lines: BankLine[]): Map<string, BankLine[]> {
  const out = new Map<string, BankLine[]>();
  for (const l of lines) out.set(l.date.slice(0, 7), [...(out.get(l.date.slice(0, 7)) ?? []), l]);
  return out;
}

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export const nextDay = (date: string) => addDays(date, 1);

/** 取り込む期間の初めの日。前回の終わりから7日さかのぼって取り直す（あとから載る明細を拾う。重なりは鍵で除く） */
export function syncFrom(startDate: string, syncedThrough: string | null | undefined): string {
  if (!syncedThrough) return startDate;
  const from = addDays(syncedThrough, -7);
  return from > startDate ? from : startDate;
}

export const GMO_STATE_COOKIE = "gmo_oauth_state";

/** 取り込みを始める日として使えるか（実在する日で、未来ではなく、10年より前でもない） */
export function validStartDate(date: string, today: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const t = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== date) return false;
  return date <= today && date >= addDays(today, -3653);
}
