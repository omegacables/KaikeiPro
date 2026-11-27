// 顧問先の基本情報（会社名・住所・電話・登録番号・資本金など）の入力チェック。
// 画面の入力をそのまま保存せず、ここで形をそろえてから clients に書く。

export type ClientProfileInput = {
  name: string;
  business_type: string;
  postal_code: string;
  address: string;
  telephone: string;
  email: string;
  invoice_registration_number: string;
  /** 資本金（円）。カンマ入りの文字でもよい。空欄は「未登録」 */
  capital_amount: string;
};

export type ClientProfileUpdate = {
  name: string;
  business_type: string | null;
  postal_code: string | null;
  address: string | null;
  telephone: string | null;
  email: string | null;
  invoice_registration_number: string | null;
  capital_amount?: number | null;
};

/** ハイフンに見える記号（Macの日本語入力の「−」、長音「ー」、各種ダッシュ） */
const HYPHEN_LIKE = /[\u2010-\u2015\u2212\u30fc\uff70]/g;

/** 全角の英数字・記号を半角にそろえる（「Ｔ１２３」→「T123」）。ハイフンに見える記号も「-」にする */
export function toHalfWidth(s: string): string {
  return s
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/　/g, " ")
    .replace(HYPHEN_LIKE, "-");
}

function blankToNull(s: string): string | null {
  const t = s.trim();
  return t === "" ? null : t;
}

/**
 * 入力を検証して、保存する形に直す。
 * 問題があれば errors に「どの欄が・なぜ」を入れて返す（その場合 value は使わない）。
 * 個人事業主には資本金が無いので、includeCapital=false なら資本金は触らない。
 */
export function normalizeClientProfile(
  input: ClientProfileInput,
  { includeCapital }: { includeCapital: boolean },
): { value: ClientProfileUpdate; errors: string[] } {
  const errors: string[] = [];

  const name = input.name.trim();
  if (!name) errors.push("会社名・屋号を入れてください。");

  let invoice: string | null = null;
  const rawInvoice = toHalfWidth(input.invoice_registration_number).replace(/[\s-]/g, "").toUpperCase();
  if (rawInvoice) {
    if (/^T\d{13}$/.test(rawInvoice)) invoice = rawInvoice;
    else errors.push("インボイス登録番号は「T＋数字13桁」で入れてください（例: T1234567890123）。");
  }

  const email = blankToNull(toHalfWidth(input.email));
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.push("メールアドレスの形が正しくありません。");
  }

  const postal = blankToNull(toHalfWidth(input.postal_code));
  if (postal && !/^\d{3}-?\d{4}$/.test(postal)) {
    errors.push("郵便番号は数字7桁で入れてください（例: 100-0001）。");
  }

  const value: ClientProfileUpdate = {
    name,
    business_type: blankToNull(input.business_type),
    postal_code: postal && postal.length === 7 ? `${postal.slice(0, 3)}-${postal.slice(3)}` : postal,
    address: blankToNull(input.address),
    telephone: blankToNull(toHalfWidth(input.telephone)),
    email,
    invoice_registration_number: invoice,
  };

  if (includeCapital) {
    const rawCapital = toHalfWidth(input.capital_amount).replace(/[,\s円]/g, "");
    if (rawCapital === "") {
      value.capital_amount = null;
    } else if (/^\d+$/.test(rawCapital)) {
      value.capital_amount = Number(rawCapital);
    } else {
      errors.push("資本金は円単位の数字で入れてください（例: 10,000,000）。");
    }
  }

  return { value, errors };
}
