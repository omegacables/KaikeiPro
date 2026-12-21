"use server";

import { createServerSupabaseClient, createAdminSupabaseClient } from "@/lib/supabase";
import { assertClientAccess, assertClientWriter, resolveClientIdForRecord } from "@/lib/authz";
import type { Database } from "@/types/database";
import { assignPartnerSubAccounts } from "@/lib/partner-sub-accounts";
import { splitInvoiceByRate } from "@/lib/tax-book";
import { autoSettle } from "@/lib/settlement-store";
import { releaseSettlements } from "@/lib/settlement-write";

type InvoiceRow = Database["public"]["Tables"]["invoices"]["Row"];
type InvoiceInsert = Database["public"]["Tables"]["invoices"]["Insert"];
type InvoiceUpdate = Database["public"]["Tables"]["invoices"]["Update"];
type InvoiceItemInsert = Database["public"]["Tables"]["invoice_items"]["Insert"];

export async function getInvoices(clientId: string) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("invoices")
    .select(`
      *,
      business_partners:business_partner_id ( id, name, type )
    `)
    .eq("client_id", clientId)
    .order("issued_date", { ascending: false });

  if (error) throw new Error(error.message);
  return data;
}

export async function getInvoice(id: string) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("invoices")
    .select(`
      *,
      business_partners:business_partner_id ( * ),
      invoice_items ( * )
    `)
    .eq("id", id)
    .single();

  if (error) throw new Error(error.message);
  return data;
}

// ---------------------------------------------------------------------------
// インボイス対応 請求書の印刷用データ
// ---------------------------------------------------------------------------

export interface InvoicePrintItem {
  item_name: string;
  quantity: number;
  unit_price: number;
  tax_rate: number;
  amount: number; // 税抜金額（数量×単価）
  transaction_date: string | null; // 取引年月日
}

export interface InvoiceTaxBreakdownRow {
  rate: number; // 税率（%）
  base: number; // 税率ごとの対価合計（税抜）
  tax: number; // 税率ごとの消費税額
}

export interface InvoicePrintData {
  invoiceNumber: string;
  issuedDate: string;
  dueDate: string | null;
  direction: "sales" | "purchase";
  subtotal: number;
  taxAmount: number;
  totalAmount: number;
  issuer: {
    name: string;
    postalCode: string | null;
    address: string | null;
    telephone: string | null;
    registrationNumber: string | null;
  };
  partner: {
    name: string;
    postalCode: string | null;
    address: string | null;
  };
  items: InvoicePrintItem[];
  taxBreakdown: InvoiceTaxBreakdownRow[];
}

