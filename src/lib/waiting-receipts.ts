/**
 * 支払方法が分からず、通帳・カードの明細を待っている書類の処理（サーバー処理からだけ呼ぶ。
 * 呼び出し側で顧問先への書き込みの権限を確かめておくこと）。組み合わせの決まりは src/lib/payment-method.ts。
 *
 * 明細の行から作った仕訳に書類を付けて、1つの取引にする。書類から2本目の仕訳は作らない。
 */

import { AUTO_CONFIRM_CONFIDENCE, documentReviewReasons } from "@/lib/auto-approve";
import { isEntertainmentKind } from "@/lib/entertainment";
import { fetchAllRows } from "@/lib/fetch-all";
import { fitsWaiting, isPaymentMethod, matchWaiting, paymentFromStatement, type PaymentMethod, type WaitingDoc } from "@/lib/payment-method";
import { sameName } from "@/lib/settlement";
import { judgeSamePayee, loadSettlementData, type AutoSettled, type MoneyRow } from "@/lib/settlement-store";
import { attachReceipt, dbFail, type Db, type Page } from "@/lib/settlement-write";
import { sanitizeTaxCategory } from "@/lib/tax-category";
import type { Json } from "@/types/database";
import type { OcrResult } from "@/types/index";

/** 同じ相手について、人が前に教えてくれた支払方法。答えが分かれているときは使わない */
export async function taughtPaymentMethod(db: Db, clientId: string, vendor: string): Promise<PaymentMethod | null> {
  const { data } = await db
    .from("receipts")
    .select("payment_method")
    .eq("client_id", clientId)
    .eq("ocr_result->>vendor_name", vendor)
    .eq("ocr_result->>payment_source", "user")
    .not("payment_method", "is", null)
    .order("uploaded_at", { ascending: false })
    .limit(5);
  const methods = new Set((data ?? []).map((r) => r.payment_method as string));
  const [only] = methods;
  return methods.size === 1 && isPaymentMethod(only) ? only : null;
}

type Row = { id: string; direction: string | null; document_type: string | null; original_filename: string | null; ocr_result: OcrResult };

const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** 待っている書類と、届いている明細の仕訳を組む。用途まで決まったものだけを返す */
export async function settleWaitingReceipts(db: Db, clientId: string, opts: { receiptIds?: string[] } = {}): Promise<AutoSettled[]> {
  const out: AutoSettled[] = [];
  try {
    const rows = await fetchAllRows<Row>((f, t) => {
      let q = db
        .from("receipts")
        .select("id, direction, document_type, original_filename, ocr_result")
        .eq("client_id", clientId)
        .eq("ocr_result->>payment_wait", "true")
        .neq("status", "journalized");
      if (opts.receiptIds) q = q.in("id", opts.receiptIds);
      return q.order("id").range(f, t) as unknown as Page<Row>;
    });
    const docs: WaitingDoc[] = [];
    for (const r of rows) {
      // 読み取り直した書類など、仕訳がもうあるものは待たない
      const { data: made } = await db.from("journal_entries").select("id").eq("receipt_id", r.id).limit(1);
      if (made?.length) {
        dbFail((await db.from("receipts").update({ status: "journalized", ocr_result: { ...r.ocr_result, payment_wait: undefined } as unknown as Json }).eq("id", r.id)).error);
        continue;
      }
      const amount = r.ocr_result.amount_jpy ?? r.ocr_result.amount_total;
      if (!r.ocr_result.date || !amount || !r.ocr_result.vendor_name) continue;
      docs.push({
        id: r.id,
        date: r.ocr_result.date,
        amount,
        direction: r.direction === "issued" ? "in" : "out",
        names: [r.ocr_result.vendor_name],
        documentType: r.document_type,
        foreign: !!r.ocr_result.currency && r.ocr_result.currency !== "JPY",
      });
    }
    if (docs.length === 0) return out;

    const dates = docs.map((d) => d.date).sort();
    const { moneys: all } = await loadSettlementData(db, clientId, { from: shift(dates[0], -50), to: shift(dates[dates.length - 1], 210) });
    const moneys = all.filter((m) => m.kind === "entry" && !m.locked);
    const ask = docs.flatMap((d) => moneys.filter((m) => fitsWaiting(d, m) && !sameName(m.text, d.names)).map((m) => ({ d, m }))).slice(0, 60);
    const judged = new Set<string>();
    if (ask.length) {
      const res = await judgeSamePayee(ask).catch((e) => {
        console.error("[waiting] 相手の名前の照合に失敗:", e);
        return ask.map(() => false);
      });
      ask.forEach((p, i) => res[i] && judged.add(`${p.d.id}:${p.m.id}`));
    }
    const pairs = matchWaiting(docs, moneys, (d, m) => sameName(m.text, d.names) === true || judged.has(`${d.id}:${m.id}`));
    for (const p of pairs) {
      const row = rows.find((r) => r.id === p.doc.id) as Row;
      const money = moneys.find((m) => m.id === p.money.id) as MoneyRow;
      try {
        if (await adopt(db, clientId, row, p.doc, money)) out.push({ moneyId: money.id, docId: row.id, kind: "same", keptId: money.id, name: p.doc.names[0], amount: money.amount });
      } catch (e) {
        console.error("[waiting] 明細と書類をつなげませんでした:", e);
      }
    }
  } catch (e) {
    console.error("[waiting] 明細を待っている書類の処理に失敗:", e);
  }
  return out;
}

