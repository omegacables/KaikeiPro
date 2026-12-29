/**
 * 消込の書き込み（サーバー処理からだけ呼ぶ。呼び出し側で顧問先への書き込みの権限を確かめておくこと）。
 *
 * 突き合わせの記録は、仕訳の metadata.settlement に残す:
 *   明細の仕訳（settle）… { doc_entry_id, amount, line_id, before（直す前の行）, payment_id, invoice_id }
 *   1本にした仕訳（same）… { same: true, ほか（消した側の控え） }
 *   書類の仕訳（入金消込の画面の入金と組んだとき）… { payments: [{ id, amount }] }
 * 入金消込の画面の入金とつながっている仕訳には metadata.payment_id が付く。
 * 振込手数料を足した仕訳には metadata.fee（足した行の控え。取り消すときに外す）が付く。
 */

import { partnerSubAccountId } from "@/lib/partner-sub-accounts";
import { UNDECIDED_PARTNER_NAME } from "@/lib/deposit-partner";
import { moneySide, sameName, type PairKind, type SettleLine } from "@/lib/settlement";
import type { DocRow, MoneyRow } from "@/lib/settlement-store";
import type { createAdminSupabaseClient } from "@/lib/supabase";
import type { Json } from "@/types/database";

export type Db = ReturnType<typeof createAdminSupabaseClient>;
export type Page<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;
export type Allocation = { allocated_amount: number };

type LineRow = {
  id: string;
  account_id: string;
  debit_amount: number | null;
  credit_amount: number | null;
  sub_account_id: string | null;
  sort_order: number;
  accounts: { name: string } | null;
} & Record<string, unknown>;

export type Settlement = {
  doc_entry_id?: string;
  amount?: number;
  line_id?: string;
  before?: Record<string, unknown>[];
  payment_id?: string;
  invoice_id?: string;
  invoice_status?: string;
  same?: boolean;
  payments?: { id: string; amount: number }[];
  auto?: boolean;
  at?: string;
  doc_name?: string;
  /** amount のうち、入金から引かれていた振込手数料 */
  fee?: number;
};

/** 仕訳に足した振込手数料: 増やした売掛金の行と、足した行 */
type FeeRecord = { amount: number; credit_line_id: string; line_ids: string[] };

export type EntryRow = {
  id: string;
  entry_date: string;
  description: string | null;
  source: string;
  status: string;
  needs_review: boolean;
  receipt_id: string | null;
  metadata: ({ settlement?: Settlement; payment_id?: string; fee?: FeeRecord; /** 明細に書いてあるとおりの文字 */ statement_text?: string } & Record<string, unknown>) | null;
  journal_entry_lines: LineRow[];
};

export const ENTRY_COLUMNS =
  "id, entry_date, description, source, status, needs_review, receipt_id, metadata, journal_entry_lines ( *, accounts:account_id ( name ) )";

export const toLines = (e: EntryRow): SettleLine[] =>
  e.journal_entry_lines.map((l) => ({
    accountId: l.account_id,
    accountName: l.accounts?.name ?? "",
    debit: Number(l.debit_amount) || 0,
    credit: Number(l.credit_amount) || 0,
    subAccountId: l.sub_account_id,
  }));

export const isStatement = (source: string): source is "bank" | "card" => source === "bank" || source === "card";
export const allocated = (rows: Allocation[] | null | undefined) => (rows ?? []).reduce((s, a) => s + (Number(a.allocated_amount) || 0), 0);

export function dbFail(error: { message: string } | null | undefined): void {
  if (!error) return;
  throw new Error(/[ぁ-ん]/.test(error.message) ? error.message : `消込の保存に失敗しました（${error.message}）`);
}

