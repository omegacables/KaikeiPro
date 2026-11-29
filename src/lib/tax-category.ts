import { getInvoiceTransitionRate, transitionTaxCategoryCode } from "./constants";

/**
 * 消費税の税区分。
 *
 * 税区分はこれまで自由記述で、AIが毎回それらしい名前を書いていた。
 * 同じ意味に対して purchase_10 / purchase_80_percent_deductible /
 * non_taxable / none / なし / no_tax / not_applicable / exempt …と
 * 13通りの表記が生まれ、集計側が探している名前とは一つも一致していなかった。
 * その結果、消費税の集計で仕入れが1件も計上されていなかった。
 *
 * ここでコードを確定させ、読み替えと集計の判定を1箇所に集める。
 *
 * 大原則: **税区分は費用・収益の行にだけ意味を持つ。**
 * 現金・預金・未払金・仮払消費税の行に付けると、同じ取引を
 * 何重にも数えることになる（1,100円の買い物で3行すべてに付いていた）。
 */

export type TaxCategoryCode =
  | "sales_10"
  | "sales_08_reduced"
  | "sales_exempt"
  | "sales_tax_free"
  | "sales_out_of_scope"
  | "sales_exempt_securities"
  | "sales_exempt_export"
  | "purchase_10"
  | "purchase_08_reduced"
  | "purchase_10_trans_80"
  | "purchase_10_trans_70"
  | "purchase_10_trans_50"
  | "purchase_10_trans_30"
  | "purchase_08_trans_80"
  | "purchase_08_trans_70"
  | "purchase_08_trans_50"
  | "purchase_08_trans_30"
  | "purchase_exempt"
  | "purchase_out_of_scope"
  | "bad_debt_10"
  | "bad_debt_08"
  | "purchase_import_10"
  | "purchase_import_08"
  | "purchase_import_local";

export type TaxCategoryInfo = {
  code: TaxCategoryCode;
  name: string;
  /** 課税取引なら 0.1 / 0.08、それ以外は 0 */
  rate: 0.1 | 0.08 | 0;
  side: "sales" | "purchase";
  /** 免税事業者からの仕入れの経過措置。控除できる割合 */
  transitionRate?: 0.8 | 0.7 | 0.5 | 0.3;
  /**
   * 課税売上の売掛金などが貸し倒れたもの（貸倒損失の行に付ける）。
   * 貸倒れに係る消費税額は、売上の消費税から控除する（消費税法39条）
   */
  badDebt?: true;
  /**
   * 輸入の消費税（税関に納めた額）。行の金額がそのまま税額で、本体の金額は無い。
   * national は国税分（付表2-3 ⑮ 課税貨物に係る消費税額）、local は地方消費税貨物割（集計表に出すだけ）。
   * 税抜経理では仮払消費税の行に付ける（費用・収益以外で税区分を付けられる唯一の場合）
   */
  importTax?: "national" | "local";
  /** 非課税売上のうち有価証券の譲渡等（課税売上割合の分母には対価の5%だけを入れる） */
  securities?: true;
  /** 非課税資産の輸出等（課税売上割合の分子・分母に入れる） */
  exemptExport?: true;
};