export async function getInvoicePrintData(
  invoiceId: string
): Promise<InvoicePrintData> {
  const supabase = await createServerSupabaseClient();
  const { data: inv, error } = await supabase
    .from("invoices")
    .select(
      `*, business_partners:business_partner_id ( * ), invoice_items ( * )`
    )
    .eq("id", invoiceId)
    .single();
  if (error) throw new Error(error.message);

  type Row = Record<string, unknown>;
  const row = inv as Row;
  const clientId = row.client_id as string;

  // 発行者（顧問先）情報
  const { data: client } = await supabase
    .from("clients")
    .select("name, postal_code, address, telephone, invoice_registration_number")
    .eq("id", clientId)
    .single();
  const c = (client as Row | null) ?? {};

  const partner = (row.business_partners as Row | null) ?? {};

  const rawItems = ((row.invoice_items as Row[]) ?? []).slice().sort(
    (a, b) => ((a.sort_order as number) ?? 0) - ((b.sort_order as number) ?? 0)
  );
  const items: InvoicePrintItem[] = rawItems.map((it) => ({
    item_name: (it.item_name as string) ?? "",
    quantity: (it.quantity as number) ?? 0,
    unit_price: (it.unit_price as number) ?? 0,
    tax_rate: (it.tax_rate as number) ?? 0,
    amount: ((it.quantity as number) ?? 0) * ((it.unit_price as number) ?? 0),
    transaction_date: (it.transaction_date as string) ?? null,
  }));

  // 税率ごとに区分（適格請求書の記載要件）
  const byRate = new Map<number, { base: number; tax: number }>();
  for (const it of rawItems) {
    const rate = (it.tax_rate as number) ?? 0;
    const base = ((it.quantity as number) ?? 0) * ((it.unit_price as number) ?? 0);
    const tax = (it.tax_amount as number) ?? Math.floor((base * rate) / 100);
    const cur = byRate.get(rate) ?? { base: 0, tax: 0 };
    cur.base += base;
    cur.tax += tax;
    byRate.set(rate, cur);
  }
  const taxBreakdown: InvoiceTaxBreakdownRow[] = Array.from(byRate.entries())
    .map(([rate, v]) => ({ rate, base: v.base, tax: v.tax }))
    .sort((a, b) => b.rate - a.rate);

  return {
    invoiceNumber: (row.invoice_number as string) ?? "",
    issuedDate: (row.issued_date as string) ?? "",
    dueDate: (row.due_date as string) ?? null,
    direction: ((row.direction as "sales" | "purchase") ?? "sales"),
    subtotal: (row.subtotal as number) ?? 0,
    taxAmount: (row.tax_amount as number) ?? 0,
    totalAmount: (row.total_amount as number) ?? 0,
    issuer: {
      name: (c.name as string) ?? "",
      postalCode: (c.postal_code as string) ?? null,
      address: (c.address as string) ?? null,
      telephone: (c.telephone as string) ?? null,
      registrationNumber: (c.invoice_registration_number as string) ?? null,
    },
    partner: {
      name: (partner.name as string) ?? "",
      postalCode: (partner.postal_code as string) ?? null,
      address: (partner.address as string) ?? null,
    },
    items,
    taxBreakdown,
  };
}

export async function createInvoice(
  invoice: InvoiceInsert,
  items: Omit<InvoiceItemInsert, "invoice_id">[]
) {
  const supabase = await createServerSupabaseClient();

  const { data: inv, error: invError } = await supabase
    .from("invoices")
    .insert(invoice)
    .select()
    .single();

  if (invError) throw new Error(invError.message);

  if (items.length > 0) {
    const { error: itemsError } = await supabase
      .from("invoice_items")
      .insert(
        items.map((item, i) => ({
          ...item,
          invoice_id: inv.id,
          sort_order: i,
        }))
      );

    if (itemsError) throw new Error(itemsError.message);
  }

  return inv as InvoiceRow;
}

export async function updateInvoice(id: string, input: InvoiceUpdate) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("invoices")
    .update(input)
    .eq("id", id)
    .select()
    .single();

  if (error) throw new Error(error.message);
  return data as InvoiceRow;
}

export async function deleteInvoice(id: string) {
  // サービスロールで仕訳を連動削除するため、先に所有権を確認する
  const clientId = await resolveClientIdForRecord("invoices", id);
  const supabase = await createServerSupabaseClient();
  // 紐づく計上仕訳IDを取得（削除すると全帳簿からも消える）
  const { data: inv } = await supabase
    .from("invoices")
    .select("journal_entry_id")
    .eq("id", id)
    .maybeSingle();
  const jeId = (inv as { journal_entry_id?: string | null } | null)?.journal_entry_id ?? null;
  // 通帳の入金・支払いと突き合わせてあれば、先に元に戻す（消し込んだままだと請求書を消せない）
  if (jeId) {
    // 閲覧専用の人の操作で、突き合わせだけが戻ってしまわないように
    await assertClientWriter(clientId);
    await releaseSettlements(createAdminSupabaseClient(), [jeId]);
  }

  // 請求書を削除（invoice_items はカスケード）
  const { data: deleted, error } = await supabase
    .from("invoices")
    .delete()
    .eq("id", id)
    .select("id");
  if (error) throw new Error(error.message);

  // 請求書本体が実際に削除できた場合のみ、紐づく仕訳も連動削除
  if (jeId && (deleted?.length ?? 0) > 0) {
    const admin = createAdminSupabaseClient();
    await admin.from("journal_entry_lines").delete().eq("journal_entry_id", jeId);
    await admin.from("journal_entries").delete().eq("id", jeId);
  }
}

