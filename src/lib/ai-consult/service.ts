/** AI経理相談のサーバー側の読み書き。権限は requireConsultUser で確かめてから使う */

import { createAdminSupabaseClient, createServerSupabaseClient } from "@/lib/supabase";
import { loadAiSharing } from "@/lib/ai-sharing";
import { smallAssetLimit } from "@/lib/asset-suggest";
import { getInvoiceTransitionRate } from "@/lib/constants";
import { INDUSTRY_PRESETS } from "@/lib/entertainment";
import { loadEntertainmentContext } from "@/lib/entertainment-db";
import { getFiscalPeriod, toJstDate } from "@/lib/fiscal";
import { getTrialBalance } from "@/actions/statements";
import { getMonthlyIncome } from "@/actions/monthly-income";
import { companyContext, taxFacts, type ConsultBooks } from "./prompt";
import { usagePercent } from "./pricing";
import type { EntryQuery } from "./engine";

export const consultConfigured = () => !!process.env.ANTHROPIC_API_KEY;

export type ConsultUsage = { percent: number; questions: number; inputTokens: number; outputTokens: number; overLimit: boolean };

/** この会社の顧問先の人（閲覧専用を除く）であることを確かめる。税理士側・管理者は使わない画面 */
export async function requireConsultUser(clientId: string): Promise<{ userId: string }> {
  const db = await createServerSupabaseClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) throw new Error("ログインし直してください");
  const { data } = await createAdminSupabaseClient({ actorId: user.id })
    .from("client_users")
    .select("role")
    .eq("client_id", clientId)
    .eq("user_id", user.id)
    .eq("is_active", true)
    .maybeSingle();
  if (!data) throw new Error("AI経理相談は、この会社の人だけが使えます");
  if (data.role === "viewer") throw new Error("閲覧専用のアカウントでは、AI経理相談を使えません");
  return { userId: user.id };
}

/** 確認を頼める税理士（事務所の管理者・スタッフ）がいれば、その事務所の名前 */
export async function advisorFirm(clientId: string): Promise<string | null> {
  const admin = createAdminSupabaseClient();
  const { data: client } = await admin.from("clients").select("firm_id").eq("id", clientId).maybeSingle();
  if (!client?.firm_id) return null;
  const [{ data: firm }, { count }] = await Promise.all([
    admin.from("firms").select("name").eq("id", client.firm_id).maybeSingle(),
    admin.from("firm_members").select("id", { count: "exact", head: true }).eq("firm_id", client.firm_id).eq("is_active", true).in("role", ["admin", "staff"]),
  ]);
  return count ? (firm?.name ?? "顧問の税理士事務所") : null;
}

export async function monthUsage(clientId: string): Promise<ConsultUsage> {
  const { data, error } = await createAdminSupabaseClient().rpc("ai_usage_month", { p_client: clientId });
  if (error) throw new Error(error.message);
  const r = data?.[0];
  if (!r) throw new Error("利用率を読めませんでした");
  const used = Number(r.used_usd);
  const limit = Number(r.limit_usd);
  return {
    percent: usagePercent(used, limit),
    questions: Number(r.questions),
    inputTokens: Number(r.input_tokens),
    outputTokens: Number(r.output_tokens),
    overLimit: used >= limit,
  };
}

/** 給与・役員報酬など、個人の額が分かる科目 */
const PERSONAL_ACCOUNT = /役員報酬|給料|給与|賞与|賃金|雑給|退職|専従者/;

