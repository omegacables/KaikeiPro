"use server";

/** AI経理相談の画面（顧問先）・税理士の確認の画面・社長の利用状況の画面の読み書き。質問そのものは /api/clients/[id]/consult */

import { createAdminSupabaseClient, createServerSupabaseClient } from "@/lib/supabase";
import { assertSuperAdmin } from "@/lib/authz";
import { toResult, type ActionResult } from "@/lib/action-result";
import { advisorFirm, consultConfigured, monthUsage, requireConsultUser, type ConsultUsage } from "@/lib/ai-consult/service";
import { usagePercent } from "@/lib/ai-consult/pricing";

export type ReviewStatus = "draft" | "pending" | "answered";
export type ConsultThread = { id: string; title: string; updatedAt: string; unread: boolean };
export type ConsultHome = { configured: boolean; usage: ConsultUsage; firmName: string | null; threads: ConsultThread[] };
export type ConsultMessage = {
  id: string;
  role: "user" | "assistant" | "advisor";
  content: string;
  authorName: string | null;
  createdAt: string;
  review: { id: string; status: ReviewStatus; question: string } | null;
};

export async function getConsultHome(clientId: string): Promise<ActionResult<ConsultHome>> {
  return toResult(async () => {
    const { userId } = await requireConsultUser(clientId);
    const admin = createAdminSupabaseClient();
    const [usage, firmName, threads, unread] = await Promise.all([
      monthUsage(clientId),
      advisorFirm(clientId),
      admin.from("ai_consult_threads").select("id, title, updated_at").eq("client_id", clientId).eq("created_by", userId).order("updated_at", { ascending: false }).limit(50),
      admin.from("ai_consult_reviews").select("thread_id").eq("client_id", clientId).eq("asked_by", userId).eq("status", "answered").is("seen_at", null),
    ]);
    if (threads.error) throw new Error(threads.error.message);
    const news = new Set((unread.data ?? []).map((r) => r.thread_id));
    return {
      configured: consultConfigured(),
      usage,
      firmName,
      threads: (threads.data ?? []).map((t) => ({ id: t.id, title: t.title, updatedAt: t.updated_at, unread: news.has(t.id) })),
    };
  });
}

/** 1つの相談のやり取り。開いたら、税理士の返事は「読んだ」にする */
export async function getConsultThread(clientId: string, threadId: string): Promise<ActionResult<ConsultMessage[]>> {
  return toResult(async () => {
    const { userId } = await requireConsultUser(clientId);
    const admin = createAdminSupabaseClient();
    const { data: thread } = await admin.from("ai_consult_threads").select("id").eq("id", threadId).eq("client_id", clientId).eq("created_by", userId).maybeSingle();
    if (!thread) throw new Error("この相談は見つかりません");
    const [messages, reviews] = await Promise.all([
      admin.from("ai_consult_messages").select("id, role, content, author_name, created_at").eq("thread_id", threadId).order("created_at"),
      // 下書きの中身は、顧問先には返さない
      admin.from("ai_consult_reviews").select("id, message_id, status, question").eq("thread_id", threadId),
    ]);
    if (messages.error) throw new Error(messages.error.message);
    if ((reviews.data ?? []).some((r) => r.status === "answered")) {
      await admin.from("ai_consult_reviews").update({ seen_at: new Date().toISOString() }).eq("thread_id", threadId).eq("status", "answered").is("seen_at", null);
    }
    const byMessage = new Map((reviews.data ?? []).map((r) => [r.message_id, { id: r.id, status: r.status, question: r.question }]));
    return (messages.data ?? []).map((m) => ({ id: m.id, role: m.role, content: m.content, authorName: m.author_name, createdAt: m.created_at, review: byMessage.get(m.id) ?? null }));
  });
}

/** まだ読んでいない税理士の返事の数（左のメニュー） */
export async function getConsultUnread(clientId: string): Promise<number> {
  const db = await createServerSupabaseClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) return 0;
  const { count } = await createAdminSupabaseClient()
    .from("ai_consult_reviews")
    .select("id", { count: "exact", head: true })
    .eq("client_id", clientId)
    .eq("asked_by", user.id)
    .eq("status", "answered")
    .is("seen_at", null);
  return count ?? 0;
}