export async function deleteAllInvoices(
  clientId: string,
  direction?: "sales" | "purchase"
) {
  // サービスロールで仕訳を連動削除するため、先にクライアントへのアクセス権を確認する
  await assertClientAccess(clientId);
  const supabase = await createServerSupabaseClient();
  // 紐づく計上仕訳IDを収集（direction 指定時はその区分のみ）
  let collectQuery = supabase
    .from("invoices")
    .select("journal_entry_id")
    .eq("client_id", clientId);
  if (direction) collectQuery = collectQuery.eq("direction", direction);
  const { data: invs } = await collectQuery;
  const jeIds = (invs ?? [])
    .map((i) => i.journal_entry_id)
    .filter((x): x is string => !!x);
  if (jeIds.length > 0) {
    await assertClientWriter(clientId);
    await releaseSettlements(createAdminSupabaseClient(), jeIds);
  }

  let deleteQuery = supabase
    .from("invoices")
    .delete()
    .eq("client_id", clientId);
  if (direction) deleteQuery = deleteQuery.eq("direction", direction);
  const { error } = await deleteQuery;
  if (error) throw new Error(error.message);

  // 紐づく仕訳も連動削除
  if (jeIds.length > 0) {
    const admin = createAdminSupabaseClient();
    await admin.from("journal_entry_lines").delete().in("journal_entry_id", jeIds);
    await admin.from("journal_entries").delete().in("id", jeIds);
  }
}

// ── 請求書発行 + 自動仕訳 ────────────────────────────────────────────────────

