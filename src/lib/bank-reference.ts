/**
 * 通帳・カード明細の行から仕訳を作るときの、決まった手順の部分（純粋関数）。
 *
 * 1. 似た過去の仕訳を選ぶ（pickReferences）
 *    毎月の税金・社会保険料・仕入先への支払いは、前の月とほぼ同じ仕訳になる。
 *    AIに科目を一から考えさせると「国税 → 未払法人税等」「仕入先への振込 → 仕入高」のように
 *    この会社の帳簿の付け方と食い違う。前の月の同じ取引を見せれば、
 *    預り金をどの科目で払うか・買掛金のどの取引先を消すかまで、帳簿どおりにそろう。
 *    似ているかは決まった規則で判断する（同じ金額・相手の名前が同じ）。
 *
 * 2. AIが返した仕訳の行を確かめる（readAiLines / checkStatementVoucher）
 *    借方と貸方の合計が同じか、預金（カードなら未払金）の行が明細の金額と同じかを見る。
 */

import { normalizeName } from "@/lib/counterparty-match";
import { sanitizeTaxCategory, taxCategoryInfo } from "@/lib/tax-category";

/** 過去の仕訳の1行 */
export type PastLine = {
  accountCode: string;
  accountName: string;
  debit: number;
  credit: number;
  taxCategory: string | null;
  subAccount: string | null;
};

/** 過去の仕訳1本 */
export type PastEntry = {
  date: string;
  description: string;
  lines: PastLine[];
};

/** 明細の1行（読み取ったままの文字と、そこに書かれた金額） */
export type StatementRowForMatch = {
  /** 行の文字をつないだもの（摘要・相手の名前を含む） */
  text: string;
  /** 行に書かれた金額（出金・入金のどちらか） */
  amounts: number[];
};

const total = (e: PastEntry) => e.lines.reduce((s, l) => s + l.debit, 0);

/** 名前を比べるための語（2文字以上）。通帳でよく付く語・会社の種類は落とす */
function words(text: string): string[] {
  return text
    .split(/[\s　,，、・/()（）]+/)
    .map(normalizeName)
    .filter((w) => w.length >= 2 && !/^\d+$/.test(w));
}

/**
 * 明細の1行に似た過去の仕訳を、似ている順に最大 max 本選ぶ。
 *   - 仕訳の合計が明細の金額と同じ … 強い手がかり（毎月同じ額の支払い・前月の売上の入金）
 *   - 仕訳のどれかの行の金額が同じ … 弱い手がかり
 *   - 摘要・補助科目の名前が、明細の相手の名前と同じ … 手がかり
 * どれにも当たらない仕訳は選ばない。同じ点数なら新しい仕訳を先にする。
 */
export function pickReferences(row: StatementRowForMatch, past: PastEntry[], max = 3): PastEntry[] {
  const amounts = row.amounts.filter((a) => a > 0);
  const rowWords = words(row.text);
  const scored = past
    .map((e) => {
      let score = 0;
      if (amounts.includes(total(e))) score += 3;
      else if (e.lines.some((l) => amounts.includes(l.debit) || amounts.includes(l.credit))) score += 1;
      const names = [e.description, ...e.lines.map((l) => l.subAccount ?? "")].map(normalizeName).filter(Boolean);
      if (rowWords.some((w) => names.some((n) => n.includes(w) || (n.length >= 2 && w.includes(n))))) score += 2;
      return { e, score };
    })
    .filter((x) => x.score > 0);
  scored.sort((a, b) => b.score - a.score || b.e.date.localeCompare(a.e.date));
  return scored.slice(0, max).map((x) => x.e);
}

