"use server";

import { releaseSettlements } from "@/lib/settlement-write";
import { createServerSupabaseClient, createAdminSupabaseClient } from "@/lib/supabase";
import { fetchAllRows } from "@/lib/fetch-all";
import { assertRecordsAccess } from "@/lib/authz";
import type { Database, Json } from "@/types/database";
import { getReviewReasons } from "@/lib/receipt-review";
import { summarizeStatement, type StatementSummary, type SummaryLine } from "@/lib/statement-lines";

type ReceiptRow = Database["public"]["Tables"]["receipts"]["Row"];
type ReceiptInsert = Database["public"]["Tables"]["receipts"]["Insert"];
type ReceiptUpdate = Database["public"]["Tables"]["receipts"]["Update"];

export type ReceiptWithReview = ReceiptRow & {
  needs_review: boolean;
  /** この証憑から作った仕訳（複数あれば日付の早いもの）。一覧で選んだとき仕訳帳で開く */
  journal_ref: { id: string; date: string } | null;
  /** 仕訳が確認済（自動で処理したか、人が確かめた）。読み取りの自信が低くても、もう確かめなくてよい */
  confirmed: boolean;
  /** 明細書のとき: 期間・入金と出金の合計・行の処理の進み具合 */
  statement: StatementSummary | null;
};

export async function getReceipts(clientId: string): Promise<ReceiptWithReview[]> {
  const supabase = await createServerSupabaseClient();

  // レシート一覧を取得
  // 1000行の取得上限で黙って打ち切られないよう全件取得する。
  // 打ち切られると、証憑の検索が古いものに当たらなくなる
  // （電子帳簿保存法の検索要件を満たせなくなる）
  const receipts = await fetchAllRows<ReceiptRow>((from, to) =>
    supabase
      .from("receipts")
      .select("*")
      .eq("client_id", clientId)
      .order("uploaded_at", { ascending: false })
      .range(from, to) as unknown as PromiseLike<{
      data: ReceiptRow[] | null;
      error: { message: string } | null;
    }>
  );

  // 証憑に紐づく仕訳（要確認の判定と、一覧から仕訳帳へ移るために使う）
  type EntryRef = { id: string; receipt_id: string | null; entry_date: string; needs_review: boolean; status: string };
  const entries = await fetchAllRows<EntryRef>((from, to) =>
    supabase
      .from("journal_entries")
      .select("id, receipt_id, entry_date, needs_review, status")
      .eq("client_id", clientId)
      .not("receipt_id", "is", null)
      .order("entry_date")
      .range(from, to) as unknown as PromiseLike<{
      data: EntryRef[] | null;
      error: { message: string } | null;
    }>
  );

  const reviewReceiptIds = new Set<string>();
  const confirmedIds = new Set<string>();
  const firstEntry = new Map<string, { id: string; date: string }>();
  for (const e of entries) {
    if (!e.receipt_id) continue;
    if (!e.needs_review && e.status !== "draft") confirmedIds.add(e.receipt_id);
    if (e.needs_review) reviewReceiptIds.add(e.receipt_id);
    if (!firstEntry.has(e.receipt_id)) firstEntry.set(e.receipt_id, { id: e.id, date: e.entry_date });
  }

  // 明細書のまとめ（一覧に「不明・￥0」ではなく、期間と入金・出金の合計を出す）
  const summaries = new Map<string, SummaryLine[]>();
  if (receipts.some((r) => (r as { document_type?: string | null }).document_type === "statement")) {
    type LineRow = { receipt_id: string; line_date: string | null; amount: number; status: SummaryLine["status"]; journal_entries: { needs_review: boolean } | null };
    const lines = await fetchAllRows<LineRow>((from, to) =>
      supabase
        .from("statement_lines")
        .select("receipt_id, line_date, amount, status, journal_entries:journal_entry_id ( needs_review )")
        .eq("client_id", clientId)
        .order("id")
        .range(from, to) as unknown as PromiseLike<{ data: LineRow[] | null; error: { message: string } | null }>
    );
    for (const l of lines) {
      const row = { line_date: l.line_date, amount: Number(l.amount) || 0, status: l.status, needs_review: l.journal_entries?.needs_review ?? false };
      summaries.set(l.receipt_id, [...(summaries.get(l.receipt_id) ?? []), row]);
    }
  }

  return receipts.map((r) => {
    const lines = summaries.get(r.id);
    return {
      ...r,
      needs_review: reviewReceiptIds.has(r.id),
      journal_ref: firstEntry.get(r.id) ?? null,
      confirmed: (confirmedIds.has(r.id) || !!(r.ocr_result as { reviewed_at?: string } | null)?.reviewed_at) && !reviewReceiptIds.has(r.id),
      statement: lines ? summarizeStatement(lines) : null,
    };
  }) as ReceiptWithReview[];
}