export async function issueInvoiceWithJournal(
  invoiceId: string,
  /** settle: false なら、計上だけして自動の突き合わせはしない（入金消込の画面で、組む相手を人が選んだとき） */
  opts: { settle?: boolean } = {}
): Promise<void> {
  const supabase = await createServerSupabaseClient();

  const { data: invoice, error: invError } = await supabase
    .from("invoices")
    .select("*, business_partners:business_partner_id(id, name), invoice_items(*)")
    .eq("id", invoiceId)
    .single();
  if (invError || !invoice) throw new Error("請求書が見つかりません");
  if (invoice.journal_entry_id) throw new Error("この請求書はもう計上してあります");
  if (invoice.status === "paid" || invoice.status === "void") throw new Error("入金済・無効の請求書は計上できません");

  const isPurchase = (invoice as { direction?: string }).direction === "purchase";

  // 売上(発行): 売掛金/売上高/仮受消費税、 仕入(受領): 買掛金/仕入高/仮払消費税
  const wantNames = isPurchase
    ? ["買掛金", "仕入高", "仮払消費税"]
    : ["売掛金", "売上高", "仮受消費税"];
  const { data: accounts } = await supabase
    .from("accounts")
    .select("id, name")
    .or(`client_id.eq.${invoice.client_id},is_default.eq.true`)
    .in("name", wantNames)
    .eq("is_active", true);

  const acctMap = new Map((accounts ?? []).map((a) => [a.name, a.id]));
  // 相手勘定（売掛金 or 買掛金）と損益勘定（売上高 or 仕入高）
  const partyId = acctMap.get(isPurchase ? "買掛金" : "売掛金");
  const plId = acctMap.get(isPurchase ? "仕入高" : "売上高");
  if (!partyId || !plId) {
    throw new Error(
      isPurchase
        ? "買掛金または仕入高の勘定科目が見つかりません。勘定科目を設定してください"
        : "売掛金または売上高の勘定科目が見つかりません。勘定科目を設定してください"
    );
  }

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error("認証エラー");

  const partnerName = (invoice.business_partners as unknown as { name: string } | null)?.name ?? "";
  const subtotal = invoice.subtotal;
  const taxAmount = invoice.tax_amount;
  const totalAmount = invoice.total_amount;

  const { data: journalEntry, error: jeError } = await supabase
    .from("journal_entries")
    .insert({
      client_id: invoice.client_id,
      entry_date: invoice.issued_date,
      description: `${isPurchase ? "仕入計上" : "売上計上"}: ${partnerName} ${invoice.invoice_number}`,
      status: "confirmed" as const,
      source: "manual" as const,
      // 仕訳帳で「請求書」から作ったと分かるように（src/lib/journal-source.ts）
      metadata: { origin: "invoice" },
      created_by: user.id,
    })
    .select()
    .single();
  if (jeError) throw new Error(`仕訳作成エラー: ${jeError.message}`);

  type LineInsert = {
    journal_entry_id: string;
    account_id: string;
    debit_amount: number;
    credit_amount: number;
    sort_order: number;
    tax_category?: string | null;
    tax_rate?: number | null;
  };

  // 売上高（仕入高）は明細の税率ごとに行を分け、税区分を付ける（消費税の集計に入れるため）。
  // 仮受消費税（仮払消費税）の科目があれば税抜経理、無ければ消費税を含めた税込経理で立てる
  const taxId = acctMap.get(isPurchase ? "仮払消費税" : "仮受消費税");
  const items = ((invoice as unknown as { invoice_items?: { tax_rate: number | null; subtotal: number; tax_amount: number | null }[] }).invoice_items ?? []).map(
    (it) => ({ taxRate: it.tax_rate, subtotal: it.subtotal, taxAmount: it.tax_amount })
  );
  const portions = splitInvoiceByRate(items, subtotal, taxAmount);
  const codeOf = (rate: 0.1 | 0.08 | null) =>
    rate === 0.1 ? (isPurchase ? "purchase_10" : "sales_10") : rate === 0.08 ? (isPurchase ? "purchase_08_reduced" : "sales_08_reduced") : null;

  const plLines: LineInsert[] = portions.map((p, i) => {
    const amount = taxId ? p.net : p.net + p.tax;
    return {
      journal_entry_id: journalEntry.id,
      account_id: plId,
      debit_amount: isPurchase ? amount : 0,
      credit_amount: isPurchase ? 0 : amount,
      sort_order: 1 + i,
      tax_category: codeOf(p.rate),
      tax_rate: p.rate,
    };
  });
  const partyLine: LineInsert = {
    journal_entry_id: journalEntry.id,
    account_id: partyId,
    debit_amount: isPurchase ? 0 : totalAmount,
    credit_amount: isPurchase ? totalAmount : 0,
    sort_order: 0,
  };
  const lines: LineInsert[] = [partyLine, ...plLines];
  if (taxId && taxAmount > 0) {
    lines.push({
      journal_entry_id: journalEntry.id,
      account_id: taxId,
      debit_amount: isPurchase ? taxAmount : 0,
      credit_amount: isPurchase ? 0 : taxAmount,
      sort_order: 1 + plLines.length,
    });
  }

  const { error: linesError } = await supabase.from("journal_entry_lines").insert(lines);
  if (linesError) {
    await supabase.from("journal_entries").delete().eq("id", journalEntry.id);
    throw new Error(`仕訳明細作成エラー: ${linesError.message}`);
  }

  const { error: updateError } = await supabase
    .from("invoices")
    .update({ status: invoice.status === "draft" ? ("issued" as const) : invoice.status, journal_entry_id: journalEntry.id })
    .eq("id", invoiceId);
  if (updateError) throw new Error(`請求書更新エラー: ${updateError.message}`);

  // 売掛金（買掛金）の行に取引先の補助科目を付ける。失敗しても発行は済んでいる
  try {
    await assignPartnerSubAccounts(supabase, invoice.client_id, { entryIds: [journalEntry.id] });
  } catch {
    // 後から元帳の「修正する」でも付けられる
  }

  // 先に入っている入金・支払い（通帳や入金消込の画面から入れたもの）と突き合わせる
  if (opts.settle !== false) await autoSettle(createAdminSupabaseClient(), invoice.client_id, [journalEntry.id], user.id);
}

