"use server";

import { createAdminSupabaseClient, createServerSupabaseClient } from "@/lib/supabase";
import { assertClientWriter } from "@/lib/authz";
import type { Database } from "@/types/database";
import { UNDECIDED_PARTNER_NAME } from "@/lib/deposit-partner";
import { autoSettle } from "@/lib/settlement-store";
import { finalizePayments, learnAlias } from "@/lib/settlement-write";
import { toResult, type ActionResult } from "@/lib/action-result";

type PaymentRow = Database["public"]["Tables"]["payments"]["Row"];
type PaymentInsert = Database["public"]["Tables"]["payments"]["Insert"];
type PaymentUpdate = Database["public"]["Tables"]["payments"]["Update"];

export async function getPayment(id: string) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("payments")
    .select(`
      *,
      business_partners:business_partner_id ( * ),
      payment_allocations (
        *,
        invoices:invoice_id ( * )
      )
    `)
    .eq("id", id)
    .single();

  if (error) throw new Error(error.message);
  return data;
}

export async function createPayment(input: PaymentInsert): Promise<ActionResult<{ matched: boolean }>> {
  return toResult(async () => {
    const userId = await assertClientWriter(input.client_id);
    const admin = createAdminSupabaseClient();
    const { data, error } = await admin.from("payments").insert(input).select("id").single();
    if (error) throw new Error(error.message);
    const settled = await autoSettle(admin, input.client_id, [data.id], userId);
    return { matched: settled.length > 0 };
  });
}

export async function updatePayment(id: string, input: PaymentUpdate) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("payments")
    .update(input)
    .eq("id", id)
    .select()
    .single();

  if (error) throw new Error(error.message);
  return data as PaymentRow;
}

export async function deletePayment(id: string) {
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.from("payments").delete().eq("id", id);

  if (error) throw new Error(error.message);
}

// ── 入金の一括登録＋自動消込（CSV・Excel・PDF の取込） ──────────────────

export type DepositInput = {
  payment_date: string;
  amount: number;
  /** 空なら「取引先未定」で登録する（あとから請求書と組むか、取引先を選ぶ） */
  business_partner_id: string | null;
  memo?: string | null;
};

export type DepositResult = {
  /** 入金登録した件数 */
  created: number;
  /** 請求書などと自動で消し込んだ件数 */
  matched: number;
  /** 取引先が決まっていないため、まだ仕訳にしていない件数 */
  waiting: number;
  /** 前に取り込んだ入金と同じだったので、登録しなかった件数 */
  skipped: number;
  errors: string[];
};

/** 会社ごとに1つの、取引先未定の入金に付けておく仮の取引先 */
async function undecidedPartnerId(admin: ReturnType<typeof createAdminSupabaseClient>, clientId: string): Promise<string> {
  const { data } = await admin.from("business_partners").select("id").eq("client_id", clientId).eq("name", UNDECIDED_PARTNER_NAME).limit(1);
  if (data?.length) return data[0].id as string;
  const { data: made, error } = await admin
    .from("business_partners")
    .insert({ client_id: clientId, name: UNDECIDED_PARTNER_NAME, type: "customer" })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  return made.id as string;
}

/**
 * 解析済みの入金の行を登録し、先に入っている請求書（証憑として入れた請求書も含む）と突き合わせる。
 * 相手が見つからないものは「未消込」で残り、あとから請求書を入れたときに自動で消し込む。
 * 同じファイルをもう一度取り込んでも二重にならないよう、日付・金額・振込人が同じ入金は数を合わせて飛ばす。
 */
