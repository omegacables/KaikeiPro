/**
 * 決算の仕訳（減価償却・貸倒引当金・消費税等・法人税等）を作る前の確かめ。
 *
 * 決算の画面は「当期」（今日を含む期）で開く。決算をするのは多くの場合「前期」だが、
 * 当期にまだ取引が無いと残高が前期末のままなので、当期でも前期と同じ数字が出てしまい、
 * そのまま作ると決算日の違う（1年先の）仕訳ができる。取引の無い期で作ろうとしたら知らせる。
 */
import { countPeriodTransactions } from "@/actions/closing";

export async function confirmClosingPeriod(clientId: string, startDate: string, endDate: string): Promise<boolean> {
  const n = await countPeriodTransactions(clientId, startDate, endDate).catch(() => 1);
  if (n > 0) return true;
  return confirm(
    `この期（${startDate} 〜 ${endDate}）には、まだ取引の仕訳が1件もありません。\n` +
      `前の期の決算の仕訳を作るなら「キャンセル」を押し、画面の上の「前期」を押してから作ってください。\n\n` +
      `このまま ${endDate} 付けで作りますか？`
  );
}
