/**
 * 支払方法の決まり（純粋関数）。
 *
 * 方針: 支払方法を決めつけない。使うのは、書類に書いてある・人が教えてくれた・明細に出てきた、のどれかだけ。
 * 分からない受け取った書類は、仕訳を作らずに通帳・カードの明細が届くのを待つ（明細と合ったところで片づく）。
 */

import { isUnpaidBill } from "@/lib/unpaid-bill";
import { sameName, type Direction } from "@/lib/settlement";

export const PAYMENT_METHODS = ["cash", "card", "e_money", "bank_transfer"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_LABELS: Record<PaymentMethod, string> = {
  cash: "現金",
  card: "クレジットカード",
  e_money: "電子マネー",
  bank_transfer: "銀行振込",
};
/** 摘要の末尾に付ける短い言い方 */
export const PAYMENT_SHORT: Record<PaymentMethod, string> = { cash: "現金", card: "カード", e_money: "電子マネー", bank_transfer: "振込" };

export const isPaymentMethod = (v: unknown): v is PaymentMethod => (PAYMENT_METHODS as readonly unknown[]).includes(v);

export const PAYMENT_WAIT_MESSAGE =
  "支払方法が書類に書かれていないため、仕訳は作らずに、通帳・カードの明細が届くのを待っています。明細を取り込むと、自動で仕訳になります";

const CASH = /現金|現計|お預|預り|預かり|釣|\bcash\b/i;
const EVIDENCE: Record<PaymentMethod, RegExp> = {
  cash: CASH,
  card: /カード|クレジット|ｸﾚｼﾞｯﾄ|ｶｰﾄﾞ|デビット|ﾃﾞﾋﾞｯﾄ|credit|debit|\bcard\b|visa|master|\bjcb\b|amex|american express|diners|discover|銀聯|union ?pay|apple ?pay|google ?pay|ending in|[*•＊xX]{2,}[ -]?\d{3,4}/i,
  e_money: /電子マネー|交通系|ペイ|ﾍﾟｲ|\w*pay\b|suica|pasmo|icoca|toica|manaca|sugoca|nanaco|waon|edy|\biD\b|コード決済|バーコード決済|\bQR/i,
  bank_transfer: /振込|振り込|振替|口座|銀行|送金|transfer|\bbank\b/i,
};

/**
 * 読み取りのAIが答えた支払方法を、書類に印字されていた文字で確かめる。
 * 根拠の文字が無い・支払方法と合わないものは「分からない」（null）にする。
 */
export function printedPaymentMethod(method: unknown, evidence: unknown): PaymentMethod | null {
  if (!isPaymentMethod(method) || typeof evidence !== "string") return null;
  // 「キャッシュレス」「現金不可」は、現金で払った根拠にならない
  const text = evidence.normalize("NFKC").replace(/キャッシュレス|cashless|現金(以外|不可|払い?不可)/gi, "").trim();
  return text && EVIDENCE[method].test(text) ? method : null;
}

/** 利用者のメモ・答えに書いてある支払方法。2つ以上ある・「〜ではない」と書いてあるときは決めない */
export function paymentFromText(text: string | null | undefined): PaymentMethod | null {
  const t = (text ?? "").normalize("NFKC");
  if (!t || /ない|なく|以外|不明|分から|わから/.test(t)) return null;
  const words: [PaymentMethod, RegExp][] = [
    ["cash", /現金/],
    ["card", /カード|クレカ|クレジット|デビット/],
    ["e_money", /電子マネー|paypay|ペイペイ|suica|スイカ|pasmo|パスモ/i],
    ["bank_transfer", /振込|振り込み|口座振替/],
  ];
  const hit = words.filter(([, re]) => re.test(t));
  return hit.length === 1 ? hit[0][0] : null;
}

export type PaymentDoc = {
  direction?: string | null;
  document_type?: string | null;
  payment_method?: string | null;
  payment_due_date?: string | null;
  sales_report?: boolean;
};

/**
 * 支払方法が分からないため、仕訳を作らずに明細を待つ書類か。
 * 自社が出した書類（売掛金になる）と、これから払う請求書（未払金になる）は、支払方法が無くても仕訳にできる。
 */
export function waitsForStatement(d: PaymentDoc): boolean {
  if (d.direction === "issued" || d.sales_report || isPaymentMethod(d.payment_method)) return false;
  return !isUnpaidBill(d);
}

// ---------------------------------------------------------------------------
// 支払方法を変えたとき、仕訳の「お金の側」の科目をどうするか
// ---------------------------------------------------------------------------

/** 立替: 社長・役員が個人のお金で払った分。支払方法が何でも、会社の口座は動いていない */
export const isAdvance = (accountName: string) => /^(役員借入金|事業主借|立替金)$/.test(accountName);

const ACCOUNT_FOR: Record<PaymentMethod, string> = { cash: "現金", card: "未払金", e_money: "未払金", bank_transfer: "普通預金" };

export type MoneyChange = { to: string | null; reason: "advance" | "open" | "same" | "change" };

/**
 * お金の側の科目の直し方。to が null なら、科目はそのまま（支払方法の表示だけを直す）。
 * companyPaid: 利用者が「会社のカード・口座で払った」とはっきり言ったとき。言っていなければ立替の仕訳は変えない
 */
export function moneyChange(p: { account: string; from: string | null; to: PaymentMethod; documentType: string | null; companyPaid?: boolean; issued?: boolean }): MoneyChange {
  // 自社が出した書類: 現金で受け取ったことになっていた分だけを直す
  if (p.issued) {
    if (p.account !== "現金" || p.to === "cash") return { to: null, reason: p.account === "売掛金" ? "open" : "same" };
    return { to: p.to === "bank_transfer" ? "普通預金" : "売掛金", reason: "change" };
  }
  const target = ACCOUNT_FOR[p.to];
  if (isAdvance(p.account) && !p.companyPaid) return { to: null, reason: "advance" };
  if (p.account === target) return { to: null, reason: "same" };
  if (/^(未払金|買掛金|未払費用)$/.test(p.account)) {
    // 請求書の未払金は、払うまでの記録。支払方法が決まっても、払った記録（明細）が来るまで変えない。
    // 領収書は払い終わっているので、カードの未払金のままだと残高が残る
    if (p.documentType !== "receipt") return { to: null, reason: "open" };
  }
  // デビットカードは口座からすぐ引かれる。振込からの変更でなければ、預金のままにする
  if (/預金/.test(p.account) && (p.to === "bank_transfer" || ((p.to === "card" || p.to === "e_money") && p.from !== "bank_transfer"))) return { to: null, reason: "same" };
  return { to: target, reason: "change" };
}

/** 会社・店・団体の名前か（「人物は銀行振込」のような条件に、会社や店を混ぜないため） */
export const isOrganizationName = (name: string): boolean =>
  /株式会社|有限会社|合同会社|合資会社|合名会社|法人|組合|協会|協議会|事務所|\([株有同]\)|[㈱㈲]|銀行|信用金庫|役所|役場|病院|クリニック|商店|商会|工房|工業|店$|[A-Za-z]{3,}.*\b(inc|llc|ltd|corp|corporation|limited|co)\b/i.test(name.normalize("NFKC")) || /[㈱㈲]/.test(name);

// お金の側に使う科目（この行が1つに決まるときだけ、仕訳を直す）
const MONEY_ACCOUNT = /^(現金|小口現金|.*預金|未払金|買掛金|未払費用|売掛金|役員借入金|事業主借|立替金)$/;

export type PaymentJournal = { id: string; description: string | null; /** 締めた年度 */ locked: boolean; /** 通帳・カードの明細とつながっている */ settled: boolean; lines: { accountName: string; debit: number; credit: number }[] };

export type PaymentPlan = {
  /** none: 直す所が無い / label: 支払方法の表示だけ / journal: 仕訳も直す / make: 待っていた書類の仕訳を作る / blocked: 直せない */
  kind: "none" | "label" | "journal" | "make" | "blocked";
  note: string;
  edits: { entryId: string; lineIndex: number; from: string; to: string }[];
};

/** 1件の書類の支払方法を直すと、仕訳をどうするか。画面の「変更前・変更後」の表と、実際に直す処理の両方で使う */
export function planPaymentChange(p: {
  from: string | null;
  to: PaymentMethod;
  issued: boolean;
  documentType: string | null;
  /** 明細を待っている（仕訳はまだ無い） */
  waiting: boolean;
  journals: PaymentJournal[];
  companyPaid?: boolean;
}): PaymentPlan {
  const plan = (kind: PaymentPlan["kind"], note: string, edits: PaymentPlan["edits"] = []): PaymentPlan => ({ kind, note, edits });
  if (p.journals.length === 0) {
    if (p.waiting) return plan("make", "仕訳を作ります");
    return p.from === p.to ? plan("none", "変わりません") : plan("label", "表示だけ直します（仕訳はまだありません）");
  }
  const edits: PaymentPlan["edits"] = [];
  let why = "仕訳はそのままです";
  for (const j of p.journals) {
    const side = j.lines.map((l, i) => ({ l, i })).filter(({ l }) => (p.issued ? l.debit : l.credit) > 0 && MONEY_ACCOUNT.test(l.accountName));
    if (side.length !== 1) {
      why = "仕訳はそのままです（お金の行が1つに決まらないため）";
      continue;
    }
    const { l, i } = side[0];
    const c = moneyChange({ account: l.accountName, from: p.from, to: p.to, documentType: p.documentType, companyPaid: p.companyPaid, issued: p.issued });
    if (c.to) edits.push({ entryId: j.id, lineIndex: i, from: l.accountName, to: c.to });
    else if (c.reason === "advance") why = "仕訳はそのままです（社長などの立替のため）";
    else if (c.reason === "open") why = p.issued ? "仕訳はそのままです（まだ入金の記録が無いため）" : "仕訳はそのままです（支払いの記録がまだ無いため）";
  }
  const touched = p.journals.filter((j) => edits.some((e) => e.entryId === j.id));
  // 仕訳を直さずに済むとき（表示だけ違っていたとき）は、明細とつながっていても・締めた年度でも直せる
  if (touched.some((j) => j.settled)) return plan("blocked", "通帳・カードの明細とつながっているため、直せません");
  if (touched.some((j) => j.locked)) return plan("blocked", "締めた年度の仕訳なので、直せません");
  if (edits.length) return plan("journal", `仕訳も直します（${edits[0].from} → ${edits[0].to}）`, edits);
  return p.from === p.to ? plan("none", "変わりません") : plan("label", why);
}

/** 摘要の末尾の（現金）（カード）などを、新しい支払方法に合わせる。付いていなければ触らない */
export function relabelDescription(description: string | null, to: PaymentMethod): string | null {
  return description?.replace(/（(現金|カード|クレジットカード|電子マネー|振込|銀行振込)）\s*$/, `（${PAYMENT_SHORT[to]}）`) ?? null;
}

// ---------------------------------------------------------------------------
// 明細を待っている書類と、届いた明細の突き合わせ
// ---------------------------------------------------------------------------

export type WaitingDoc = {
  id: string;
  date: string;
  amount: number;
  direction: Direction;
  names: string[];
  documentType: string | null;
  /** 外貨の書類。円の額は読み取った日の相場なので、カード会社の換算と少し違う */
  foreign: boolean;
};
export type StatementMoney = { id: string; source: "bank" | "card"; date: string; amount: number; direction: Direction; text: string };

/** 外貨の書類で、カード会社の換算レートとの差として認める幅 */
const FOREX_GAP = 0.06;

/** 金額・日付が合うか（名前は見ない） */
export function fitsWaiting(d: WaitingDoc, m: StatementMoney): boolean {
  if (d.direction !== m.direction || d.amount <= 0) return false;
  const gap = Math.abs(d.amount - m.amount);
  if (d.foreign ? gap > d.amount * FOREX_GAP : gap >= 1) return false;
  const days = (Date.parse(`${m.date}T00:00:00Z`) - Date.parse(`${d.date}T00:00:00Z`)) / 86_400_000;
  // 領収書は払った日のもの。請求書などは、あとから払う
  return d.documentType === "receipt" || m.source === "card" ? Math.abs(days) <= 10 : days >= -45 && days <= 200;
}

/**
 * 待っている書類と明細を組む。同じ相手と分かったものだけ（分からないものは組まない）。1つの明細・書類は1回だけ使う。
 * same: 同じ相手か。省くと名前の文字だけで決める
 */
export function matchWaiting(docs: WaitingDoc[], moneys: StatementMoney[], same: (d: WaitingDoc, m: StatementMoney) => boolean = (d, m) => sameName(m.text, d.names) === true): { doc: WaitingDoc; money: StatementMoney }[] {
  const all = docs.flatMap((doc) => moneys.filter((money) => fitsWaiting(doc, money) && same(doc, money)).map((money) => ({ doc, money })));
  const far = (p: { doc: WaitingDoc; money: StatementMoney }) => Math.abs(p.doc.amount - p.money.amount) * 1000 + Math.abs(Date.parse(p.doc.date) - Date.parse(p.money.date)) / 86_400_000;
  all.sort((a, b) => far(a) - far(b));
  const used = new Set<string>();
  return all.filter((p) => !used.has(`d${p.doc.id}`) && !used.has(`m${p.money.id}`) && used.add(`d${p.doc.id}`) && used.add(`m${p.money.id}`));
}

/** 明細から分かる支払方法。通帳でも、デビットカードの利用はカード */
export const paymentFromStatement = (m: Pick<StatementMoney, "source" | "text">): PaymentMethod =>
  m.source === "card" || /デビット|visa|jcb|master/i.test(m.text.normalize("NFKC")) ? "card" : "bank_transfer";
