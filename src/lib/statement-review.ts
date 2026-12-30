/**
 * 仕訳になっていない明細の行を、帳簿と突き合わせて「何をすればよいか」に分ける（純粋関数）。
 * 行に残っている理由（auto_note）は取り込んだときのもので、あとから仕訳を足したり消したりすると合わなくなる。
 * そのため、画面に出すたびに今の帳簿とくらべ直す。
 */

import { findSameMoneyEntry, type PastEntry } from "@/lib/bank-reference";

/** 日付がずれた記録（給与を支給日で付けた・土日で引き落としがずれた など）を探す幅 */
export const NEAR_DAYS = 5;

export type PendingLine = {
  id: string;
  date: string | null;
  /** 符号付き（+入金 / -出金）。読み取れなかったときは 0 */
  amount: number;
  direction: "deposit" | "withdrawal";
  /** カードの明細か（預金ではなく未払金の行とくらべる） */
  card: boolean;
  /** 取り込んだときに行に残した理由 */
  note: string | null;
};

export type BookEntry = PastEntry & { id: string };

export type LineCheck =
  /** 日付か金額が読み取れていない */
  | { kind: "unreadable" }
  /** 同じ日・同じ金額の仕訳が、行と同じ数だけある（1対1で決まる） */
  | { kind: "booked"; entry: BookEntry }
  /** 似た仕訳はあるが、同じ取引かは人にしか決められない */
  | { kind: "maybe"; entries: { date: string; description: string }[]; reason: "sameDay" | "nearDay" | "sum" }
  /** 帳簿に無い */
  | { kind: "new"; note: string | null };

const DAY = 86_400_000;
const dayGap = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY;

const isMoney = (card: boolean) => (name: string) => (card ? name === "未払金" : /預金/.test(name));

function hasMoney(e: BookEntry, line: PendingLine): boolean {
  const money = isMoney(line.card);
  const amount = Math.abs(line.amount);
  return e.lines.some((l) => money(l.accountName) && (line.direction === "deposit" ? l.debit : l.credit) === amount);
}

const keyOf = (l: PendingLine) => `${l.date}:${l.direction}:${Math.abs(l.amount)}:${l.card}`;
const label = (e: BookEntry) => ({ date: e.date, description: entryLabel(e) });

/** 仕訳の呼び名。摘要が空なら、お金の科目を除いた科目の名前 */
export function entryLabel(e: PastEntry): string {
  if (e.description.trim()) return e.description.trim();
  const names = [...new Set(e.lines.map((l) => l.accountName).filter((n) => n && !/預金|未払金|仮払消費税|仮受消費税/.test(n)))];
  return names.join("・") || "摘要なし";
}

/** taken: もう別の明細の行とつながっている仕訳 */
export function checkPendingLines(lines: PendingLine[], entries: BookEntry[], taken: ReadonlySet<string>): Map<string, LineCheck> {
  const out = new Map<string, LineCheck>();
  const used = new Set(taken);
  const groups = new Map<string, PendingLine[]>();
  for (const l of lines) {
    if (!l.date || !l.amount) out.set(l.id, { kind: "unreadable" });
    else groups.set(keyOf(l), [...(groups.get(keyOf(l)) ?? []), l]);
  }

  // 先に、数がそろっていて1対1で決まるものだけを組む。
  // 仕訳のほうが少ないときは、どの行が残りなのか金額だけでは決められないので組まない
  const rest: PendingLine[][] = [];
  for (const group of groups.values()) {
    const free = entries.filter((e) => e.date === group[0].date && !used.has(e.id) && hasMoney(e, group[0]));
    if (free.length < group.length) {
      rest.push(group);
      continue;
    }
    group.forEach((l, i) => {
      used.add(free[i].id);
      out.set(l.id, { kind: "booked", entry: free[i] });
    });
  }

  for (const group of rest) {
    const line = group[0];
    const date = line.date as string;
    const sameDay = entries.filter((e) => e.date === date && hasMoney(e, line));
    const nearDay = entries.filter((e) => e.date !== date && dayGap(e.date, date) <= NEAR_DAYS && !used.has(e.id) && hasMoney(e, line));
    let check: LineCheck;
    if (sameDay.length) check = { kind: "maybe", reason: "sameDay", entries: sameDay.map(label) };
    else if (nearDay.length) check = { kind: "maybe", reason: "nearDay", entries: nearDay.map(label) };
    else {
      const names = new Map(entries.flatMap((e) => e.lines).map((l) => [l.accountCode, l.accountName]));
      const sum = findSameMoneyEntry(
        entries.filter((e) => !used.has(e.id)),
        date,
        Math.abs(line.amount),
        line.direction === "deposit" ? "in" : "out",
        (code) => isMoney(line.card)(names.get(code) ?? "")
      );
      check = sum ? { kind: "maybe", reason: "sum", entries: [{ date, description: sum.description }] } : { kind: "new", note: null };
    }
    for (const l of group) {
      // 「同じ仕訳がもうあります」は取り込んだときの話なので、今の帳簿に無ければ出さない
      out.set(l.id, check.kind === "new" ? { kind: "new", note: l.note && !l.note.startsWith("同じ日・同じ金額の仕訳") ? l.note : null } : check);
    }
  }
  return out;
}