export async function reconcileDeposits(clientId: string, deposits: DepositInput[], opts: { bankAccount?: string | null } = {}): Promise<ActionResult<DepositResult>> {
  return toResult(async () => {
    const userId = await assertClientWriter(clientId);
    const admin = createAdminSupabaseClient();
    const result: DepositResult = { created: 0, matched: 0, waiting: 0, skipped: 0, errors: [] };

    const valid = deposits.filter((d) => {
      if (!Number.isFinite(d.amount) || d.amount <= 0) result.errors.push(`金額が正しくありません: ${d.memo ?? ""} ${d.amount}`);
      else if (!/^\d{4}-\d{2}-\d{2}$/.test(d.payment_date)) result.errors.push(`日付が正しくありません: ${d.memo ?? ""} ${d.payment_date || "（空）"}`);
      else return true;
      return false;
    });
    if (valid.length === 0) return result;

    // その会社の取引先だけを受け付ける
    const { data: partners } = await admin.from("business_partners").select("id").eq("client_id", clientId);
    const own = new Set((partners ?? []).map((p) => p.id as string));

    const keyOf = (date: string, amount: number, memo: string | null | undefined) => `${date}|${Math.round(amount)}|${(memo ?? "").trim()}`;
    const { data: before } = await admin
      .from("payments")
      .select("payment_date, amount, memo")
      .eq("client_id", clientId)
      .in("payment_date", [...new Set(valid.map((d) => d.payment_date))]);
    const left = new Map<string, number>();
    for (const p of before ?? []) {
      const k = keyOf(p.payment_date, Number(p.amount), p.memo);
      left.set(k, (left.get(k) ?? 0) + 1);
    }
    const fresh = valid.filter((d) => {
      const k = keyOf(d.payment_date, d.amount, d.memo);
      const n = left.get(k) ?? 0;
      if (n === 0) return true;
      left.set(k, n - 1);
      result.skipped++;
      return false;
    });
    if (fresh.length === 0) return result;

    const undecided = fresh.some((d) => !d.business_partner_id || !own.has(d.business_partner_id)) ? await undecidedPartnerId(admin, clientId) : "";
    const { data: rows, error } = await admin
      .from("payments")
      .insert(
        fresh.map((d) => ({
          client_id: clientId,
          business_partner_id: d.business_partner_id && own.has(d.business_partner_id) ? d.business_partner_id : undecided,
          amount: Math.round(d.amount),
          payment_date: d.payment_date,
          payment_method: "bank_transfer",
          bank_account: opts.bankAccount ?? null,
          memo: d.memo ?? null,
        }))
      )
      .select("id");
    if (error) throw new Error(error.message);
    const ids = (rows ?? []).map((r) => r.id as string);
    result.created = ids.length;

    const settled = new Set((await autoSettle(admin, clientId, ids, userId)).map((s) => s.moneyId));
    result.matched = settled.size;
    const post = await finalizePayments(admin, clientId, userId, ids.filter((id) => !settled.has(id)));
    result.waiting = post.waiting;
    result.errors.push(...post.errors);
    return result;
  });
}

/** 取引先未定の入金に、取引先を決める。決まれば仕訳を作り、請求書があれば消し込む */
export async function setPaymentPartner(clientId: string, paymentId: string, partnerId: string): Promise<ActionResult<{ matched: boolean }>> {
  return toResult(async () => {
    const userId = await assertClientWriter(clientId);
    const admin = createAdminSupabaseClient();
    const { data: partner } = await admin.from("business_partners").select("id, name, aliases").eq("client_id", clientId).eq("id", partnerId).maybeSingle();
    if (!partner) throw new Error("取引先が見つかりません");
    const { data: payment, error } = await admin.from("payments").update({ business_partner_id: partnerId }).eq("id", paymentId).eq("client_id", clientId).select("id, memo").maybeSingle();
    if (error) throw new Error(error.message);
    if (!payment) throw new Error("入金が見つかりません");
    // 同じ振込人が次に来たとき、自動で当たるように覚える
    await learnAlias(admin, partnerId, payment.memo ?? "");
    const settled = await autoSettle(admin, clientId, [paymentId], userId);
    if (settled.length === 0) {
      const post = await finalizePayments(admin, clientId, userId, [paymentId]);
      if (post.errors.length) throw new Error(post.errors.join("\n"));
    }
    return { matched: settled.length > 0 };
  });
}