/** 仕訳の metadata の一部だけを書き換える */
export async function patchMetadata(db: Db, entryId: string, patch: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<void> {
  const { data, error: readError } = await db.from("journal_entries").select("metadata").eq("id", entryId).single();
  dbFail(readError);
  const { error } = await db
    .from("journal_entries")
    .update({ metadata: { ...((data?.metadata as Record<string, unknown> | null) ?? {}), ...patch } as unknown as Json, ...extra })
    .eq("id", entryId);
  dbFail(error);
}

/** 行の控え・写しから、入れ直すのに要らない欄を外す */
function plainLine(l: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...l };
  for (const k of ["id", "accounts", "created_at", "journal_entry_id"]) delete copy[k];
  return copy;
}

/** 仕訳の行を入れ替える。先に新しい行を入れ、だめなら元のまま残す。新しい行の id を返す */
async function replaceLines(db: Db, entryId: string, removeIds: string[], add: Record<string, unknown>[]): Promise<string[]> {
  const { data, error } = await db
    .from("journal_entry_lines")
    .insert(add.map((l) => ({ ...plainLine(l), journal_entry_id: entryId })) as never)
    .select("id");
  dbFail(error);
  const ids = ((data ?? []) as { id: string }[]).map((r) => r.id);
  const { error: delError } = await db.from("journal_entry_lines").delete().in("id", removeIds);
  if (delError) {
    await db.from("journal_entry_lines").delete().in("id", ids);
    dbFail(delError);
  }
  return ids;
}

/** 書類と合った仕訳は、用途が分かったので確認済にする */
const confirmPatch = (e: EntryRow) => ({ needs_review: false, ...(e.status === "draft" ? { status: "confirmed" } : {}) });

/** 「何の支払いですか」の質問は、書類と合えば答えが要らない */
async function resolveInbox(db: Db, entryId: string): Promise<void> {
  await db
    .from("ai_inbox_items")
    .update({ status: "resolved", resolved_at: new Date().toISOString() })
    .eq("journal_entry_id", entryId)
    .eq("kind", "statement")
    .eq("status", "open");
}

/** 明細の仕訳の、お金の側ではない行 */
const otherSide = (e: EntryRow, direction: "in" | "out") => e.journal_entry_lines.filter((l) => (Number(direction === "in" ? l.credit_amount : l.debit_amount) || 0) > 0);

/** 明細の仕訳の相手の行を、書類の未払金・買掛金・売掛金に直す（直す前の行は控えておき、取り消せるようにする） */
async function pointEntryAt(db: Db, e: EntryRow, target: { accountId: string; subAccountId: string | null }, record: Settlement): Promise<void> {
  const side = isStatement(e.source) ? moneySide(toLines(e), e.source) : null;
  if (!side) throw new Error("この明細の仕訳は形が複雑なため、自動では直せません。仕訳帳で直してください");
  const old = otherSide(e, side.direction);
  const [lineId] = await replaceLines(
    db,
    e.id,
    old.map((l) => l.id),
    [
      {
        account_id: target.accountId,
        sub_account_id: target.subAccountId,
        debit_amount: side.direction === "out" ? side.amount : 0,
        credit_amount: side.direction === "in" ? side.amount : 0,
        sort_order: Math.min(...old.map((l) => l.sort_order)),
      },
    ]
  );
  await patchMetadata(db, e.id, { settlement: { ...record, line_id: lineId, before: old.map(plainLine), at: new Date().toISOString() } }, confirmPatch(e));
  await resolveInbox(db, e.id);
}

/**
 * 入金の仕訳に、差し引かれていた振込手数料を足す（自社が負担したものとして、支払手数料にする）。
 *   普通預金 21,560 ／ 売掛金 21,560 → 普通預金 21,560・支払手数料 400・仮払消費税 40 ／ 売掛金 22,000
 * exclusive: 税抜経理（消費税を別の行に分けている会社）か
 */
