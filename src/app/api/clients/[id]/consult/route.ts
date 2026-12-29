/**
 * AI経理相談の質問を受け取り、返事を少しずつ返す（1行に1つの JSON）。
 *   {t:"text",d} 返事の続き ／ {t:"search"} 帳簿を調べ中 ／ {t:"done",...} 終わり ／ {t:"error",message}
 */

import { createAdminSupabaseClient } from "@/lib/supabase";
import { ConsultError, runConsult } from "@/lib/ai-consult/engine";
import { CONSULT_MODEL, MAX_OUTPUT, MIN_OUTPUT, NO_TOKENS, estimateInputUsd, outputUsd, type Tokens } from "@/lib/ai-consult/pricing";
import { consultRules, threadTitle, toTurns, type StoredMessage } from "@/lib/ai-consult/prompt";
import { advisorFirm, consultConfigured, loadConsultContext, monthUsage, requireConsultUser, searchEntries } from "@/lib/ai-consult/service";
import type { ConsultEvent } from "@/lib/ai-consult/events";

export const maxDuration = 300;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIMIT_MESSAGE = "今月の利用枠を使い切りました。来月1日にまた使えます。急ぐときは、管理者に枠を増やすよう頼んでください。";

const fail = (message: string, status: number) => Response.json({ message }, { status });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id: clientId } = await params;
  // JSON だけを受け取る（別のサイトの送信フォームからは送れない）
  if (!UUID.test(clientId) || !request.headers.get("content-type")?.startsWith("application/json")) return fail("送り方が正しくありません", 400);
  const body = (await request.json().catch(() => null)) as { question?: unknown; threadId?: unknown; shareBooks?: unknown } | null;
  const question = typeof body?.question === "string" ? body.question.trim() : "";
  if (!question) return fail("相談の内容を入れてください", 400);
  if (question.length > 2000) return fail("相談は2,000字までにしてください", 400);
  const threadId = typeof body?.threadId === "string" && UUID.test(body.threadId) ? body.threadId : null;

  let userId: string;
  try {
    ({ userId } = await requireConsultUser(clientId));
  } catch (e) {
    return fail(e instanceof Error ? e.message : "使えません", 403);
  }
  if (!consultConfigured()) return fail("AI経理相談は準備中です", 503);

  const admin = createAdminSupabaseClient({ actorId: userId });
  let history: StoredMessage[] = [];
  if (threadId) {
    const { data: thread } = await admin.from("ai_consult_threads").select("id").eq("id", threadId).eq("client_id", clientId).eq("created_by", userId).maybeSingle();
    if (!thread) return fail("この相談は見つかりません", 404);
    const { data } = await admin.from("ai_consult_messages").select("role, content").eq("thread_id", threadId).order("created_at", { ascending: false }).limit(12);
    history = (data ?? []).reverse();
  }

  let prepared: { rules: string; context: string; canSearch: boolean; hasAdvisor: boolean };
  try {
    const hasAdvisor = (await advisorFirm(clientId)) !== null;
    prepared = { rules: consultRules(hasAdvisor), hasAdvisor, ...(await loadConsultContext(clientId, body?.shareBooks === true, hasAdvisor)) };
  } catch (e) {
    console.error("[consult] context", e);
    return fail("会社の情報を読めませんでした。もう一度送ってください。", 500);
  }
  const turns = toTurns([...history, { role: "user", content: question }]);

  // 枠を先に押さえる。帳簿を調べて何回か往復しても足りる額を頼み、残りが少なければ残りの分だけ使う
  const inputUsd = estimateInputUsd(prepared.rules.length + prepared.context.length + JSON.stringify(turns).length + 1500);
  const { data: grant, error: grantError } = await admin.rpc("reserve_ai_usage", {
    p_client: clientId,
    p_user: userId,
    p_model: CONSULT_MODEL,
    p_want: Number((inputUsd * 2 + outputUsd(MAX_OUTPUT) * 1.5).toFixed(6)),
    p_min: Number((inputUsd + outputUsd(MIN_OUTPUT) + 0.0001).toFixed(6)),
  });
  if (grantError) return fail("利用枠を確かめられませんでした。もう一度送ってください。", 500);
  const reserved = grant?.[0];
  if (!reserved) return fail(LIMIT_MESSAGE, 402);

  /** 押さえた額を、実際に使った額に直す。何も使っていなければ取り消す */
  const settle = async (model: string, tokens: Tokens, usd: number) => {
    const q = usd > 0
      ? admin.from("ai_usage").update({ status: "done", model, input_tokens: tokens.input, output_tokens: tokens.output, cache_read_tokens: tokens.cacheRead, cache_write_tokens: tokens.cacheWrite, cost_usd: Number(usd.toFixed(6)) }).eq("id", reserved.usage_id)
      : admin.from("ai_usage").delete().eq("id", reserved.usage_id);
    const { error } = await q;
    // 直せなくても、押さえた額（多め）のまま残るので、枠は超えない
    if (error) console.error("[consult] settle", error.message);
  };

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      // 途中で画面を閉じられても、最後まで受け取って相談と使用量を残す
      const send = (e: ConsultEvent) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(e)}\n`));
        } catch {}
      };
      try {
        const r = await runConsult({
          apiKey: process.env.ANTHROPIC_API_KEY!,
          rules: prepared.rules,
          context: prepared.context,
          turns,
          budgetUsd: Number(reserved.granted_usd),
          searchEntries: prepared.canSearch ? (q) => searchEntries(clientId, userId, q) : null,
          hasAdvisor: prepared.hasAdvisor,
          onText: (d) => send({ t: "text", d }),
          onSearch: () => send({ t: "search" }),
        });
        await settle(r.model, r.tokens, r.usd);
        if (r.ended === "refused") {
          send({ t: "error", message: "この質問にはAIが答えられませんでした。言い方を変えるか、税理士に相談してください。" });
          return;
        }
        if (!r.text && !r.advisor) {
          send({ t: "error", message: r.ended === "budget" ? LIMIT_MESSAGE : "AIの返事が空でした。もう一度送ってください。" });
          return;
        }
        const note = r.ended === "budget" ? "（今月の利用枠が残り少ないため、ここで止まりました）" : r.ended === "cut" ? "（長くなったため、ここで止まりました。続きは「続きを教えて」と送ってください）" : "";
        const answer = [r.text || "この会社の場合の答えは、税理士が確かめてからお返しします。下の［税理士に聞く］を押してください。", note].filter(Boolean).join("\n\n");
        send({ t: "done", ...(await save(answer, r.advisor)), text: answer, usage: await monthUsage(clientId) });
      } catch (e) {
        const known = e instanceof ConsultError;
        console.error("[consult]", known ? e.cause_ : e);
        if (known) await settle(CONSULT_MODEL, e.tokens ?? NO_TOKENS, e.usd);
        send({ t: "error", message: known ? e.message : "返事を保存できませんでした。もう一度送ってください。" });
      } finally {
        try {
          controller.close();
        } catch {}
      }
    },
  });

  /** 質問と返事をまとめて残す（失敗した質問は残さない） */
  async function save(answer: string, advisor: { question: string; draft: string } | null) {
    let tid = threadId;
    if (!tid) {
      const { data, error } = await admin.from("ai_consult_threads").insert({ client_id: clientId, created_by: userId, title: threadTitle(question) }).select("id").single();
      if (error) throw new Error(error.message);
      tid = data.id;
    } else {
      await admin.from("ai_consult_threads").update({ updated_at: new Date().toISOString() }).eq("id", tid);
    }
    const q = await admin.from("ai_consult_messages").insert({ thread_id: tid, role: "user", content: question });
    if (q.error) throw new Error(q.error.message);
    const a = await admin.from("ai_consult_messages").insert({ thread_id: tid, role: "assistant", content: answer }).select("id").single();
    if (a.error) throw new Error(a.error.message);
    let review: { id: string; question: string } | null = null;
    if (advisor) {
      const rv = await admin
        .from("ai_consult_reviews")
        .insert({ client_id: clientId, thread_id: tid, message_id: a.data.id, asked_by: userId, question: advisor.question, draft: advisor.draft })
        .select("id")
        .single();
      if (rv.error) throw new Error(rv.error.message);
      review = { id: rv.data.id, question: advisor.question };
    }
    return { threadId: tid, messageId: a.data.id, review };
  }

  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}