/** 行に書かれた日付（YYYY/M/D・YYYY-MM-DD・YYYY年M月D日・区切りのない YYYYMMDD）の最初と最後。無ければ null */
export function dateRangeInRows(rows: string[][]): { from: string; to: string } | null {
  let from: string | null = null;
  let to: string | null = null;
  for (const row of rows) {
    for (const cell of row) {
      const text = cell.normalize("NFKC").trim();
      // 楽天銀行などのCSVは「20261030」と区切りなしで書く
      const m = text.match(/(\d{4})[/\-年.](\d{1,2})[/\-月.](\d{1,2})/) ?? text.match(/^(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/);
      if (!m) continue;
      const d = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
      if (!from || d < from) from = d;
      if (!to || d > to) to = d;
    }
  }
  return from && to ? { from, to } : null;
}

/**
 * 同じ取引の仕訳がもう帳簿にあるか（同じ日に、預金の行が同じ向き・同じ金額の仕訳）。
 * 給与・家賃・請求書の入金などは、ほかの画面で先に仕訳を作っていることが多い。
 * 通帳からもう一度登録すると二重になるので、見つかったら知らせて最初は選ばない。
 *
 * 給与は1人1本の仕訳で、通帳は全員分の1行（「給与振込 3名」）になることがある。
 * 1本で合わなければ、同じ日の何本かの合計が明細の金額とちょうど合うかも見る。
 */
export function findSameMoneyEntry(
  entries: (PastEntry & { id?: string })[],
  date: string,
  amount: number,
  direction: "in" | "out",
  isMoneyAccount: (code: string) => boolean
): { date: string; description: string; /** 1本の仕訳と合ったときだけ、その id */ id?: string } | null {
  const moneyOf = (e: PastEntry) =>
    e.lines.filter((l) => isMoneyAccount(l.accountCode)).reduce((s, l) => s + (direction === "in" ? l.debit : l.credit), 0);
  const sameDay = entries.filter((e) => e.date === date && moneyOf(e) > 0);
  const single = sameDay.find((e) =>
    e.lines.some((l) => isMoneyAccount(l.accountCode) && (direction === "in" ? l.debit : l.credit) === amount)
  );
  if (single) return { date: single.date, description: single.description, ...(single.id ? { id: single.id } : {}) };

  // 何本かの合計（同じ日の仕訳が多すぎるときは探さない。組み合わせが増えすぎる）
  const cands = sameDay.filter((e) => moneyOf(e) < amount);
  if (cands.length < 2 || cands.length > 12) return null;
  for (let mask = 1; mask < 1 << cands.length; mask++) {
    if ((mask & (mask - 1)) === 0) continue; // 1本だけの組み合わせは上で見た
    let sum = 0;
    const picked: PastEntry[] = [];
    cands.forEach((e, i) => {
      if (mask & (1 << i)) {
        sum += moneyOf(e);
        picked.push(e);
      }
    });
    if (sum === amount) {
      const first = picked[0].description || "摘要なし";
      return { date, description: `${first} ほか${picked.length - 1}件（合計が同じ）` };
    }
  }
  return null;
}

/** 行に書かれた金額（カンマ・円記号・符号を除いた正の整数）を拾う。楽天銀行などのCSVは、出金を「-11000」と書く */
export function amountsInRow(row: string[]): number[] {
  const out: number[] = [];
  for (const cell of row) {
    const s = cell.normalize("NFKC").replace(/[,¥￥円\s]/g, "").replace(/^[-−▲△+]/, "");
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      // 日付（20260302 など）や口座番号は金額として扱わない
      if (n > 0 && s.length <= 10 && !/^20\d{6}$/.test(s)) out.push(n);
    }
  }
  return out;
}

/** 過去の仕訳を、AIに見せる1行の文字にする */
export function formatPastEntry(e: PastEntry): string {
  const side = (dc: "debit" | "credit") =>
    e.lines
      .filter((l) => l[dc] > 0)
      .map((l) => `${l.accountCode} ${l.accountName}${l.subAccount ? `（補助:${l.subAccount}）` : ""} ${l[dc]}${l.taxCategory ? ` [${l.taxCategory}]` : ""}`)
      .join(" ／ ");
  return `${e.date} 「${e.description}」 借方: ${side("debit")} ｜ 貸方: ${side("credit")}`;
}

/** 候補の仕訳の1行 */
export type VoucherLine = {
  accountCode: string;
  debit: number;
  credit: number;
  taxCategory: string | null;
  /** 補助科目の名前（AIが書いたもの）。登録のときにその科目の補助科目に結び付ける */
  subAccount: string | null;
};

/**
 * 消費税の行があるのに、費用・収益の行の税区分が「不課税」「非課税」や空になっているのを直す。
 * 消費税の額が10%（または軽減8%）の計算と合っているときだけ、その税率の課税の区分にする。
 */
export function fixTaxCategory<T extends { debit: number; credit: number; taxCategory: string | null }>(lines: T[], isTaxLine: (l: T) => boolean): T[] {
  const taxLines = lines.filter(isTaxLine);
  if (taxLines.length !== 1) return lines;
  const side = taxLines[0].debit > 0 ? "debit" : "credit";
  const bases = lines.filter((l) => !isTaxLine(l) && l[side] > 0);
  if (bases.length !== 1 || (taxCategoryInfo(bases[0].taxCategory)?.rate ?? 0) > 0) return lines;
  const gross = bases[0][side] + taxLines[0][side];
  const near = (pct: number) => Math.abs(Math.floor((gross * pct) / (100 + pct)) - taxLines[0][side]) <= 1;
  const code = near(10) ? (side === "debit" ? "purchase_10" : "sales_10") : near(8) ? (side === "debit" ? "purchase_08_reduced" : "sales_08_reduced") : null;
  return code ? lines.map((l) => (l === bases[0] ? { ...l, taxCategory: code } : l)) : lines;
}

/**
 * 税抜経理の消費税を計算し直す（AIは割り算の端数をまちがえて、1円ずれることがある）。
 * 税区分の付いた行が1つと、仮払消費税・仮受消費税の行が1つだけの、いちばん多い形のときだけ直す。
 * 消費税 = 税込の額 × 税率 ÷（1 + 税率）の1円未満切り捨て。税込の合計は変えない。
 */
