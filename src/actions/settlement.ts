"use server";

/**
 * 入金消込の画面。通帳・カードの明細と、請求書・領収書の突き合わせ（仕組みは src/lib/settlement-store.ts）。
 */

import { createAdminSupabaseClient } from "@/lib/supabase";
import { assertClientAccess, assertClientWriter } from "@/lib/authz";
import { fetchAllRows } from "@/lib/fetch-all";
import { toResult, type ActionResult } from "@/lib/action-result";
import { pairKind, transferFee, type Direction, type Pair } from "@/lib/settlement";
import { autoSettle, loadSettlementData, suggestPairs, type DocRow, type MoneyRow, type UnbookedInvoice } from "@/lib/settlement-store";
import { dbFail, patchMetadata, removePaymentFee, settlePairRows, undoSettlement, type Page, type Settlement } from "@/lib/settlement-write";
import { issueInvoiceWithJournal } from "./invoices";

/** 画面の左側: お金の動き */
export type BoardMoney = {
  id: string;
  kind: "entry" | "payment";
  source: "bank" | "card";
  date: string;
  amount: number;
  label: string;
  undecided: boolean;
  locked: boolean;
};

/** 画面の右側: 請求書・領収書 */
export type BoardDoc = {
  id: string;
  date: string;
  dueDate: string | null;
  remaining: number;
  total: number;
  name: string;
  title: string;
  /** 請求書の画面のもの（false なら証憑として入れたもの） */
  isInvoice: boolean;
  /** まだ計上していない請求書。組むと先に計上する */
  unbooked: boolean;
  /** 払ったとき・もらったときの科目が決まっている（未払い・未入金の）書類。false は支払い済みの領収書で、候補にだけ出す */
  open: boolean;
  locked: boolean;
};

/** entry=明細の仕訳を書類と組んだもの、allocation=登録した入金を請求書と組んだもの、document=登録した入金を証憑と組んだもの */
export type UndoTarget = { type: "entry"; id: string } | { type: "allocation"; id: string } | { type: "document"; id: string; paymentId: string };

export type BoardDone = {
  /** 取り消すときに渡すもの */
  undo: UndoTarget;
  date: string;
  money: string;
  doc: string;
  /** 消し込んだ額（手数料を含む） */
  amount: number;
  /** そのうち、入金から引かれていた振込手数料 */
  fee: number;
};

export type SettlementBoard = { moneys: BoardMoney[]; docs: BoardDoc[]; pairs: Pair[]; done: BoardDone[] };

const isOpenDoc = (d: DocRow | UnbookedInvoice) => !/預金|^現金$/.test(d.account.accountName) && d.paidBy !== "card" && d.paidBy !== "e_money";

export async function getSettlementBoard(clientId: string, direction: Direction): Promise<ActionResult<SettlementBoard>> {
  return toResult(async () => {
    await assertClientAccess(clientId);
    const admin = createAdminSupabaseClient();
    const data = await loadSettlementData(admin, clientId);
    const unbooked = new Set(data.unbooked.map((d) => d.id));
    const mine = {
      moneys: data.moneys.filter((m) => m.direction === direction),
      docs: data.docs.filter((d) => d.direction === direction),
      unbooked: data.unbooked.filter((d) => d.direction === direction),
    };
    const pairs = suggestPairs(mine);
    const paired = new Set(pairs.map((p) => p.docId));
    return {
      moneys: mine.moneys
        .map((m: MoneyRow): BoardMoney => ({ id: m.id, kind: m.kind, source: m.source, date: m.date, amount: m.amount, label: m.label, undecided: m.undecided, locked: m.locked }))
        .sort((a, b) => b.date.localeCompare(a.date)),
      docs: [...mine.docs, ...mine.unbooked]
        .filter((d) => isOpenDoc(d) || paired.has(d.id))
        .map(
          (d): BoardDoc => ({
            id: d.id,
            date: d.date,
            dueDate: d.dueDate,
            remaining: d.remaining,
            total: d.total,
            name: d.names[0] ?? "相手の名前なし",
            title: d.title,
            isInvoice: d.invoiceId !== null,
            unbooked: unbooked.has(d.id),
            open: isOpenDoc(d),
            locked: d.locked,
          })
        )
        .sort((a, b) => (a.dueDate ?? a.date).localeCompare(b.dueDate ?? b.date)),
      pairs,
      done: await loadDone(admin, clientId, direction),
    };
  });
}

