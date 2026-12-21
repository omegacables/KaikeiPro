/**
 * 固定資産の提案の決まり（純粋関数）。
 *
 * 「資産を登録」を自分から押す人はほとんどいないので、帳簿の仕訳から固定資産らしい買い物を見つけて提案する。
 *   1. 科目と金額で候補の行を絞る（assetCandidates）
 *   2. 何を買ったかを摘要・証憑からAIが読み、下の表から種類を選ぶ（耐用年数はAIに考えさせず、表の数字を使う）
 *   3. 金額と取得日から、選べる償却方法とおすすめを決める（methodOptions）
 */

import type { DepreciationMethod } from "@/lib/depreciation";
import { isFixedAssetAccount } from "@/lib/tax-category";

/** 固定資産として扱うのは、この額以上（1個または1組。税抜経理なら税抜の額）。これより少なければ、買ったときに全額を経費にする */
export const ASSET_MIN = 100_000;
/** 一括償却資産（3年で均等）にできるのは、この額未満 */
export const LUMP_LIMIT = 200_000;
/** 少額減価償却資産の特例の、1年間の合計の上限 */
export const SMALL_ANNUAL_LIMIT = 3_000_000;

/**
 * 少額減価償却資産の特例（中小企業者等・青色申告）を使える取得価額の上限（この額未満）。
 * 令和8年度税制改正で、2026年4月1日以後に取得したものは30万円未満から40万円未満に上がった。
 */
export function smallAssetLimit(acquisitionDate: string): number {
  return acquisitionDate >= "2026-04-01" ? 400_000 : 300_000;
}

/**
 * よく買う資産の法定耐用年数（減価償却資産の耐用年数等に関する省令 別表第一・第二・第三）。
 * 2026-12-21 に国税庁の耐用年数表と照合。intangible は定額法だけ。
 */
export const ASSET_KINDS = {
  pc: { label: "パソコン・タブレット（サーバー用以外）", life: 4, account: "器具備品" },
  server: { label: "サーバー用の電子計算機", life: 5, account: "器具備品" },
  office_machine: { label: "複合機・コピー機・レジ・タイムレコーダーなどの事務機器", life: 5, account: "器具備品" },
  phone_system: { label: "ビジネスホン（デジタル構内交換設備・デジタルボタン電話設備）", life: 6, account: "器具備品" },
  phone: { label: "そのほかの電話設備・通信機器", life: 10, account: "器具備品" },
  audio_visual: { label: "テレビ・モニター・音響機器", life: 5, account: "器具備品" },
  air_conditioner: { label: "エアコン・暖房機器（壁掛けなど、建物と一体でないもの）", life: 6, account: "器具備品" },
  appliance: { label: "冷蔵庫・洗濯機などの電気・ガス機器", life: 6, account: "器具備品" },
  camera: { label: "カメラ・撮影機", life: 5, account: "器具備品" },
  metal_furniture: { label: "机・いす・キャビネット（主に金属製）", life: 15, account: "器具備品" },
  furniture: { label: "机・いす・キャビネット（金属製以外）", life: 8, account: "器具備品" },
  reception_shop: { label: "応接セット（接客業用）", life: 5, account: "器具備品" },
  reception: { label: "応接セット（接客業用以外）", life: 8, account: "器具備品" },
  showcase_cold: { label: "冷蔵・冷凍ショーケース", life: 6, account: "器具備品" },
  showcase: { label: "陳列棚（冷蔵・冷凍以外）", life: 8, account: "器具備品" },
  sign: { label: "看板・ネオンサイン", life: 3, account: "器具備品" },
  beauty: { label: "理容・美容の機器", life: 5, account: "器具備品" },
  safe: { label: "金庫（手さげ以外）", life: 20, account: "器具備品" },
  car: { label: "普通自動車（排気量0.66リットル超）", life: 6, account: "車両運搬具" },
  light_car: { label: "軽自動車（0.66リットル以下）", life: 4, account: "車両運搬具" },
  truck: { label: "貨物自動車（ダンプ式以外）", life: 5, account: "車両運搬具" },
  motorcycle: { label: "バイク・三輪自動車", life: 3, account: "車両運搬具" },
  bicycle: { label: "自転車", life: 2, account: "車両運搬具" },
  electrical: { label: "建物の電気設備・照明設備", life: 15, account: "建物附属設備" },
  plumbing: { label: "給排水・衛生・ガス設備", life: 15, account: "建物附属設備" },
  shop_fitting: { label: "店用の簡易な装備（短い期間で取り替えるもの）", life: 3, account: "建物附属設備" },
  restaurant: { label: "飲食店の厨房設備", life: 8, account: "機械装置" },
  software: { label: "自社で使うソフトウェア（買い切り・開発）", life: 5, account: "ソフトウェア" },
  other: { label: "そのほか（耐用年数を確かめて入力）", life: null, account: "器具備品" },
} as const satisfies Record<string, { label: string; life: number | null; account: string }>;