async function addFee(db: Db, clientId: string, entryId: string, fee: number, exclusive: boolean): Promise<void> {
  const { data, error } = await db.from("journal_entries").select(ENTRY_COLUMNS).eq("id", entryId).single();
  dbFail(error);
  const e = data as unknown as EntryRow;
  if (e.metadata?.fee) return;
  const credits = e.journal_entry_lines.filter((l) => (Number(l.credit_amount) || 0) > 0);
  if (credits.length !== 1) throw new Error("入金の仕訳の形が複雑なため、振込手数料を足せません。仕訳帳で直してください");
  const { data: accounts } = await db.from("accounts").select("id, name, client_id").or(`client_id.eq.${clientId},client_id.is.null`).eq("is_active", true).in("name", ["支払手数料", "仮払消費税"]);
  const accountId = (name: string) => {
    const hit = (accounts ?? []).filter((a) => a.name === name);
    return (hit.find((a) => a.client_id) ?? hit[0])?.id as string | undefined;
  };
  const feeId = accountId("支払手数料");
  if (!feeId) throw new Error("勘定科目「支払手数料」が見つからないため、振込手数料の仕訳を作れません");
  const taxId = exclusive ? accountId("仮払消費税") : undefined;
  const tax = taxId ? Math.floor((fee * 10) / 110) : 0;
  const order = Math.max(...e.journal_entry_lines.map((l) => l.sort_order));
  const { data: added, error: addError } = await db
    .from("journal_entry_lines")
    .insert([
      { journal_entry_id: e.id, account_id: feeId, debit_amount: fee - tax, credit_amount: 0, tax_category: "purchase_10", tax_rate: 0.1, sort_order: order + 1 },
      ...(taxId && tax > 0 ? [{ journal_entry_id: e.id, account_id: taxId, debit_amount: tax, credit_amount: 0, tax_category: null, tax_rate: null, sort_order: order + 2 }] : []),
    ])
    .select("id");
  dbFail(addError);
  const lineIds = ((added ?? []) as { id: string }[]).map((l) => l.id);
  const { error: creditError } = await db.from("journal_entry_lines").update({ credit_amount: Number(credits[0].credit_amount) + fee }).eq("id", credits[0].id);
  if (creditError) {
    await db.from("journal_entry_lines").delete().in("id", lineIds);
    dbFail(creditError);
  }
  await patchMetadata(db, e.id, { fee: { amount: fee, credit_line_id: credits[0].id, line_ids: lineIds } satisfies FeeRecord });
}

/** 足した振込手数料を外す。あとから人が仕訳を直していたら（控えた行が無くなっていたら）触らない */
async function removeFee(db: Db, entryId: string): Promise<void> {
  const { data } = await db.from("journal_entries").select(ENTRY_COLUMNS).eq("id", entryId).maybeSingle();
  const e = data as unknown as EntryRow | null;
  const fee = e?.metadata?.fee;
  if (!e || !fee) return;
  const credit = e.journal_entry_lines.find((l) => l.id === fee.credit_line_id);
  if (credit && fee.line_ids.every((id) => e.journal_entry_lines.some((l) => l.id === id))) {
    dbFail((await db.from("journal_entry_lines").update({ credit_amount: Number(credit.credit_amount) - fee.amount }).eq("id", credit.id)).error);
    dbFail((await db.from("journal_entry_lines").delete().in("id", fee.line_ids)).error);
  }
  const rest = { ...(e.metadata ?? {}) };
  delete rest.fee;
  dbFail((await db.from("journal_entries").update({ metadata: rest as unknown as Json }).eq("id", e.id)).error);
}

/** 登録した入金の消込を取り消すとき、その入金の仕訳から振込手数料を外す */
export async function removePaymentFee(db: Db, clientId: string, paymentId: string): Promise<void> {
  const { data, error } = await db.from("journal_entries").select("id").eq("client_id", clientId).eq("metadata->>payment_id", paymentId);
  dbFail(error);
  for (const r of data ?? []) await removeFee(db, r.id as string);
}

/** 仕訳を1本消す（同じ取引を1本にするとき）。呼ぶ前に、つながっているものを残す側に付け替えておく */
async function dropEntry(db: Db, entryId: string): Promise<void> {
  dbFail((await db.from("journal_entry_lines").delete().eq("journal_entry_id", entryId)).error);
  dbFail((await db.from("journal_entries").delete().eq("id", entryId)).error);
}