export function fixConsumptionTax<T extends { debit: number; credit: number; taxCategory: string | null }>(lines: T[], isTaxLine: (l: T) => boolean): T[] {
  const taxLines = lines.filter(isTaxLine);
  const bases = lines.filter((l) => !isTaxLine(l) && l.taxCategory);
  if (taxLines.length !== 1 || bases.length !== 1) return lines;
  const [tax] = taxLines;
  const [base] = bases;
  const info = taxCategoryInfo(base.taxCategory);
  const side = base.debit > 0 ? "debit" : "credit";
  // 経過措置（控除できるのが一部）や、向きの違う行は触らない
  if (!info || info.rate <= 0 || info.transitionRate || tax[side] <= 0) return lines;
  const gross = base[side] + tax[side];
  const pct = Math.round(info.rate * 100);
  const right = Math.floor((gross * pct) / (100 + pct));
  // 直すのは端数の違いだけ。大きく違うのは、消費税が別の計算になっている取引かもしれない
  if (right === tax[side] || Math.abs(right - tax[side]) > 2) return lines;
  return lines.map((l) => (l === tax ? { ...l, [side]: right } : l === base ? { ...l, [side]: gross - right } : l));
}

/**
 * 税抜経理の会社なのに、AIが消費税の行を分けなかったとき（税込の額の1行にしたとき）に分ける。
 * 同じ入金でも回によって分けたり分けなかったりすると、売上の額が税込と税抜でまざるため。
 * 分けるのは、税率のある税区分の行が1つだけのとき。経過措置（控除できるのが一部）は触らない。
 */
export function splitConsumptionTax<T extends { debit: number; credit: number; taxCategory: string | null }>(
  lines: T[],
  isTaxLine: (l: T) => boolean,
  taxLine: (side: "debit" | "credit", amount: number) => T | null
): T[] {
  const bases = lines.filter((l) => !isTaxLine(l) && l.taxCategory);
  if (lines.some(isTaxLine) || bases.length !== 1) return lines;
  const [base] = bases;
  const info = taxCategoryInfo(base.taxCategory);
  if (!info || info.rate <= 0 || info.transitionRate || info.badDebt || info.importTax) return lines;
  const side = base.debit > 0 ? "debit" : "credit";
  // 売上の返品（借方の売上）などは、どちらの消費税の科目を使うか決められないので触らない
  if ((info.side === "sales") !== (side === "credit")) return lines;
  const pct = Math.round(info.rate * 100);
  const tax = Math.floor((base[side] * pct) / (100 + pct));
  const added = tax > 0 ? taxLine(side, tax) : null;
  if (!added) return lines;
  return lines.flatMap((l) => (l === base ? [{ ...l, [side]: base[side] - tax }, added] : [l]));
}

/** AIが返した仕訳の行を読む。科目コードが無い・金額が正でない行は捨てる */
export function readAiLines(raw: unknown): VoucherLine[] {
  if (!Array.isArray(raw)) return [];
  const out: VoucherLine[] = [];
  for (const v of raw) {
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    const accountCode = String(o.accountCode ?? "").trim();
    const debit = Math.round(Number(o.debit) || 0);
    const credit = Math.round(Number(o.credit) || 0);
    if (!accountCode || debit < 0 || credit < 0 || (debit > 0) === (credit > 0)) continue;
    const sub = typeof o.subAccount === "string" ? o.subAccount.trim() : "";
    out.push({
      accountCode,
      debit,
      credit,
      taxCategory: sanitizeTaxCategory(typeof o.taxCategory === "string" ? o.taxCategory : null),
      subAccount: sub || null,
    });
  }
  return out;
}

/**
 * 明細1行から作った仕訳が、明細と合っているか。
 *   - 借方の合計と貸方の合計が同じ
 *   - 預金（カードなら未払金）の行が、入金なら借方・出金なら貸方に、明細の金額で1行ある
 * 仕訳の合計は明細の金額と同じとは限らない（給与は総額で立て、預り金を引いた手取りを払う）。
 * 合わない理由を返す（合っていれば null）。
 */
export function checkStatementVoucher(
  lines: Pick<VoucherLine, "accountCode" | "debit" | "credit">[],
  amount: number,
  direction: "in" | "out",
  isMoneyAccount: (code: string) => boolean
): string | null {
  const debit = lines.reduce((s, l) => s + l.debit, 0);
  const credit = lines.reduce((s, l) => s + l.credit, 0);
  if (lines.length < 2 || debit === 0 || credit === 0) return "借方と貸方の行がそろっていません";
  if (debit !== credit) return `借方の合計と貸方の合計が合いません（借方 ${debit.toLocaleString()} / 貸方 ${credit.toLocaleString()}）`;
  const money = lines.filter((l) => isMoneyAccount(l.accountCode) && (direction === "in" ? l.debit : l.credit) === amount);
  if (money.length === 0) return `${direction === "in" ? "入金先" : "支払元"}の行が明細の金額と合いません`;
  return null;
}
