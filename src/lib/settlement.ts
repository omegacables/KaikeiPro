/**
 * 消込の決まり: 通帳・カードの明細（お金の動き）と、請求書・領収書（書類）を突き合わせる（純粋関数）。
 *
 * どちらを先に入れても、最後に残る仕訳は同じになるようにする。
 *   settle … 書類の仕訳が未払金・買掛金・売掛金のとき。明細の仕訳の相手の科目を、その科目に直して残高を消す
 *            （費用・売上は書類の仕訳だけに残る。直さないと経費・売上が二重になる）
 *   same   … 書類の仕訳も預金（カードなら未払金）を動かしているとき。同じ取引なので、仕訳を1本にする
 */

import { payeeKey } from "@/lib/statement-lines";

export type SettleLine = { accountId: string; accountName: string; debit: number; credit: number; subAccountId: string | null };

export type Direction = "in" | "out";

/** お金の動き。entry=明細から作った仕訳、payment=入金消込の画面で登録した入金 */
export type MoneyItem = {
  id: string;
  kind: "entry" | "payment";
  source: "bank" | "card";
  date: string;
  amount: number;
  direction: Direction;
  /** 明細に書いてある相手の名前（摘要） */
  text: string;
  partnerId: string | null;
};

/** 書類。仕訳になっているものだけ（下書きの請求書は、発行して仕訳ができてから突き合わせる） */
export type DocItem = {
  /** 書類の仕訳の id */
  id: string;
  date: string;
  dueDate: string | null;
  /** まだ消し込んでいない額 */
  remaining: number;
  direction: Direction;
  /** 相手の名前と別名 */
  names: string[];
  partnerId: string | null;
  account: SettleLine;
  /** 書類に書いてある払い方 */
  paidBy: string | null;
};

export type PairKind = "settle" | "same";
export type Pair = { moneyId: string; docId: string; kind: PairKind; /** 相手の名前も同じと分かっている */ sure: boolean; /** 差し引かれていた振込手数料（無ければ 0） */ fee: number };

const isDeposit = (name: string) => /預金/.test(name);
const OPEN_OUT = /^(買掛金|未払金|未払費用)$/;
const OPEN_IN = /^(売掛金|未収入金|未収金)$/;
const isOpenAccount = (name: string, direction: Direction) => (direction === "out" ? OPEN_OUT : OPEN_IN).test(name);

/** 書類の仕訳の「お金の側」の行（未払金・買掛金・売掛金・預金・現金）。1行に決まらなければ null */
export function docAccountLine(lines: SettleLine[], direction: Direction): SettleLine | null {
  const hit = lines.filter(
    (l) => (direction === "out" ? l.credit : l.debit) > 0 && (isOpenAccount(l.accountName, direction) || isDeposit(l.accountName) || l.accountName === "現金")
  );
  return hit.length === 1 ? hit[0] : null;
}

/** 請求書・領収書とは関係のないお金の動き（預け入れ・給与・税金・借入など）。突き合わせの相手にしない */
const NOT_BILL = /預金|^現金$|小口現金|預り金|給料|給与|役員報酬|賞与|法定福利|租税公課|法人税|借入金|貸付金|支払利息|受取利息|資本金/;

/**
 * 明細から作った仕訳を、突き合わせに使える形にする。使えなければ null。
 * お金の側（預金、カードなら未払金）が1行だけで、その額が仕訳の合計と同じものだけを使う
 * （給与から預り金を引いた振込などは、相手の行を1つに直せない）。
 */
export function moneySide(lines: SettleLine[], source: "bank" | "card"): { direction: Direction; amount: number; money: SettleLine; others: SettleLine[] } | null {
  const isMoney = (l: SettleLine) => (source === "card" ? l.accountName === "未払金" : isDeposit(l.accountName));
  const money = lines.filter(isMoney);
  if (money.length !== 1 || lines.length < 2) return null;
  const [m] = money;
  const others = lines.filter((l) => l !== m);
  const direction: Direction = m.debit > 0 ? "in" : "out";
  const amount = direction === "in" ? m.debit : m.credit;
  const sum = others.reduce((s, l) => s + (direction === "in" ? l.credit : l.debit), 0);
  if (amount <= 0 || Math.abs(sum - amount) >= 1 || others.some((l) => (direction === "in" ? l.debit : l.credit) > 0)) return null;
  if (others.some((l) => NOT_BILL.test(l.accountName))) return null;
  return { direction, amount, money: m, others };
}

const DAY = 86_400_000;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY);

/** この2つを突き合わせるとき、どちらの形になるか。組み合わせられなければ null */
export function pairKind(m: Pick<MoneyItem, "source" | "direction" | "kind">, d: Pick<DocItem, "direction" | "account" | "paidBy">): PairKind | null {
  if (m.direction !== d.direction) return null;
  const name = d.account.accountName;
  if (m.kind === "payment") return isOpenAccount(name, "in") ? "settle" : null;
  if (m.source === "card") {
    if (name === "未払金" || name === "現金") return "same";
    return isOpenAccount(name, d.direction) ? "settle" : null;
  }
  if (isOpenAccount(name, d.direction)) {
    // カード・電子マネーで払った領収書の未払金は、通帳には1件ずつ出ない（月に1回まとめて引き落とされる）
    return d.paidBy === "card" || d.paidBy === "e_money" ? null : "settle";
  }
  return "same";
}