export type AssetKind = keyof typeof ASSET_KINDS;
export const isAssetKind = (v: unknown): v is AssetKind => typeof v === "string" && Object.hasOwn(ASSET_KINDS, v);

/** 種類の科目が会社に無いときに、代わりに使う科目 */
const ACCOUNT_FALLBACKS: Record<string, string[]> = {
  器具備品: ["工具器具備品", "工具、器具及び備品", "備品"],
  車両運搬具: ["車両"],
  建物附属設備: ["附属設備", "建物"],
  機械装置: ["機械及び装置", "機械", "器具備品"],
  ソフトウェア: ["ソフトウエア"],
};

/** その会社の固定資産の科目から、種類に合うものを選ぶ */
export function accountForKind<T extends { name: string }>(kind: AssetKind, accounts: T[]): T | null {
  const want = ASSET_KINDS[kind].account;
  for (const name of [want, ...(ACCOUNT_FALLBACKS[want] ?? []), "器具備品"]) {
    const hit = accounts.find((a) => a.name === name);
    if (hit) return hit;
  }
  return accounts[0] ?? null;
}

/** 固定資産がまぎれ込みやすい費用の科目 */
const EXPENSE = /消耗|事務用品|備品|什器|工具|器具|雑費|修繕|車両|通信費|研究|開業費|教材|ソフト|システム|設備|内装/;
/** 毎月の利用料など、買い物ではない科目 */
const NOT_PURCHASE = /リース|レンタル|賃借|燃料|保険|減価償却/;

export type CandidateLine = { id: string; accountName: string; accountType: string; debit: number };
export type CandidateEntry = { id: string; date: string; source: string; origin: string | null; lines: CandidateLine[] };
export type RegisteredAsset = { date: string; cost: number };

const DAY = 86_400_000;

/**
 * 固定資産かもしれない行。
 *   booked=true  … もう固定資産の科目になっているのに、台帳に無い
 *   booked=false … 費用の科目の10万円以上
 * 期首残高・減価償却・売却の仕訳と、同じ額・近い日の資産が台帳にあるものは除く。
 */
export function assetCandidates(entries: CandidateEntry[], registered: RegisteredAsset[]): { entry: CandidateEntry; line: CandidateLine; booked: boolean }[] {
  const left = [...registered];
  const out: { entry: CandidateEntry; line: CandidateLine; booked: boolean }[] = [];
  for (const entry of entries) {
    if (entry.source === "closing" || entry.origin === "asset") continue;
    for (const line of entry.lines) {
      const booked = isFixedAssetAccount(line.accountType, line.accountName);
      const expense = line.accountType === "expenses" && EXPENSE.test(line.accountName) && !NOT_PURCHASE.test(line.accountName);
      if (line.debit < ASSET_MIN || (!booked && !expense)) continue;
      const i = left.findIndex((a) => Math.abs(a.cost - line.debit) < 2 && Math.abs(Date.parse(a.date) - Date.parse(entry.date)) <= 62 * DAY);
      if (i >= 0) {
        left.splice(i, 1);
        continue;
      }
      out.push({ entry, line, booked });
    }
  }
  return out;
}

export type MethodOption = { method: DepreciationMethod; label: string; note: string };

/**
 * 金額と取得日から選べる償却方法。先頭がおすすめ。
 * smallRoom: 少額減価償却資産の特例の、この期の残りの枠（年300万円まで）
 */
export function methodOptions(p: { cost: number; date: string; accountName: string; entityType: "individual" | "corporation" | null; smallRoom: number }): MethodOption[] {
  const out: MethodOption[] = [];
  if (p.cost < smallAssetLimit(p.date) && p.cost <= p.smallRoom)
    out.push({ method: "small_immediate", label: "今期に全額を経費", note: "青色申告の中小企業・個人事業主が使える特例（年300万円まで）" });
  if (p.cost < LUMP_LIMIT) out.push({ method: "lump_sum", label: "3年で均等に経費", note: "一括償却資産。だれでも使えます" });
  // 建物・附属設備・構築物・ソフトウェアは定額法だけ
  const straightOnly = /建物|附属設備|構築物|ソフトウ|特許|商標|営業権/.test(p.accountName);
  const straight: MethodOption = { method: "straight_line", label: "耐用年数で毎年同じ額", note: "定額法" };
  const declining: MethodOption = { method: "declining_balance", label: "耐用年数で初めに多く", note: "定率法" };
  // 届け出ていなければ、法人は定率法・個人は定額法になる
  if (straightOnly) out.push(straight);
  else out.push(...(p.entityType === "individual" ? [straight, declining] : [declining, straight]));
  return out;
}

/** AIへの、種類の一覧 */
export const assetKindList = () =>
  Object.entries(ASSET_KINDS)
    .map(([k, v]) => `${k}: ${v.label}`)
    .join("\n");