/** 用意した質問を、顧問の税理士に送る */
export async function sendToAdvisor(clientId: string, reviewId: string): Promise<ActionResult<true>> {
  return toResult(async () => {
    const { userId } = await requireConsultUser(clientId);
    if (!(await advisorFirm(clientId))) throw new Error("確認を頼める税理士が、この会社に登録されていません");
    const { data, error } = await createAdminSupabaseClient()
      .from("ai_consult_reviews")
      .update({ status: "pending", sent_at: new Date().toISOString() })
      .eq("id", reviewId)
      .eq("client_id", clientId)
      .eq("asked_by", userId)
      .eq("status", "draft")
      .select("id");
    if (error) throw new Error(error.message);
    if (!data?.length) throw new Error("この質問は、もう送ってあります");
    return true as const;
  });
}

// ---- 税理士側 ----

export type AdvisorQuestion = {
  id: string;
  clientName: string;
  askedBy: string;
  question: string;
  draft: string;
  status: "pending" | "answered";
  sentAt: string;
  answer: string | null;
  answeredBy: string | null;
  answeredAt: string | null;
};

/** 事務所の管理者・スタッフと、担当できる顧問先（アクセスを止められた会社は除く） */
async function advisorScope(): Promise<{ userId: string; name: string; clients: Map<string, string> }> {
  const db = await createServerSupabaseClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) throw new Error("ログインし直してください");
  const { data: me } = await db.from("firm_members").select("name, role, firm_id").eq("user_id", user.id).eq("is_active", true).maybeSingle();
  if (!me || me.role === "viewer") throw new Error("税理士事務所の管理者とスタッフだけが使えます");
  const { data, error } = await db.from("clients").select("id, name").eq("firm_id", me.firm_id);
  if (error) throw new Error(error.message);
  return { userId: user.id, name: me.name, clients: new Map((data ?? []).map((c) => [c.id, c.name])) };
}

export async function getAdvisorPendingCount(): Promise<number> {
  const scope = await advisorScope().catch(() => null);
  if (!scope?.clients.size) return 0;
  const { count } = await createAdminSupabaseClient()
    .from("ai_consult_reviews")
    .select("id", { count: "exact", head: true })
    .in("client_id", [...scope.clients.keys()])
    .eq("status", "pending");
  return count ?? 0;
}

/** 顧問先からの質問。確認待ちを古い順に、そのあとに返事済みを新しい順に20件 */
export async function listAdvisorQuestions(): Promise<ActionResult<AdvisorQuestion[]>> {
  return toResult(async () => {
    const { clients } = await advisorScope();
    if (!clients.size) return [];
    const admin = createAdminSupabaseClient();
    const ids = [...clients.keys()];
    const columns = "id, client_id, asked_by, question, draft, status, sent_at, answer, answered_by, answered_at, message_id" as const;
    const [pending, answered] = await Promise.all([
      admin.from("ai_consult_reviews").select(columns).in("client_id", ids).eq("status", "pending").order("sent_at"),
      admin.from("ai_consult_reviews").select(columns).in("client_id", ids).eq("status", "answered").order("answered_at", { ascending: false }).limit(20),
    ]);
    if (pending.error || answered.error) throw new Error((pending.error ?? answered.error)!.message);
    const rows = [...(pending.data ?? []), ...(answered.data ?? [])];
    const [askers, staff] = await Promise.all([
      admin.from("client_users").select("client_id, user_id, name").in("client_id", ids),
      admin.from("firm_members").select("user_id, name").in("user_id", rows.flatMap((r) => (r.answered_by ? [r.answered_by] : []))),
    ]);
    const asker = new Map((askers.data ?? []).map((u) => [`${u.client_id}/${u.user_id}`, u.name]));
    const staffName = new Map((staff.data ?? []).map((u) => [u.user_id, u.name]));
    return rows.map((r) => ({
      id: r.id,
      clientName: clients.get(r.client_id) ?? "",
      askedBy: asker.get(`${r.client_id}/${r.asked_by}`) ?? "",
      question: r.question,
      draft: r.draft,
      status: r.status as "pending" | "answered",
      sentAt: r.sent_at ?? "",
      answer: r.answer,
      answeredBy: (r.answered_by && staffName.get(r.answered_by)) || null,
      answeredAt: r.answered_at,
    }));
  });
}