/** AIに渡す会社の情報を集める。帳簿の数字は、利用者が見せると選んだときだけ */
export async function loadConsultContext(clientId: string, shareBooks: boolean, hasAdvisor: boolean) {
  const admin = createAdminSupabaseClient();
  const today = toJstDate(new Date().toISOString());
  const [{ data: client, error }, sharing, ent] = await Promise.all([
    admin.from("clients").select("entity_type, tax_method, consumption_tax_status, fiscal_year_start_month").eq("id", clientId).single(),
    loadAiSharing(admin, clientId),
    loadEntertainmentContext(admin, clientId, today),
  ]);
  if (error) throw new Error(error.message);

  let books: ConsultBooks | null = null;
  if (shareBooks) {
    const { data: fy } = await admin.from("fiscal_years").select("start_date, end_date").eq("client_id", clientId).lte("start_date", today).gte("end_date", today).maybeSingle();
    const [y, m] = today.split("-").map(Number);
    const p = getFiscalPeriod(client.fiscal_year_start_month, y, m);
    const period = { start: fy?.start_date ?? p.startDate, end: fy?.end_date ?? p.endDate };
    const [rows, income, review] = await Promise.all([
      getTrialBalance(clientId, period.start, period.end),
      getMonthlyIncome(clientId, 6),
      admin.from("journal_entries").select("id", { count: "exact", head: true }).eq("client_id", clientId).eq("needs_review", true).gte("entry_date", period.start).lte("entry_date", period.end),
    ]);
    books = {
      period,
      balances: rows
        .filter((r) => sharing.personal || !PERSONAL_ACCOUNT.test(r.name))
        .map((r) => ({ name: r.name, category: r.category, amount: r.category === "asset" || r.category === "expense" ? r.currentBalance : -r.currentBalance })),
      months: income.months.filter((x) => x.entries > 0).map((x) => ({ month: x.month, income: x.income, expense: x.expense })),
      reviewCount: review.count ?? 0,
    };
  }

  const taxStatus = client.consumption_tax_status === "exempt" ? "免税事業者" : client.tax_method === "simplified" ? "課税事業者（簡易課税）" : "課税事業者（本則課税）";
  const context = [
    taxFacts(today, { invoiceRate: getInvoiceTransitionRate(new Date(today)), smallAsset: smallAssetLimit(today), entertainment: ent.prompt }),
    companyContext(
      { entityType: client.entity_type ?? null, industry: sharing.company && ent.industry !== "general" ? INDUSTRY_PRESETS[ent.industry].label : null, taxStatus, hasAdvisor },
      books
    ),
  ].join("\n\n");
  // 摘要には取引先や人の名前が入るので、会社情報・個人情報のどちらかを渡さない設定なら、仕訳は探させない
  return { context, canSearch: shareBooks && sharing.company && sharing.personal };
}

/** 仕訳を探して、AIに渡す文にする。返事を流している途中で呼ぶので、ログインの情報は使わない（会社はここで必ず絞る） */
export async function searchEntries(clientId: string, userId: string, q: EntryQuery): Promise<string> {
  const admin = createAdminSupabaseClient({ actorId: userId });
  type Row = { entry_date: string; description: string | null; needs_review: boolean; journal_entry_lines: { debit_amount: number; credit_amount: number; accounts: { name: string } | null }[] };
  let ids: string[] | null = null;
  if (q.account) {
    const { data } = await admin.from("accounts").select("id").or(`client_id.eq.${clientId},client_id.is.null`).ilike("name", `%${q.account.replace(/[%_\\]/g, "")}%`);
    ids = (data ?? []).map((a) => a.id);
    if (!ids.length) return `「${q.account}」という科目はありません。`;
  }
  let query = admin
    .from("journal_entries")
    .select(`entry_date, description, needs_review, journal_entry_lines${ids ? "!inner" : ""} ( debit_amount, credit_amount, accounts:account_id ( name ) )`)
    .eq("client_id", clientId)
    .order("entry_date", { ascending: false })
    .limit(30);
  if (ids) query = query.in("journal_entry_lines.account_id", ids);
  if (q.keyword) query = query.ilike("description", `%${q.keyword.replace(/[%_\\]/g, "")}%`);
  if (q.from) query = query.gte("entry_date", q.from);
  if (q.to) query = query.lte("entry_date", q.to);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as unknown as Row[];
  if (!rows.length) return "当てはまる仕訳はありません。";
  const amount = (n: number) => Number(n).toLocaleString("ja-JP");
  const lines = rows.map((r) => {
    const parts = r.journal_entry_lines.map((l) => `${l.accounts?.name ?? "科目なし"} ${Number(l.debit_amount) ? `借方${amount(l.debit_amount)}` : `貸方${amount(l.credit_amount)}`}`);
    return `${r.entry_date} ${(r.description ?? "").slice(0, 60)}｜${parts.join("、")}${r.needs_review ? "（確かめ待ち）" : ""}`;
  });
  return `${lines.join("\n")}${rows.length === 30 ? "\n（新しい30件だけ。合計を出すときは、残高の数字を使うこと）" : ""}`;
}