/** 消した側の仕訳の控え */
const snapshot = (e: EntryRow) => ({
  entry_date: e.entry_date,
  description: e.description,
  lines: e.journal_entry_lines.map((l) => ({ account: l.accounts?.name ?? "", debit: l.debit_amount, credit: l.credit_amount })),
});

/** 同じ取引の仕訳を1本にする。残した仕訳の id を返す */
async function mergeSame(db: Db, money: MoneyRow, doc: DocRow, keepDoc: boolean, auto: boolean): Promise<string> {
  const s = money.entry as EntryRow;
  const d = doc.entry;
  const at = new Date().toISOString();
  if (keepDoc) {
    for (const table of ["statement_lines", "card_transactions", "bank_transactions"] as const) {
      dbFail((await db.from(table).update({ journal_entry_id: d.id }).eq("journal_entry_id", s.id)).error);
    }
    await resolveInbox(db, s.id);
    await patchMetadata(db, d.id, { settlement: { same: true, auto, at, statement: snapshot(s) } });
    await dropEntry(db, s.id);
    return d.id;
  }
  // 明細の仕訳を残す。用途が決まっていない（質問待ち）か、人がまとめたときは、費用の行は書類から作ったほうを使う
  // （書類には税率・人数などが書いてある）。確認済の明細の仕訳は、そのまま残す
  const docOthers = d.journal_entry_lines.filter((l) => !((Number(doc.direction === "out" ? l.credit_amount : l.debit_amount) || 0) > 0));
  const docTotal = docOthers.reduce((t, l) => t + (Number(doc.direction === "out" ? l.debit_amount : l.credit_amount) || 0), 0);
  if ((s.needs_review || !auto) && !d.needs_review && Math.abs(docTotal - money.amount) < 1) {
    await replaceLines(db, s.id, otherSide(s, money.direction).map((l) => l.id), docOthers);
  }
  await db.from("ai_inbox_items").update({ journal_entry_id: s.id }).eq("journal_entry_id", d.id);
  await patchMetadata(db, s.id, { settlement: { same: true, auto, at, document: snapshot(d) } }, { receipt_id: doc.receiptId, ...(d.needs_review ? {} : confirmPatch(s)) });
  await dropEntry(db, d.id);
  if (!d.needs_review) await resolveInbox(db, s.id);
  return s.id;
}

/**
 * 明細の仕訳に、待っていた書類を付ける（1つの取引にする）。
 * lines: 書類から決めた費用の行。渡すと相手の行をそれに直して確認済にする。null なら行は明細から作ったまま
 */
export async function attachReceipt(db: Db, e: EntryRow, direction: "in" | "out", doc: { receiptId: string; date: string; name: string; amount: number }, lines: Record<string, unknown>[] | null): Promise<void> {
  if (lines) await replaceLines(db, e.id, otherSide(e, direction).map((l) => l.id), lines);
  await patchMetadata(
    db,
    e.id,
    { settlement: { same: true, auto: true, at: new Date().toISOString(), document: { entry_date: doc.date, description: doc.name, amount: doc.amount, lines: [] } } },
    { receipt_id: doc.receiptId, ...(lines ? confirmPatch(e) : {}) }
  );
  if (lines) await resolveInbox(db, e.id);
}

/** 消し込んだ額が請求額に届いた請求書を「入金済」にする。変えた件数を返す */
async function markPaid(db: Db, invoiceIds: string[]): Promise<number> {
  if (invoiceIds.length === 0) return 0;
  const { data } = await db.from("invoices").select("id, total_amount, status, payment_allocations ( allocated_amount )").in("id", invoiceIds);
  let n = 0;
  for (const inv of data ?? []) {
    if (inv.status === "paid" || inv.status === "void") continue;
    if (inv.total_amount > 0 && inv.total_amount - allocated(inv.payment_allocations as unknown as Allocation[]) < 1) {
      dbFail((await db.from("invoices").update({ status: "paid" }).eq("id", inv.id)).error);
      n++;
    }
  }
  return n;
}