/** 税理士が確かめた返事を、顧問先の相談の画面に返す */
export async function answerAdvisorQuestion(reviewId: string, answer: string, confirmed: boolean): Promise<ActionResult<true>> {
  return toResult(async () => {
    const { userId, name, clients } = await advisorScope();
    const text = answer.trim();
    if (!text) throw new Error("返事を入れてください");
    if (text.length > 5000) throw new Error("返事は5,000字までにしてください");
    if (!confirmed) throw new Error("「税理士が内容を確かめました」に印を付けてください");
    const admin = createAdminSupabaseClient();
    // 2人が同時に返しても、1つだけが届くようにする
    const { data, error } = await admin
      .from("ai_consult_reviews")
      .update({ status: "answered", answer: text, answered_by: userId, answered_at: new Date().toISOString() })
      .eq("id", reviewId)
      .eq("status", "pending")
      .in("client_id", [...clients.keys()])
      .select("thread_id");
    if (error) throw new Error(error.message);
    if (!data?.length) throw new Error("この質問には、もう返事をしてあります");
    const threadId = data[0].thread_id;
    const saved = await admin.from("ai_consult_messages").insert({ thread_id: threadId, role: "advisor", content: text, author_name: name });
    if (saved.error) {
      await admin.from("ai_consult_reviews").update({ status: "pending", answer: null, answered_by: null, answered_at: null }).eq("id", reviewId);
      throw new Error("返事を届けられませんでした。もう一度送ってください");
    }
    await admin.from("ai_consult_threads").update({ updated_at: new Date().toISOString() }).eq("id", threadId);
    return true as const;
  });
}

// ---- 社長（システム管理者） ----

export type CompanyUsage = { clientId: string; name: string; usedUsd: number; limitUsd: number; percent: number; questions: number; inputTokens: number; outputTokens: number };

export async function getAiUsageAll(): Promise<ActionResult<{ configured: boolean; rows: CompanyUsage[] }>> {
  return toResult(async () => {
    await assertSuperAdmin();
    const admin = createAdminSupabaseClient();
    const [usage, clients] = await Promise.all([admin.rpc("ai_usage_month", {}), admin.from("clients").select("id, name")]);
    if (usage.error || clients.error) throw new Error((usage.error ?? clients.error)!.message);
    const names = new Map((clients.data ?? []).map((c) => [c.id, c.name]));
    const rows = (usage.data ?? []).map((r) => {
      const usedUsd = Number(r.used_usd);
      const limitUsd = Number(r.limit_usd);
      return {
        clientId: r.client_id,
        name: names.get(r.client_id) ?? "",
        usedUsd,
        limitUsd,
        percent: usagePercent(usedUsd, limitUsd),
        questions: Number(r.questions),
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
      };
    });
    rows.sort((a, b) => b.usedUsd - a.usedUsd || a.name.localeCompare(b.name, "ja"));
    return { configured: consultConfigured(), rows };
  });
}

export async function setAiLimit(clientId: string, limitUsd: number): Promise<ActionResult<true>> {
  return toResult(async () => {
    await assertSuperAdmin();
    if (!Number.isFinite(limitUsd) || limitUsd < 0 || limitUsd > 1000) throw new Error("枠は0〜1,000ドルで入れてください");
    const db = await createServerSupabaseClient();
    const {
      data: { user },
    } = await db.auth.getUser();
    const { error } = await createAdminSupabaseClient()
      .from("ai_usage_limits")
      .upsert({ client_id: clientId, monthly_limit_usd: Math.round(limitUsd * 100) / 100, updated_by: user?.id ?? null, updated_at: new Date().toISOString() });
    if (error) throw new Error(error.message);
    return true as const;
  });
}