/** 消し込んだ記録（新しい順） */
async function loadDone(admin: ReturnType<typeof createAdminSupabaseClient>, clientId: string, direction: Direction): Promise<BoardDone[]> {
  type E = {
    id: string;
    entry_date: string;
    description: string | null;
    source: string;
    metadata: { settlement?: Settlement } | null;
    journal_entry_lines: { debit_amount: number | null; accounts: { name: string } | null }[];
  };
  const entries = await fetchAllRows<E>(
    (f, t) =>
      admin
        .from("journal_entries")
        .select("id, entry_date, description, source, metadata, journal_entry_lines ( debit_amount, accounts:account_id ( name ) )")
        .eq("client_id", clientId)
        .or("metadata->settlement->>doc_entry_id.not.is.null,metadata->settlement->payments.not.is.null")
        .order("id")
        .range(f, t) as unknown as Page<E>
  );
  const out: BoardDone[] = [];
  const viaEntry = new Set<string>();
  const viaDocument: { entry: E; id: string; amount: number }[] = [];
  for (const e of entries) {
    const s = e.metadata?.settlement;
    if (!s) continue;
    if (s.payment_id) viaEntry.add(s.payment_id);
    for (const p of s.payments ?? []) viaDocument.push({ entry: e, ...p });
    if (!s.doc_entry_id) continue;
    const isIn = e.source === "bank" && e.journal_entry_lines.some((l) => /預金/.test(l.accounts?.name ?? "") && (Number(l.debit_amount) || 0) > 0);
    if ((direction === "in") !== isIn) continue;
    out.push({ undo: { type: "entry", id: e.id }, date: e.entry_date, money: e.description ?? "摘要なし", doc: s.doc_name ?? "", amount: s.amount ?? 0, fee: s.fee ?? 0 });
  }
  if (direction === "in") {
    type P = {
      id: string;
      payment_date: string;
      amount: number;
      memo: string | null;
      business_partners: { name: string } | null;
      payment_allocations: { id: string; allocated_amount: number; invoices: { invoice_number: string } | null }[];
    };
    const payments = await fetchAllRows<P>(
      (f, t) =>
        admin
          .from("payments")
          .select("id, payment_date, amount, memo, business_partners:business_partner_id ( name ), payment_allocations ( id, allocated_amount, invoices:invoice_id ( invoice_number ) )")
          .eq("client_id", clientId)
          .order("id")
          .range(f, t) as unknown as Page<P>
    );
    for (const d of viaDocument) {
      const p = payments.find((x) => x.id === d.id);
      if (p) out.push({ undo: { type: "document", id: d.entry.id, paymentId: d.id }, date: p.payment_date, money: p.memo || p.business_partners?.name || "", doc: d.entry.description ?? "", amount: d.amount, fee: Math.max(0, d.amount - Number(p.amount)) });
    }
    for (const p of payments) {
      if (viaEntry.has(p.id)) continue;
      // 入金の額より多く消し込んでいる分が、引かれていた手数料
      const fee = Math.max(0, Math.round(p.payment_allocations.reduce((s, a) => s + (Number(a.allocated_amount) || 0), 0) - Number(p.amount)));
      for (const [i, a] of p.payment_allocations.entries()) {
        out.push({ undo: { type: "allocation", id: a.id }, date: p.payment_date, money: p.memo || p.business_partners?.name || "", doc: `${p.business_partners?.name ?? ""} ${a.invoices?.invoice_number ?? ""}`.trim(), amount: Number(a.allocated_amount) || 0, fee: i === 0 ? fee : 0 });
      }
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 200);
}

/** 選んだ組を消し込む。1組が失敗しても残りは続け、失敗した理由を返す */
export async function settlePairs(clientId: string, pairs: { moneyId: string; docId: string; /** 差額を振込手数料にする */ withFee?: boolean }[]): Promise<ActionResult<{ done: number; errors: string[] }>> {
  return toResult(async () => {
    const userId = await assertClientWriter(clientId);
    const admin = createAdminSupabaseClient();
    const errors: string[] = [];
    let done = 0;
    let data = await loadSettlementData(admin, clientId);
    for (const p of pairs.slice(0, 50)) {
      try {
        // まだ計上していない請求書は、先に計上する（売掛金が無いまま消し込むと、残高がマイナスになる）
        const invoice = data.unbooked.find((d) => d.id === p.docId);
        if (invoice) {
          await issueInvoiceWithJournal(invoice.invoiceId, { settle: false });
          data = await loadSettlementData(admin, clientId);
        }
        const money = data.moneys.find((m) => m.id === p.moneyId);
        const doc = data.docs.find((d) => d.id === p.docId || (invoice !== undefined && d.invoiceId === invoice.invoiceId));
        if (!money || !doc) throw new Error("もう消し込まれているか、削除されています。画面を読み込み直してください");
        const kind = pairKind(money, doc);
        if (!kind) throw new Error("この組み合わせは消し込めません");
        const fee = p.withFee ? transferFee(money, doc.remaining, kind) : 0;
        if (fee === null) throw new Error("この差額は、振込手数料として消し込めません（1,100円まで）");
        await settlePairRows(admin, clientId, money, doc, kind, { auto: false, userId, fee });
        // 次の組で、残りの額や仕訳を古いまま使わない
        data.moneys = data.moneys.filter((m) => m.id !== money.id);
        doc.remaining -= money.amount + fee;
        if (doc.remaining < 1) data.docs = data.docs.filter((d) => d.id !== doc.id);
        done++;
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
    return { done, errors };
  });
}

/** 消込を取り消す（明細の仕訳は、消し込む前の科目に戻す。登録した入金と、その仕訳は残る） */
export async function undoPair(clientId: string, target: UndoTarget): Promise<ActionResult<null>> {
  return toResult(async () => {
    await assertClientWriter(clientId);
    const admin = createAdminSupabaseClient();
    if (target.type === "allocation") {
      const { data } = await admin.from("payment_allocations").select("id, invoice_id, payment_id, payments!inner ( client_id )").eq("id", target.id).eq("payments.client_id", clientId).maybeSingle();
      if (!data) throw new Error("この消込は、もう取り消されています");
      await removePaymentFee(admin, clientId, data.payment_id);
      dbFail((await admin.from("payment_allocations").delete().eq("id", target.id)).error);
      dbFail((await admin.from("invoices").update({ status: "issued" }).eq("id", data.invoice_id).eq("status", "paid")).error);
      return null;
    }
    const { data } = await admin.from("journal_entries").select("id, metadata").eq("id", target.id).eq("client_id", clientId).maybeSingle();
    if (!data) throw new Error("仕訳が見つかりません");
    if (target.type === "entry") {
      await undoSettlement(admin, target.id);
      return null;
    }
    const s = (data.metadata as { settlement?: Settlement } | null)?.settlement ?? {};
    await removePaymentFee(admin, clientId, target.paymentId);
    const payments = (s.payments ?? []).filter((p) => p.id !== target.paymentId);
    await patchMetadata(admin, target.id, { settlement: { ...s, payments } });
    return null;
  });
}

/** 仕訳入力の画面から通帳・カードの明細を登録したあと、先に入っている請求書・領収書と突き合わせる */
export async function settleImported(clientId: string, entryIds: string[]): Promise<ActionResult<{ settled: number; merged: number }>> {
  return toResult(async () => {
    const userId = await assertClientWriter(clientId);
    const admin = createAdminSupabaseClient();
    const res = await autoSettle(admin, clientId, entryIds, userId);
    return { settled: res.filter((r) => r.kind === "settle").length, merged: res.filter((r) => r.kind === "same").length };
  });
}