/** 相手の名前の、明細での書かれ方を取引先に覚えさせる（次から自動で当たるように）。人が組んだときだけ呼ぶ */
export async function learnAlias(db: Db, partnerId: string | null, text: string): Promise<void> {
  const alias = text.replace(/^\s*(振込|フリコミ|ﾌﾘｺﾐ)\s*/, "").trim();
  if (!partnerId || alias.length < 2) return;
  const { data } = await db.from("business_partners").select("name, aliases").eq("id", partnerId).maybeSingle();
  const aliases = (data?.aliases as string[] | null) ?? [];
  if (!data || data.name === UNDECIDED_PARTNER_NAME || sameName(alias, [data.name, ...aliases])) return;
  await db.from("business_partners").update({ aliases: [...aliases, alias] }).eq("id", partnerId);
}

export type SettleOptions = {
  auto: boolean;
  userId: string;
  /** 1本にするとき、書類の仕訳のほうを残す */
  keepDoc?: boolean;
  /** 入金から引かれていた振込手数料。入金の額と合わせて、書類の残りを消す */
  fee?: number;
};

/** 1組を突き合わせる。残った（明細の側の）仕訳か入金の id を返す */
export async function settlePairRows(db: Db, clientId: string, money: MoneyRow, doc: DocRow, kind: PairKind, opts: SettleOptions): Promise<string> {
  if (money.locked || doc.locked) throw new Error("締めた会計年度の仕訳が入っているため、消し込めません");
  if (money.amount - doc.remaining >= 1) {
    throw new Error(`${money.direction === "in" ? "入金" : "支払い"}の額（${money.amount.toLocaleString()}円）が、書類の残り（${doc.remaining.toLocaleString()}円）より多いため消し込めません`);
  }
  if (kind === "same") {
    if (Math.abs(money.amount - doc.remaining) >= 1) throw new Error("金額が同じものだけ、1つの取引にまとめられます");
    return mergeSame(db, money, doc, opts.keepDoc ?? false, opts.auto);
  }
  if (!opts.auto) await learnAlias(db, doc.partnerId, money.text);
  const fee = opts.fee ?? 0;
  const amount = Math.round(money.amount) + fee;
  if (amount - doc.remaining >= 1) throw new Error("手数料を足すと、書類の残りより多くなるため消し込めません");
  // 税抜経理かは、請求書の仕訳が消費税を別の行に分けているかで決める
  const exclusive = doc.entry.journal_entry_lines.some((l) => l.accounts?.name === "仮受消費税");

  if (money.kind === "payment") {
    let undo: () => PromiseLike<unknown>;
    if (doc.invoiceId) {
      const { data: made, error } = await db.from("payment_allocations").insert({ payment_id: money.id, invoice_id: doc.invoiceId, allocated_amount: amount }).select("id").single();
      dbFail(error);
      undo = () => db.from("payment_allocations").delete().eq("id", (made as { id: string }).id);
      if (money.undecided && doc.partnerId) dbFail((await db.from("payments").update({ business_partner_id: doc.partnerId }).eq("id", money.id)).error);
    } else {
      const settlement = doc.entry.metadata?.settlement;
      await patchMetadata(db, doc.entry.id, {
        settlement: { ...settlement, payments: [...(settlement?.payments ?? []), { id: money.id, amount }], auto: opts.auto, at: new Date().toISOString() },
      });
      undo = () => patchMetadata(db, doc.entry.id, { settlement: settlement ?? null });
    }
    const post = await finalizePayments(db, clientId, opts.userId, [money.id], { nameHint: doc.names[0], matched: true, fee, exclusive });
    if (post.errors.length) {
      await undo();
      if (doc.invoiceId) await db.from("invoices").update({ status: (doc.invoiceStatus ?? "issued") as "issued" }).eq("id", doc.invoiceId).eq("status", "paid");
      throw new Error(post.errors.join("\n"));
    }
    return money.id;
  }

  const entry = money.entry as EntryRow;
  const subAccountId =
    doc.account.subAccountId ??
    (doc.partnerId && /^(売掛金|買掛金)$/.test(doc.account.accountName)
      ? await partnerSubAccountId(db, clientId, doc.account.accountId, { id: doc.partnerId, name: doc.names[0] })
      : null);
  const record: Settlement = {
    doc_entry_id: doc.id,
    amount,
    doc_name: doc.names[0] ?? doc.title,
    auto: opts.auto,
    ...(fee ? { fee } : {}),
    ...(doc.invoiceId ? { invoice_id: doc.invoiceId, invoice_status: doc.invoiceStatus ?? "issued" } : {}),
  };
  // 発行した請求書は、消し込んだ額を入金の表で数えているので、入金も作る
  if (doc.invoiceId && doc.direction === "in" && doc.partnerId) {
    const { data: payment, error } = await db
      .from("payments")
      .insert({ client_id: clientId, business_partner_id: doc.partnerId, amount: Math.round(money.amount), payment_date: money.date, payment_method: "bank_transfer", memo: money.text || null })
      .select("id")
      .single();
    dbFail(error);
    record.payment_id = (payment as { id: string }).id;
  }
  try {
    if (record.payment_id && doc.invoiceId) {
      dbFail((await db.from("payment_allocations").insert({ payment_id: record.payment_id, invoice_id: doc.invoiceId, allocated_amount: amount })).error);
    }
    await pointEntryAt(db, entry, { accountId: doc.account.accountId, subAccountId }, record);
    if (fee) {
      try {
        await addFee(db, clientId, entry.id, fee, exclusive);
      } catch (e) {
        await undoSettlement(db, entry.id);
        record.payment_id = undefined;
        throw e;
      }
    }
  } catch (e) {
    if (record.payment_id) await db.from("payments").delete().eq("id", record.payment_id);
    throw e;
  }
  if (record.payment_id && doc.invoiceId) await markPaid(db, [doc.invoiceId]);
  else if (doc.invoiceId && doc.remaining - amount < 1) dbFail((await db.from("invoices").update({ status: "paid" }).eq("id", doc.invoiceId)).error);
  return entry.id;
}