// ── 得意先別売掛残高 ──────────────────────────────────────────────────────────

export interface PartnerReceivable {
  partnerId: string;
  partnerName: string;
  totalAmount: number;
  allocated: number;
  remaining: number;
  overdueAmount: number;
  maxDaysOverdue: number;
}

export async function getReceivablesByPartner(clientId: string): Promise<PartnerReceivable[]> {
  const supabase = await createServerSupabaseClient();
  const today = new Date().toISOString().split("T")[0];

  const { data, error } = await supabase
    .from("invoices")
    .select(`
      id, total_amount, due_date, business_partner_id,
      business_partners:business_partner_id ( id, name ),
      payment_allocations ( allocated_amount )
    `)
    .eq("client_id", clientId)
    .eq("direction", "sales")
    .not("status", "in", '("paid","void")');

  if (error) throw new Error(error.message);

  const partnerMap = new Map<string, PartnerReceivable>();

  for (const inv of data ?? []) {
    const pid = inv.business_partner_id;
    const pname = (inv.business_partners as unknown as { name: string } | null)?.name ?? pid;
    const allocs = (inv.payment_allocations as unknown as { allocated_amount: number }[]) ?? [];
    const allocated = allocs.reduce((s, a) => s + (a.allocated_amount ?? 0), 0);
    const remaining = inv.total_amount - allocated;
    if (remaining <= 0) continue;

    let daysOverdue = 0;
    let isOverdue = false;
    if (inv.due_date && inv.due_date < today) {
      daysOverdue = Math.floor((new Date(today).getTime() - new Date(inv.due_date).getTime()) / 86400000);
      isOverdue = true;
    }

    const existing = partnerMap.get(pid);
    if (existing) {
      existing.totalAmount += inv.total_amount;
      existing.allocated += allocated;
      existing.remaining += remaining;
      if (isOverdue) {
        existing.overdueAmount += remaining;
        existing.maxDaysOverdue = Math.max(existing.maxDaysOverdue, daysOverdue);
      }
    } else {
      partnerMap.set(pid, {
        partnerId: pid,
        partnerName: pname,
        totalAmount: inv.total_amount,
        allocated,
        remaining,
        overdueAmount: isOverdue ? remaining : 0,
        maxDaysOverdue: isOverdue ? daysOverdue : 0,
      });
    }
  }

  return [...partnerMap.values()].sort((a, b) => b.remaining - a.remaining);
}

// ── エージングレポート ────────────────────────────────────────────────────────

export interface AgingBuckets {
  current: number;
  d0_30: number;
  d31_60: number;
  d61_90: number;
  over90: number;
}

export interface AgingReportRow {
  partnerId: string;
  partnerName: string;
  buckets: AgingBuckets;
  total: number;
}

export async function getAgingReport(clientId: string): Promise<AgingReportRow[]> {
  const supabase = await createServerSupabaseClient();
  const today = new Date().toISOString().split("T")[0];

  const { data, error } = await supabase
    .from("invoices")
    .select(`
      id, total_amount, due_date, business_partner_id,
      business_partners:business_partner_id ( id, name ),
      payment_allocations ( allocated_amount )
    `)
    .eq("client_id", clientId)
    .eq("direction", "sales")
    .not("status", "in", '("paid","void")');

  if (error) throw new Error(error.message);

  const partnerMap = new Map<string, AgingReportRow>();

  for (const inv of data ?? []) {
    const pid = inv.business_partner_id;
    const pname = (inv.business_partners as unknown as { name: string } | null)?.name ?? pid;
    const allocs = (inv.payment_allocations as unknown as { allocated_amount: number }[]) ?? [];
    const allocated = allocs.reduce((s, a) => s + (a.allocated_amount ?? 0), 0);
    const remaining = inv.total_amount - allocated;
    if (remaining <= 0) continue;

    let bucket: keyof AgingBuckets = "current";
    if (inv.due_date && inv.due_date < today) {
      const days = Math.floor((new Date(today).getTime() - new Date(inv.due_date).getTime()) / 86400000);
      if (days <= 30) bucket = "d0_30";
      else if (days <= 60) bucket = "d31_60";
      else if (days <= 90) bucket = "d61_90";
      else bucket = "over90";
    }

    const existing = partnerMap.get(pid);
    if (existing) {
      existing.buckets[bucket] += remaining;
      existing.total += remaining;
    } else {
      const buckets: AgingBuckets = { current: 0, d0_30: 0, d31_60: 0, d61_90: 0, over90: 0 };
      buckets[bucket] = remaining;
      partnerMap.set(pid, { partnerId: pid, partnerName: pname, buckets, total: remaining });
    }
  }

  return [...partnerMap.values()].sort((a, b) => b.total - a.total);
}