export const TAX_CATEGORY_LIST: TaxCategoryInfo[] = [
  { code: "sales_10", name: "課税売上10%", rate: 0.1, side: "sales" },
  { code: "sales_08_reduced", name: "課税売上8%（軽減）", rate: 0.08, side: "sales" },
  { code: "sales_exempt", name: "非課税売上", rate: 0, side: "sales" },
  { code: "sales_tax_free", name: "免税売上", rate: 0, side: "sales" },
  { code: "sales_out_of_scope", name: "不課税売上", rate: 0, side: "sales" },
  { code: "sales_exempt_securities", name: "非課税売上（有価証券の譲渡等）", rate: 0, side: "sales", securities: true },
  { code: "sales_exempt_export", name: "非課税資産の輸出等", rate: 0, side: "sales", exemptExport: true },
  { code: "purchase_10", name: "課税仕入10%", rate: 0.1, side: "purchase" },
  { code: "purchase_08_reduced", name: "課税仕入8%（軽減）", rate: 0.08, side: "purchase" },
  { code: "purchase_10_trans_80", name: "課税仕入10%（経過措置80%）", rate: 0.1, side: "purchase", transitionRate: 0.8 },
  { code: "purchase_10_trans_70", name: "課税仕入10%（経過措置70%）", rate: 0.1, side: "purchase", transitionRate: 0.7 },
  { code: "purchase_10_trans_50", name: "課税仕入10%（経過措置50%）", rate: 0.1, side: "purchase", transitionRate: 0.5 },
  { code: "purchase_10_trans_30", name: "課税仕入10%（経過措置30%）", rate: 0.1, side: "purchase", transitionRate: 0.3 },
  { code: "purchase_08_trans_80", name: "課税仕入8%（経過措置80%）", rate: 0.08, side: "purchase", transitionRate: 0.8 },
  { code: "purchase_08_trans_70", name: "課税仕入8%（経過措置70%）", rate: 0.08, side: "purchase", transitionRate: 0.7 },
  { code: "purchase_08_trans_50", name: "課税仕入8%（経過措置50%）", rate: 0.08, side: "purchase", transitionRate: 0.5 },
  { code: "purchase_08_trans_30", name: "課税仕入8%（経過措置30%）", rate: 0.08, side: "purchase", transitionRate: 0.3 },
  { code: "purchase_exempt", name: "非課税仕入", rate: 0, side: "purchase" },
  { code: "purchase_out_of_scope", name: "不課税仕入（租税公課など）", rate: 0, side: "purchase" },
  { code: "bad_debt_10", name: "貸倒れ（課税売上10%）", rate: 0.1, side: "purchase", badDebt: true },
  { code: "bad_debt_08", name: "貸倒れ（課税売上8%）", rate: 0.08, side: "purchase", badDebt: true },
  { code: "purchase_import_10", name: "輸入仕入（消費税7.8%分）", rate: 0.1, side: "purchase", importTax: "national" },
  { code: "purchase_import_08", name: "輸入仕入（消費税6.24%分）", rate: 0.08, side: "purchase", importTax: "national" },
  { code: "purchase_import_local", name: "地方消費税貨物割（輸入）", rate: 0, side: "purchase", importTax: "local" },
];

/** 税抜経理で輸入の消費税を立てる科目（この科目の行には輸入仕入の税区分だけを付けられる） */
const INPUT_TAX_ACCOUNT_NAME = /仮払消費税/;

/**
 * 固定資産（買ったときに消費税の課税仕入れになる資産）の科目名。
 * 建物・車両・器具備品・ソフトウェアなどを買うのは課税仕入れなので、その行に仕入の税区分を付ける。
 * 土地は非課税の仕入れで消費税の計算に影響しないので含めない。
 */
const FIXED_ASSET_ACCOUNT_NAME = /建物|附属設備|構築物|機械|装置|車両|運搬具|船舶|航空機|工具|器具|備品|ソフトウ[ェエ]ア|一括償却資産|リース資産|特許権|商標権|意匠権|実用新案権|営業権|のれん/;

/** 固定資産の科目か（買った行に仕入の税区分を付けられる） */
export function isFixedAssetAccount(accountType: string, accountName: string | null | undefined): boolean {
  return accountType === "assets" && Boolean(accountName) && FIXED_ASSET_ACCOUNT_NAME.test(accountName!);
}

const BY_CODE = new Map(TAX_CATEGORY_LIST.map((c) => [c.code, c]));

export function taxCategoryInfo(code: string | null | undefined): TaxCategoryInfo | null {
  if (!code) return null;
  return BY_CODE.get(code as TaxCategoryCode) ?? null;
}

/** 勘定科目の種類。税区分が意味を持つのは費用と収益だけ */
export type AccountType = "assets" | "liabilities" | "equity" | "revenue" | "expenses";

/**
 * 自由記述で入っていた税区分を、決まったコードに読み替える。
 *
 * 読み替えられない場合や、資産・負債の行の場合は null を返す
 * （＝税区分を持たせない）。推測で課税取引に寄せない。納税額が変わるため。
 *
 * @param raw         これまで入っていた文字列
 * @param accountType その行の勘定科目の種類
 * @param taxRate     その行の税率。0.1 と 10 のどちらの持ち方でも受ける
 */