/** 突き合わせを取り消す: 明細の仕訳を直す前の行に戻し、作った入金・請求書の「入金済」も戻す */
export async function undoSettlement(db: Db, entryId: string, opts: { restoreLines?: boolean } = {}): Promise<void> {
  const { data } = await db.from("journal_entries").select(ENTRY_COLUMNS).eq("id", entryId).maybeSingle();
  const e = data as unknown as EntryRow | null;
  const s = e?.metadata?.settlement;
  if (!e || !s?.doc_entry_id) return;
  if (opts.restoreLines !== false) {
    if (e.metadata?.fee) await removeFee(db, e.id);
    // あとから人が仕訳を直していたら（直した行が無くなっていたら）、行には触らない
    if (s.line_id && s.before?.length && e.journal_entry_lines.some((l) => l.id === s.line_id)) await replaceLines(db, e.id, [s.line_id], s.before);
    const rest = { ...(e.metadata ?? {}) };
    delete rest.settlement;
    delete rest.fee;
    dbFail((await db.from("journal_entries").update({ metadata: rest as unknown as Json }).eq("id", e.id)).error);
  }
  if (s.payment_id) dbFail((await db.from("payments").delete().eq("id", s.payment_id)).error);
  if (s.invoice_id) {
    await db
      .from("invoices")
      .update({ status: (s.invoice_status ?? "issued") as "issued" })
      .eq("id", s.invoice_id)
      .eq("status", "paid");
  }
}

/**
 * 仕訳を消す前に呼ぶ。消す仕訳と突き合わせていた相手を、突き合わせる前に戻す。
 *   書類の仕訳を消す … 明細の仕訳を元の科目に戻す（戻さないと、未払金・売掛金だけが減って残高がおかしくなる）
 *   明細の仕訳を消す … 請求書を「入金済」から戻す
 */