// ダッシュボード用：顧問先ごとに「要確認」の証憑件数を集計する。
// 判定基準は一覧/詳細と同じ共通ロジック（src/lib/receipt-review.ts）を使用。
export async function getReviewCountsByClient(): Promise<
  { client_id: string; client_name: string; count: number }[]
> {
  const supabase = await createServerSupabaseClient();

  const { data: clients, error } = await supabase
    .from("clients")
    .select("id, name")
    .eq("is_active", true)
    .order("name");
  if (error) throw new Error(error.message);
  if (!clients) return [];

  const results = await Promise.all(
    clients.map(async (c) => {
      type EntryRef = { receipt_id: string; needs_review: boolean; status: string };
      const [receipts, entries] = await Promise.all([
        fetchAllRows<ReceiptRow>((from, to) =>
          supabase
            .from("receipts")
            .select("*")
            .eq("client_id", c.id)
            .not("status", "in", "(uploaded,processing)")
            .order("id")
            .range(from, to) as unknown as PromiseLike<{ data: ReceiptRow[] | null; error: { message: string } | null }>
        ),
        fetchAllRows<EntryRef>((from, to) =>
          supabase
            .from("journal_entries")
            .select("receipt_id, needs_review, status")
            .eq("client_id", c.id)
            .not("receipt_id", "is", null)
            .order("id")
            .range(from, to) as unknown as PromiseLike<{ data: EntryRef[] | null; error: { message: string } | null }>
        ),
      ]);

      const reviewIds = new Set(entries.filter((e) => e.needs_review).map((e) => e.receipt_id));
      const confirmedIds = new Set(entries.filter((e) => !e.needs_review && e.status !== "draft").map((e) => e.receipt_id));

      let count = 0;
      for (const row of receipts) {
        const r = row as ReceiptRow & {
          direction?: "issued" | "received";
          document_type?: string;
        };
        const ocr = (r.ocr_result ?? null) as {
          invoice_number?: string;
          confidence?: number;
          amount_total?: number;
          total_amount?: number;
          date?: string;
          issued_date?: string;
          vendor_name?: string;
          possible_duplicate?: boolean;
          reviewed_at?: string;
        } | null;
        const direction = r.direction ?? "received";
        const reasons = getReviewReasons(
          {
            invoiceNumber: ocr?.invoice_number,
            ocrConfidence:
              typeof ocr?.confidence === "number" ? ocr.confidence : undefined,
            amount: ocr?.amount_total ?? ocr?.total_amount ?? 0,
            date: ocr?.date ?? ocr?.issued_date ?? r.uploaded_at?.split("T")[0] ?? "",
            vendor: ocr?.vendor_name ?? "不明",
            needsReview: reviewIds.has(r.id),
            documentType: r.document_type,
            possibleDuplicate: ocr?.possible_duplicate === true,
            // 確認済のものは数えない（画面には印が出ないのに、件数だけが残って見えるため）
            confirmed: (confirmedIds.has(r.id) || !!ocr?.reviewed_at) && !reviewIds.has(r.id),
          },
          // 受領側のみインボイス形式チェックを要確認に含める（証憑管理の挙動に一致）
          direction === "received"
        );
        if (reasons.length > 0) count++;
      }

      return { client_id: c.id, client_name: c.name, count };
    })
  );

  return results;
}

export async function getReceipt(id: string) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("receipts")
    .select("*")
    .eq("id", id)
    .single();

  if (error) throw new Error(error.message);
  return data as ReceiptRow;
}

export async function createReceipt(input: ReceiptInsert) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("receipts")
    .insert(input)
    .select()
    .single();

  if (error) throw new Error(error.message);
  return data as ReceiptRow;
}

export async function updateReceipt(id: string, input: ReceiptUpdate) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("receipts")
    .update(input)
    .eq("id", id)
    .select()
    .single();

  if (error) throw new Error(error.message);
  return data as ReceiptRow;
}

export async function deleteReceipt(id: string) {
  // 紐づく仕訳・コメント・画像もまとめて削除（証憑→仕訳の連動）
  await deleteReceipts([id]);
}

/**
 * 複数の領収書を一括削除（紐づく仕訳も削除）
 */