/** 日付が離れすぎていないか。支払い・入金は書類の前（前払い）でもよい */
export function inWindow(kind: PairKind, m: Pick<MoneyItem, "date" | "source">, d: Pick<DocItem, "date" | "dueDate">): boolean {
  const diff = daysBetween(m.date, d.date);
  if (kind === "same") return Math.abs(diff) <= (m.source === "card" ? 10 : 5);
  return diff >= -45 && diff <= 200;
}

/** 振込手数料とみなす差額の上限 */
export const MAX_TRANSFER_FEE = 1100;
/** 55円（税込）の倍数のほかに、よくある振込手数料 */
const COMMON_FEES = new Set([99, 130, 145, 150, 160, 200, 229, 250, 300, 380, 398, 400, 430, 648]);

/**
 * 明細の額と書類の残りの差。0 = ぴったり、正の数 = 入金から引かれた振込手数料とみなせる差、null = 合わない。
 * 手数料とみなすのは、出した請求書への振込だけ（支払いは、手数料が明細に別の行で載る）。
 */
export function transferFee(m: Pick<MoneyItem, "amount" | "direction" | "source">, remaining: number, kind: PairKind): number | null {
  const gap = Math.round(remaining - m.amount);
  if (Math.abs(remaining - m.amount) < 1) return 0;
  if (kind !== "settle" || m.direction !== "in" || m.source !== "bank") return null;
  return gap >= 1 && gap <= MAX_TRANSFER_FEE && gap < m.amount ? gap : null;
}

/** 名前だけで同じ相手と分かるか。カタカナと漢字のように文字が違うだけのこともあるので、違うときは null（分からない） */
export function sameName(text: string, names: string[]): true | null {
  const a = payeeKey(text);
  if (a.length < 2) return null;
  return names.some((n) => {
    const b = payeeKey(n);
    if (b.length < 2) return false;
    return a === b || (b.length >= 3 && a.includes(b)) || (a.length >= 3 && b.includes(a));
  })
    ? true
    : null;
}

/** 近さ（小さいほど先に組む）。期限があれば期限に近いもの、無ければ書類の日に近いもの */
const distance = (kind: PairKind, m: MoneyItem, d: DocItem) => Math.abs(daysBetween(m.date, kind === "settle" ? d.dueDate ?? d.date : d.date));

/**
 * 金額が同じ組み合わせ（入金は、振込手数料の分だけ少ないものも）を探す。1つの明細・1つの書類は1回だけ使う。
 * samePayee: 同じ相手か（true=同じ、false=違う、null=分からない）。分からないものは候補として sure=false で返す
 */
export function findPairs(moneys: MoneyItem[], docs: DocItem[], samePayee: (m: MoneyItem, d: DocItem) => boolean | null): Pair[] {
  const all: { m: MoneyItem; d: DocItem; kind: PairKind; sure: boolean; fee: number; dist: number }[] = [];
  for (const m of moneys) {
    for (const d of docs) {
      const kind = pairKind(m, d);
      const fee = kind && transferFee(m, d.remaining, kind);
      if (!kind || fee === null || !inWindow(kind, m, d)) continue;
      const same = samePayee(m, d);
      if (same === false) continue;
      // 名前が分からないうえに額も違うものは、手数料によくある額のときだけ候補にする
      if (fee > 0 && !same && fee % 55 !== 0 && !COMMON_FEES.has(fee)) continue;
      // 現金で払ったと読み取った領収書は、名前まで同じときだけ候補にする（自動ではまとめない）
      const cash = d.account.accountName === "現金";
      if (cash && !same) continue;
      all.push({ m, d, kind, sure: same === true && !cash, fee, dist: distance(kind, m, d) });
    }
  }
  // 手数料の差が違う請求書がいくつもあると、どれの入金か決められないので、人に確かめてもらう
  // （ぴったりの請求書があれば、それを先に組む）
  for (const x of all) {
    if (x.fee > 0 && x.sure && all.some((y) => y.m === x.m && y.fee > 0 && y.fee !== x.fee && samePayee(y.m, y.d) === true)) x.sure = false;
  }
  all.sort((a, b) => Number(b.sure) - Number(a.sure) || Number(a.fee > 0) - Number(b.fee > 0) || a.dist - b.dist || a.d.date.localeCompare(b.d.date) || a.m.date.localeCompare(b.m.date));
  const usedM = new Set<string>();
  const usedD = new Set<string>();
  const out: Pair[] = [];
  for (const x of all) {
    if (usedM.has(x.m.id) || usedD.has(x.d.id)) continue;
    usedM.add(x.m.id);
    usedD.add(x.d.id);
    out.push({ moneyId: x.m.id, docId: x.d.id, kind: x.kind, sure: x.sure, fee: x.fee });
  }
  return out;
}

/** 名前だけでは決まらず、読みをAIに確かめてもらう組み合わせ（金額・日付は合っている） */
export function unresolvedPairs(moneys: MoneyItem[], docs: DocItem[], samePayee: (m: MoneyItem, d: DocItem) => boolean | null): { m: MoneyItem; d: DocItem }[] {
  const out: { m: MoneyItem; d: DocItem }[] = [];
  for (const m of moneys) {
    for (const d of docs) {
      const kind = pairKind(m, d);
      if (!kind || d.account.accountName === "現金" || transferFee(m, d.remaining, kind) === null || !inWindow(kind, m, d)) continue;
      if (samePayee(m, d) === null && payeeKey(m.text).length >= 2 && d.names.some((n) => payeeKey(n).length >= 2)) out.push({ m, d });
    }
  }
  return out;
}