export async function releaseSettlements(db: Db, entryIds: string[]): Promise<void> {
  const ids = new Set(entryIds);
  for (let i = 0; i < entryIds.length; i += 50) {
    const part = entryIds.slice(i, i + 50);
    const [asDoc, asMoney] = await Promise.all([
      db.from("journal_entries").select("id").in("metadata->settlement->>doc_entry_id", part),
      db.from("journal_entries").select("id").in("id", part).not("metadata->settlement->>doc_entry_id", "is", null),
    ]);
    dbFail(asDoc.error ?? asMoney.error);
    for (const r of asDoc.data ?? []) if (!ids.has(r.id as string)) await undoSettlement(db, r.id as string);
    for (const r of asMoney.data ?? []) await undoSettlement(db, r.id as string, { restoreLines: false });
  }
}

// ---------------------------------------------------------------------------
// 入金消込の画面で登録した入金の後処理
// ---------------------------------------------------------------------------

/** 入金方法 → 借方の勘定科目名。現金以外は預金口座で受け取る */
const DEBIT_ACCOUNT_BY_METHOD: Record<string, string> = { cash: "現金", bank_transfer: "普通預金", card: "普通預金", e_money: "普通預金" };

export type FinalizeResult = {
  journalsCreated: number;
  invoicesPaid: number;
  /** 相手が決まっていないため、まだ仕訳にしていない入金 */
  waiting: number;
  errors: string[];
};

/**
 * 入金を登録・消込したあとの処理: 請求書を「入金済」にし、「普通預金 ／ 売掛金」の仕訳を作る。
 *   - 同じ日・同じ額の入金の仕訳が通帳などからもう作られていれば、作らない（二重にしない）。
 *     その入金が請求書と組んであれば、通帳の仕訳の相手（売上高など）を売掛金に直す
 *   - 取引先が決まっていない入金は、請求書と組むか取引先を選ぶまで仕訳にしない
 * fee: 入金から引かれていた振込手数料（exclusive: 税抜経理か）。
 * matched: 請求書・証憑と組んだところか。nameHint: 取引先マスタに無い相手の名前（証憑の宛先）
 */