export async function deleteReceipts(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await assertRecordsAccess("receipts", ids);
  const admin = createAdminSupabaseClient();

  // 紐づく仕訳を取得。通帳・カードの明細から作った仕訳（領収書と突き合わせて1本にしたもの）は、
  // お金の動きの記録なので残す（証憑とのつながりだけが外れる）
  const { data: journals } = await admin
    .from("journal_entries")
    .select("id")
    .in("receipt_id", ids)
    .not("source", "in", "(bank,card)");

  const journalIds = (journals ?? []).map((j) => j.id);

  // 明細書（通帳・カード明細）は、行ごとに仕訳とつながっている。AIが自動で作った仕訳は明細書と一緒に消す
  // （人が確かめて登録した仕訳は残す。締めた仕訳にも触らない）
  const { data: stmtLines } = await admin.from("statement_lines").select("id, journal_entry_id, raw_data").in("receipt_id", ids);
  // 先に帳簿にあった仕訳と行をつないだだけのもの（statement-review.ts）は、明細書が作った仕訳ではないので消さない
  const stmtEntryIds = (stmtLines ?? [])
    .filter((l) => (l.raw_data as { linked_existing?: string } | null)?.linked_existing !== l.journal_entry_id)
    .map((l) => l.journal_entry_id)
    .filter((x): x is string => !!x);
  if (stmtEntryIds.length > 0) {
    const { data: auto } = await admin
      .from("journal_entries")
      .select("id")
      .in("id", stmtEntryIds)
      .neq("status", "locked")
      // 領収書と1本にした仕訳は、領収書が残っているので消さない
      .is("receipt_id", null)
      .eq("metadata->>auto_registered", "true");
    journalIds.push(...(auto ?? []).map((e) => e.id as string));
  }
  // この明細書と同じ取引として除外していた、ほかの明細書の行を未仕訳に戻す（戻さないと、その取引がどこにも残らない）
  if ((stmtLines ?? []).length > 0) {
    await admin
      .from("statement_lines")
      .update({ status: "pending" })
      .in("raw_data->>duplicate_of", (stmtLines ?? []).map((l) => l.id as string))
      .eq("status", "ignored");
  }

  // 仕訳明細 → 仕訳を削除（消す仕訳と突き合わせていた相手は、先に元に戻す）
  if (journalIds.length > 0) {
    await releaseSettlements(admin, journalIds);
    // 領収書の仕訳とつないであった、通帳・カードの行を「未仕訳」に戻す（お金は動いているので、もう一度仕訳にできるように）
    const { data: linkedLines } = await admin.from("statement_lines").select("id, receipt_id, raw_data").in("journal_entry_id", journalIds);
    const loose = (linkedLines ?? []).filter((l) => !ids.includes(l.receipt_id as string));
    for (const l of loose) {
      const raw = { ...((l.raw_data as Record<string, unknown> | null) ?? {}), auto_note: "つながっていた領収書が削除されました" } as Json;
      await admin.from("statement_lines").update({ status: "pending", journal_entry_id: null, raw_data: raw }).eq("id", l.id);
    }
    if (loose.length > 0) await admin.from("receipts").update({ status: "reviewed" }).in("id", [...new Set(loose.map((l) => l.receipt_id as string))]);
    await admin.from("journal_entry_lines").delete().in("journal_entry_id", journalIds);
    await admin.from("journal_entries").delete().in("id", journalIds);
  }

  // 関連コメントを削除
  await admin.from("comments").delete().in("receipt_id", ids);

  // まだ答えていない要確認（AIの取込箱）も消す。証憑を消すと要確認の証憑のつながりだけが外れ、
  // 写真の無い「読み取れませんでした」が要確認ボックスに残ってしまうため（答え済みのものは記録として残す）
  await admin.from("ai_inbox_items").delete().in("receipt_id", ids).eq("status", "open");

  // 画像パスを取得
  const { data: receipts } = await admin
    .from("receipts")
    .select("image_path")
    .in("id", ids);

  // 領収書を削除
  await admin.from("receipts").delete().in("id", ids);

  // ストレージから画像を削除（非クリティカル）
  const { deleteReceiptImage } = await import("./receipt-storage");
  for (const r of receipts ?? []) {
    if (r.image_path) {
      try { await deleteReceiptImage(r.image_path); } catch { /* ignore */ }
    }
  }
}

export async function getReceiptsByStatus(
  clientId: string,
  status: ReceiptRow["status"]
) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("receipts")
    .select("*")
    .eq("client_id", clientId)
    .eq("status", status)
    .order("uploaded_at", { ascending: false });

  if (error) throw new Error(error.message);
  return data as ReceiptRow[];
}

// For portal: get receipts uploaded by a specific user
export async function getReceiptsByUser(userId: string) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("receipts")
    .select("*")
    .eq("uploaded_by", userId)
    .order("uploaded_at", { ascending: false });

  if (error) throw new Error(error.message);
  return data as ReceiptRow[];
}