export function normalizeTaxCategory(
  raw: string | null | undefined,
  accountType: AccountType,
  taxRate: number | null | undefined
): TaxCategoryCode | null {
  // 費用・収益以外の行には税区分を持たせない（同じ取引の多重計上を防ぐ）
  if (accountType !== "expenses" && accountType !== "revenue") return null;
  if (!raw) return null;

  const v = raw.trim().toLowerCase();
  // 既に正しいコードならそのまま
  if (BY_CODE.has(v as TaxCategoryCode)) return v as TaxCategoryCode;

  // 意味を持たない表記
  if (["none", "なし", "no_tax", "not_applicable", "n/a", "不明", ""].includes(v)) return null;

  const rate = normalizeTaxRate(taxRate);

  if (accountType === "revenue") {
    if (v.includes("exempt") || v.includes("非課税")) return "sales_exempt";
    if (v.includes("tax_free") || v.includes("免税")) return "sales_tax_free";
    if (v.includes("out_of_scope") || v.includes("non_taxable") || v.includes("不課税"))
      return "sales_out_of_scope";
    if (rate === 0.08) return "sales_08_reduced";
    if (rate === 0.1) return "sales_10";
    return null;
  }

  // 費用側。まず経過措置の割合を読み取る（80/70/50/30 のいずれか）。
  // \b は使えない。purchase_10_80 の "_80" は下線も語の一部として扱われ、
  // 語の境界と見なされないため一致しない
  const trans = v.match(/(?:^|[^0-9])(80|70|50|30)(?:[^0-9]|$)/);
  if (trans && rate) {
    const pct = trans[1];
    const prefix = rate === 0.08 ? "purchase_08" : "purchase_10";
    return `${prefix}_trans_${pct}` as TaxCategoryCode;
  }

  if (v.includes("exempt") || v.includes("非課税")) return "purchase_exempt";
  if (v.includes("out_of_scope") || v.includes("non_taxable") || v.includes("不課税"))
    return "purchase_out_of_scope";

  if (rate === 0.08) return "purchase_08_reduced";
  if (rate === 0.1) return "purchase_10";
  // 税率が無く、非課税・不課税とも読めないものは判断しない
  return null;
}

/**
 * 税率の持ち方を小数に揃える。
 * 0.1 と 10 が混在していた（AIの書き方が揃っていなかった）。
 * 集計側が rate === 10 で判定していたため、小数で入った行が弾かれていた。
 */
export function normalizeTaxRate(v: number | null | undefined): 0.1 | 0.08 | 0 | null {
  if (v == null) return null;
  if (v === 0.1 || v === 10) return 0.1;
  if (v === 0.08 || v === 8) return 0.08;
  if (v === 0) return 0;
  return null;
}

/**
 * 税込金額から消費税額を取り出す（1円未満切捨て）。
 *
 * gross * 0.1 / 1.1 で計算すると、小数の誤差で 1,100円 の消費税が
 * 99円になる（110/1.1 が 99.999… になる）。整数のまま割る。
 */
export function taxFromGross(gross: number, rate: 0.1 | 0.08): number {
  return rate === 0.1
    ? Math.floor((gross * 10) / 110)
    : Math.floor((gross * 8) / 108);
}

/**
 * 保存する直前に税区分を検査する。
 *
 * マスタに無いコードは null にして落とす。AIが作った造語や、
 * 古い呼び名（taxable_sales / taxable_purchase）をそのまま保存すると、
 * 集計側と一致せずに黙って集計から漏れる。
 * 推測で近い区分に寄せることはしない（納税額が変わるため）。
 */
export function sanitizeTaxCategory(code: string | null | undefined): TaxCategoryCode | null {
  if (!code) return null;
  const v = code.trim();
  return BY_CODE.has(v as TaxCategoryCode) ? (v as TaxCategoryCode) : null;
}

/**
 * その科目の行で選べる税区分（収益は売上側、費用は仕入側）。
 * 資産・負債には税区分を持たせない。ただし仮払消費税の行には、輸入の消費税（税関に納めた額）の区分だけを付けられる
 */
export function taxCategoriesFor(accountType: string, accountName?: string | null): TaxCategoryInfo[] {
  if (accountType === "revenue") return TAX_CATEGORY_LIST.filter((c) => c.side === "sales");
  if (accountType === "expenses") return TAX_CATEGORY_LIST.filter((c) => c.side === "purchase");
  if (accountType === "assets" && accountName && INPUT_TAX_ACCOUNT_NAME.test(accountName))
    return TAX_CATEGORY_LIST.filter((c) => c.importTax);
  // 固定資産を買った行は課税仕入れ（輸入の消費税・貸倒れの区分は使わない）
  if (isFixedAssetAccount(accountType, accountName))
    return TAX_CATEGORY_LIST.filter((c) => c.side === "purchase" && !c.importTax && !c.badDebt);
  return [];
}