export async function finalizePayments(
  db: Db,
  clientId: string,
  userId: string,
  paymentIds: string[],
  opts: { nameHint?: string; matched?: boolean; fee?: number; exclusive?: boolean } = {}
): Promise<FinalizeResult> {
  const result: FinalizeResult = { journalsCreated: 0, invoicesPaid: 0, waiting: 0, errors: [] };
  if (paymentIds.length === 0) return result;

  type P = {
    id: string;
    payment_date: string;
    amount: number;
    payment_method: string | null;
    business_partner_id: string;
    business_partners: { name: string } | null;
    payment_allocations: { invoice_id: string; allocated_amount: number }[] | null;
  };
  const payments: P[] = [];
  for (let i = 0; i < paymentIds.length; i += 100) {
    const { data, error } = await db
      .from("payments")
      .select("id, payment_date, amount, payment_method, business_partner_id, business_partners:business_partner_id ( name ), payment_allocations ( invoice_id, allocated_amount )")
      .eq("client_id", clientId)
      .in("id", paymentIds.slice(i, i + 100));
    dbFail(error);
    payments.push(...((data ?? []) as unknown as P[]));
  }
  result.invoicesPaid = await markPaid(db, [...new Set(payments.flatMap((p) => (p.payment_allocations ?? []).map((a) => a.invoice_id)))]);

  const { data: accounts } = await db
    .from("accounts")
    .select("id, name, client_id")
    .or(`client_id.eq.${clientId},client_id.is.null`)
    .in("name", ["売掛金", ...new Set(Object.values(DEBIT_ACCOUNT_BY_METHOD))]);
  const accountId = (name: string) => {
    const hit = (accounts ?? []).filter((a) => a.name === name);
    return (hit.find((a) => a.client_id) ?? hit[0])?.id as string | undefined;
  };
  const receivableId = accountId("売掛金");
  if (!receivableId) {
    result.errors.push("勘定科目「売掛金」が見つからないため入金仕訳を作成できませんでした。");
    return result;
  }

  for (const p of payments) {
    const undecided = p.business_partners?.name === UNDECIDED_PARTNER_NAME;
    const matched = opts.matched || (p.payment_allocations ?? []).length > 0;
    const partnerName = undecided ? opts.nameHint : p.business_partners?.name;
    if (!partnerName) {
      result.waiting++;
      continue;
    }
    const debitName = DEBIT_ACCOUNT_BY_METHOD[p.payment_method ?? "bank_transfer"] ?? "普通預金";
    const debitId = accountId(debitName);
    if (!debitId) {
      result.errors.push(`勘定科目「${debitName}」が見つからないため入金仕訳を作成できませんでした。`);
      continue;
    }
    const subAccountId = undecided ? null : await partnerSubAccountId(db, clientId, receivableId, { id: p.business_partner_id, name: partnerName });

    // 同じ入金の仕訳がもうあるか。1本の仕訳は1つの入金だけに当てる（同じ日に同じ額の入金が2つあることがある）
    const { data: sameDayRaw } = await db.from("journal_entries").select(ENTRY_COLUMNS).eq("client_id", clientId).eq("entry_date", p.payment_date);
    const sameDay = (sameDayRaw ?? []) as unknown as EntryRow[];
    if (sameDay.some((e) => e.metadata?.settlement?.payment_id === p.id)) continue;
    const isDebit = (l: LineRow) => l.account_id === debitId || (debitName !== "現金" && /預金/.test(l.accounts?.name ?? ""));
    const booked =
      sameDay.find((e) => e.metadata?.payment_id === p.id) ??
      sameDay.find(
        (e) => !e.metadata?.payment_id && !e.metadata?.settlement && e.journal_entry_lines.some((l) => isDebit(l) && Math.abs((Number(l.debit_amount) || 0) - Number(p.amount)) < 1)
      );
    if (booked) {
      try {
        const side = isStatement(booked.source) ? moneySide(toLines(booked), booked.source) : null;
        if (matched && side && side.others.some((l) => l.accountName !== "売掛金")) {
          await pointEntryAt(db, booked, { accountId: receivableId, subAccountId }, { amount: Number(p.amount), doc_name: partnerName });
        }
        if (booked.metadata?.payment_id !== p.id) await patchMetadata(db, booked.id, { payment_id: p.id });
        if (opts.fee) await addFee(db, clientId, booked.id, opts.fee, opts.exclusive ?? false);
      } catch (e) {
        result.errors.push(e instanceof Error ? e.message : String(e));
      }
      continue;
    }

    const { data: entry, error } = await db
      .from("journal_entries")
      .insert({
        client_id: clientId,
        entry_date: p.payment_date,
        description: `入金消込: ${partnerName}`,
        status: "draft",
        source: "payment",
        metadata: { payment_id: p.id },
        created_by: userId,
      })
      .select("id")
      .single();
    if (error || !entry) {
      result.errors.push(`入金仕訳の作成エラー: ${error?.message ?? "不明なエラー"}`);
      continue;
    }
    const { error: lineError } = await db.from("journal_entry_lines").insert([
      { journal_entry_id: entry.id, account_id: debitId, debit_amount: p.amount, credit_amount: 0, sort_order: 0 },
      { journal_entry_id: entry.id, account_id: receivableId, sub_account_id: subAccountId, debit_amount: 0, credit_amount: p.amount, sort_order: 1 },
    ]);
    if (lineError) {
      await db.from("journal_entries").delete().eq("id", entry.id);
      result.errors.push(`入金仕訳明細の作成エラー: ${lineError.message}`);
      continue;
    }
    result.journalsCreated++;
    if (opts.fee) {
      try {
        await addFee(db, clientId, entry.id as string, opts.fee, opts.exclusive ?? false);
      } catch (e) {
        result.errors.push(e instanceof Error ? e.message : String(e));
      }
    }
  }
  return result;
}
