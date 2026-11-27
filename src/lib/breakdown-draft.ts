/**
 * 勘定科目内訳明細書の下書きを、帳簿から作る（純粋関数）。
 *
 * 各様式が「どの科目を書くか」（ITEM_FORM_SPECS の isTargetAccount）を持っているので、
 *   - その科目の期末残高（損益の科目は当期の額）
 *   - 取引先ごとの補助科目の残高（売掛金・買掛金など）
 * から、相手先ごとの行を作る。補助科目に分かれていない残りは「相手先なし」の1行にする
 * （人が名前を入れる）。合計は必ず科目の残高と同じになるので、試算表との照合がそろう。
 *
 * 経理を知らない人が、相手先を一つずつ探して金額を打たなくても済むようにするため。
 */

import { naturalBalance, type BalanceAccount } from "@/lib/breakdown";
import type { BreakdownItem, ItemFormSpec } from "@/lib/breakdown-items";

/** 補助科目ごとの残高（借方をプラスとした符号付き） */
export type SubBalance = {
  accountId: string;
  subAccountId: string;
  subAccountName: string;
  partner: { id: string; name: string; address: string | null; registrationNumber: string | null } | null;
  /** 借方をプラスとした符号付き */
  amount: number;
};

/** ①預貯金の「種類」欄に入れられる値 */
const DEPOSIT_KINDS = ["普通預金", "当座預金", "定期預金", "定期積金", "通知預金", "別段預金", "貯蓄預金"];

export function draftItemsFromBooks(
  spec: ItemFormSpec,
  balances: BalanceAccount[],
  subBalances: SubBalance[],
  newId: () => string
): BreakdownItem[] {
  if (!spec.isTargetAccount) return [];
  const targets = balances.filter((a) => spec.isTargetAccount!(a) && naturalBalance(a) !== 0);
  const items: BreakdownItem[] = [];
  const push = (it: Omit<BreakdownItem, "id" | "section" | "sortOrder">) =>
    items.push({ ...it, id: newId(), section: "main", sortOrder: items.length });

  for (const a of targets) {
    // 科目の性質の向き（資産・費用は借方、負債・収益は貸方）を正にする
    const sign = naturalBalance({ category: a.category, currentBalance: 1 });
    const subs = subBalances
      .filter((s) => s.accountId === a.id && s.amount !== 0)
      .map((s) => ({ ...s, amount: s.amount * sign }))
      .sort((x, y) => y.amount - x.amount);
    const details: BreakdownItem["details"] =
      spec.key === "1" ? { kind: DEPOSIT_KINDS.includes(a.name) ? a.name : "その他", bank: "", branch: "", account_no: "" } : {};

    for (const s of subs) {
      push({
        accountId: a.id,
        partnerId: s.partner?.id ?? null,
        name: s.partner?.name ?? s.subAccountName,
        address: s.partner?.address ?? "",
        registrationNumber: s.partner?.registrationNumber ?? "",
        relationship: "",
        amount: Math.round(s.amount),
        note: "",
        details: { ...details },
      });
    }
    const rest = naturalBalance(a) - subs.reduce((t, s) => t + s.amount, 0);
    if (Math.round(rest) !== 0) {
      push({
        accountId: a.id,
        partnerId: null,
        name: "",
        address: "",
        registrationNumber: "",
        relationship: "",
        amount: Math.round(rest),
        // 補助科目に分かれていない分。相手先が分かれば名前を入れてもらう
        note: subs.length > 0 ? "相手先の分からない分" : "",
        details: { ...details },
      });
    }
  }
  return items;
}