/** その科目の行に、その税区分を付けてよいか（保存の前に確かめる） */
export function taxCategoryAllowed(accountType: string, accountName: string | null | undefined, code: string | null | undefined): boolean {
  return Boolean(code) && taxCategoriesFor(accountType, accountName).some((c) => c.code === code);
}

// 消費税がかからない費用・収益（科目名で判断できる代表的なもの）
const PURCHASE_OUT_OF_SCOPE = /給料|給与|賃金|賞与|役員報酬|雑給|退職|法定福利|租税公課|減価償却|寄付|貸倒|法人税|住民税|事業税|繰入/;
const PURCHASE_EXEMPT = /支払利息|支払利子|保険料|支払保証料/;
const SALES_EXEMPT = /受取利息/;
const SALES_OUT_OF_SCOPE = /受取配当|保険金|補助金|助成金|還付|戻入/;

/**
 * 手入力の仕訳で、科目を選んだときに最初に入れておく税区分。
 * 画面に表示して人が確かめる前提の初期値で、変更できる。
 * 給料・租税公課などの不課税、支払利息・保険料などの非課税は科目名で判断し、
 * それ以外の費用・収益は標準税率（10%）とする。
 */
export function defaultTaxCategory(
  accountType: string,
  accountName: string,
  /**
   * 借方か貸方か。固定資産の科目は、買った（借方の）行だけ課税仕入れにする。
   * 減価償却・売却で減らす貸方の行に付けると、仕入れが減ったことになり消費税の計算が狂う
   */
  side?: "debit" | "credit"
): TaxCategoryCode | null {
  if (isFixedAssetAccount(accountType, accountName)) return side === "debit" ? "purchase_10" : null;
  if (accountType === "revenue") {
    if (SALES_EXEMPT.test(accountName)) return "sales_exempt";
    if (SALES_OUT_OF_SCOPE.test(accountName)) return "sales_out_of_scope";
    return "sales_10";
  }
  if (accountType === "expenses") {
    if (PURCHASE_OUT_OF_SCOPE.test(accountName)) return "purchase_out_of_scope";
    if (PURCHASE_EXEMPT.test(accountName)) return "purchase_exempt";
    return "purchase_10";
  }
  return null;
}

/**
 * 行の科目を変えたときの税区分。
 * 新しい科目の初期値がふつうの「課税10%」で、今の税区分が同じ側（売上・仕入）の課税の区分
 * （8%軽減・経過措置など）なら、今のものを残す。レシートから読んだ8%を、
 * 科目を会議費に直しただけで10%に戻してしまわないため。
 * 新しい科目が非課税・不課税の科目なら、その初期値にする（給料・租税公課など）。
 */
export function taxCategoryOnAccountChange(
  current: string | null | undefined,
  accountType: string,
  accountName: string,
  side?: "debit" | "credit"
): TaxCategoryCode | null {
  const def = defaultTaxCategory(accountType, accountName, side);
  if (def !== "sales_10" && def !== "purchase_10") return def;
  const cur = taxCategoryInfo(current);
  if (cur && cur.side === taxCategoryInfo(def)?.side && cur.rate > 0 && !cur.badDebt && !cur.importTax) return cur.code;
  return def;
}

/**
 * 経過措置の税区分（インボイスの登録番号が無い仕入れ）の割合を、取引の日に合わせる。
 * AIは「登録番号が無い → 経過措置」とまでは決めるが、80・70・50・30% のどれかは取引の日で決まる
 * （2026-10-01 から 70%。割合の表は constants.ts の getInvoiceTransitionRate が唯一の正）。
 * 経過措置でない区分・日付が分からないとき・経過措置の期間を過ぎた日は、そのまま返す。
 */
export function alignTransitionTaxCategory<T extends string | null | undefined>(code: T, date: string | null | undefined): T | TaxCategoryCode {
  const m = typeof code === "string" ? code.match(/^purchase_(10|08)_trans_(?:80|70|50|30)$/) : null;
  if (!m || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return code;
  const rate = getInvoiceTransitionRate(new Date(`${date}T00:00:00Z`));
  const aligned = sanitizeTaxCategory(transitionTaxCategoryCode(rate, m[1] === "08" ? 0.08 : 0.1));
  return aligned ?? code;
}