// ── ダッシュボード用: 顧問先別 請求書状況（未入金・期限超過） ──────────────────

export interface InvoiceStatusSummary {
  client_id: string;
  client_name: string;
  unpaidCount: number; // 未入金（消込残あり）の請求書件数
  unpaidAmount: number; // 未入金の残額合計
  overdueCount: number; // うち支払期限超過の件数
  overdueAmount: number; // うち期限超過の残額合計
  maxDaysOverdue: number; // 最大延滞日数
}

// 請求書のうち未消込（消込残＞0）を未払/未入金とし、due_date 超過分を期限超過として集計。
// direction="sales"→売掛（未入金）、direction="purchase"→買掛（未払）。
async function aggregateInvoiceStatus(
  direction: "sales" | "purchase"
): Promise<InvoiceStatusSummary[]> {
  const supabase = await createServerSupabaseClient();
  const today = new Date().toISOString().split("T")[0];

  const { data: clients, error } = await supabase
    .from("clients")
    .select("id, name")
    .eq("is_active", true)
    .order("name");
  if (error) throw new Error(error.message);
  if (!clients) return [];

  const results = await Promise.all(
    clients.map(async (c) => {
      const { data: invoices } = await supabase
        .from("invoices")
        .select(`id, total_amount, due_date, payment_allocations ( allocated_amount )`)
        .eq("client_id", c.id)
        .eq("direction", direction)
        .not("status", "in", '("paid","void")');

      let unpaidCount = 0;
      let unpaidAmount = 0;
      let overdueCount = 0;
      let overdueAmount = 0;
      let maxDaysOverdue = 0;

      for (const inv of invoices ?? []) {
        const allocs =
          (inv.payment_allocations as unknown as { allocated_amount: number }[]) ?? [];
        const allocated = allocs.reduce((s, a) => s + (a.allocated_amount ?? 0), 0);
        const remaining = inv.total_amount - allocated;
        if (remaining <= 0) continue;

        unpaidCount++;
        unpaidAmount += remaining;

        if (inv.due_date && inv.due_date < today) {
          overdueCount++;
          overdueAmount += remaining;
          const days = Math.floor(
            (new Date(today).getTime() - new Date(inv.due_date).getTime()) / 86400000
          );
          maxDaysOverdue = Math.max(maxDaysOverdue, days);
        }
      }

      return {
        client_id: c.id,
        client_name: c.name,
        unpaidCount,
        unpaidAmount,
        overdueCount,
        overdueAmount,
        maxDaysOverdue,
      };
    })
  );

  // 未消込がある顧問先のみ、期限超過額→残額の降順で返す
  return results
    .filter((r) => r.unpaidCount > 0)
    .sort(
      (a, b) =>
        b.overdueAmount - a.overdueAmount ||
        b.unpaidAmount - a.unpaidAmount
    );
}

// 売上請求書の未入金（売掛）状況。
export async function getInvoiceStatusByClient(): Promise<InvoiceStatusSummary[]> {
  return aggregateInvoiceStatus("sales");
}

// 仕入請求書の未払（買掛）状況。
export async function getPayableStatusByClient(): Promise<InvoiceStatusSummary[]> {
  return aggregateInvoiceStatus("purchase");
}