/** 書類を明細の仕訳に付ける。用途まで決まっていれば true（決まっていなければ、明細の行の質問で確かめる） */
async function adopt(db: Db, clientId: string, row: Row, doc: WaitingDoc, money: MoneyRow): Promise<boolean> {
  const entry = money.entry;
  if (!entry) return false;
  // 明細だけでは用途が決まらなかった行は、書類の中身（品目など）から決める
  const lines = entry.needs_review ? await linesFromReceipt(db, clientId, row, doc, money.amount).catch(() => null) : null;
  await attachReceipt(db, entry, money.direction, { receiptId: row.id, date: doc.date, name: doc.names[0], amount: doc.amount }, lines);
  const method = paymentFromStatement(money);
  dbFail(
    (
      await db
        .from("receipts")
        .update({
          status: "journalized",
          payment_method: method,
          reviewed_at: new Date().toISOString(),
          ocr_result: { ...row.ocr_result, payment_wait: undefined, payment_method: method, payment_source: "statement" } as unknown as Json,
        })
        .eq("id", row.id)
    ).error
  );
  return !entry.needs_review || lines !== null;
}

/** 書類からAIが考えた費用の行。迷い・食い違いがあれば null */
async function linesFromReceipt(db: Db, clientId: string, row: Row, doc: WaitingDoc, amount: number): Promise<Record<string, unknown>[] | null> {
  // 人が「これでよい」を押した書類は、読みにくいところを確かめ終わっている
  if (!(row.ocr_result as { reviewed_at?: string }).reviewed_at && documentReviewReasons(row.ocr_result).length > 0) return null;
  // ai-journal は突き合わせ（settlement-store）を使うので、ここで読み込む
  const { generateJournalSuggestion } = await import("@/actions/ai-journal");
  const s = await generateJournalSuggestion(row.id, null, { suggestOnly: true });
  if (s.confidence < AUTO_CONFIRM_CONFIDENCE || s.question) return null;
  const debit = s.lines.filter((l) => l.debit_amount > 0);
  // 外貨は、カード会社が実際に請求した円の額にそろえる
  if (doc.foreign && debit.length === 1) debit[0] = { ...debit[0], debit_amount: amount };
  if (Math.abs(debit.reduce((t, l) => t + l.debit_amount, 0) - amount) >= 1) return null;
  const { data: accounts } = await db.from("accounts").select("id, name, client_id").or(`client_id.eq.${clientId},client_id.is.null`).eq("is_active", true).in("name", debit.map((l) => l.account_name));
  const lines = debit.map((l, i) => {
    const hit = (accounts ?? []).filter((a) => a.name === l.account_name);
    return {
      account_id: (hit.find((a) => a.client_id) ?? hit[0])?.id,
      debit_amount: l.debit_amount,
      credit_amount: 0,
      tax_category: sanitizeTaxCategory(l.tax_category),
      tax_rate: l.tax_rate ?? null,
      entertainment_kind: isEntertainmentKind(l.entertainment_kind) ? l.entertainment_kind : null,
      attendees: Number.isInteger(l.attendees) && (l.attendees as number) > 0 ? l.attendees : null,
      sort_order: i,
    };
  });
  return lines.every((l) => l.account_id) ? lines : null;
}
