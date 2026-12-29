"use server";

import { getGeminiModel, callGemini } from "@/lib/gemini";
import {
  createServerSupabaseClient,
  createAdminSupabaseClient,
} from "@/lib/supabase";
import { resolveClientIdForRecord, assertClientAccess } from "@/lib/authz";
import { fetchAllRows } from "@/lib/fetch-all";
import { statementLinesToTable } from "@/lib/inbox";
import { decideStatementRow } from "@/lib/auto-approve";
import { compareLines, isCutOffCopy, payeeKey, summarizeStatement, statementState, type LineIdentity, type SummaryLine } from "@/lib/statement-lines";
import { analyzeBankCsv, type BankCsvSuggestion } from "./bank-csv-ai";
import { importJournalEntries, type JournalImportVoucher } from "./journals";
import { autoSettle, linkBookedLine } from "@/lib/settlement-store";
import type { Json } from "@/types/database";
import { downloadReceiptImage } from "./receipt-storage";
import { resolvePrintedDate } from "@/lib/printed-date";
import { toJstDate } from "@/lib/fiscal";
import type { OcrResult, StatementLine } from "@/types/index";

type DbRow = Record<string, unknown>;

function rowToStatementLine(r: DbRow): StatementLine {
  return {
    id: r.id as string,
    receipt_id: r.receipt_id as string,
    client_id: r.client_id as string,
    line_date: (r.line_date as string) ?? null,
    description: (r.description as string) ?? "",
    amount: (r.amount as number) ?? 0,
    direction: (r.direction as "deposit" | "withdrawal") ?? "withdrawal",
    balance_after: (r.balance_after as number) ?? null,
    counterparty: (r.counterparty as string) ?? null,
    journal_entry_id: (r.journal_entry_id as string) ?? null,
    status: (r.status as StatementLine["status"]) ?? "pending",
    suggested_account_id: (r.suggested_account_id as string) ?? null,
    sort_order: (r.sort_order as number) ?? 0,
    created_at: (r.created_at as string) ?? "",
    needs_review: (r.journal_entries as { needs_review?: boolean } | null)?.needs_review === true,
    note: ((r.raw_data as { auto_note?: string } | null)?.auto_note) ?? null,
  };
}

/**
 * 明細書(receipts.document_type='statement')の行データを取得
 */
export async function getStatementLines(
  receiptId: string
): Promise<StatementLine[]> {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("statement_lines")
    .select("*, journal_entries:journal_entry_id ( needs_review )")
    .eq("receipt_id", receiptId)
    .order("sort_order", { ascending: true });

  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => rowToStatementLine(r as DbRow));
}

/**
 * 明細書をOCRで複数行パースし、statement_lines を再生成する。
 * - 既に仕訳化済みの行がある場合は中断（仕訳を消してから再抽出する運用）
 * - 明細種別(bank/card/other)を判定し ocr_result.statement_subtype に保存
 */
export async function extractStatementTransactions(
  receiptId: string
): Promise<StatementLine[]> {
  await resolveClientIdForRecord("receipts", receiptId);
  const admin = createAdminSupabaseClient();

  // 1. 明細書(receipt)取得
  const { data: receipt, error: fetchError } = await admin
    .from("receipts")
    .select("*")
    .eq("id", receiptId)
    .single();
  if (fetchError || !receipt) throw new Error("明細書が見つかりません");

  if (
    receipt.image_path.startsWith("raqto://") ||
    receipt.image_path.startsWith("receipts/")
  ) {
    throw new Error("この明細書は抽出対象外です");
  }

  // 2. 仕訳化済みの行があれば中断
  const { data: journalized } = await admin
    .from("statement_lines")
    .select("id")
    .eq("receipt_id", receiptId)
    .eq("status", "journalized");
  if (journalized && journalized.length > 0) {
    throw new Error(
      "仕訳化済みの明細があります。再抽出するには先に該当する仕訳を削除してください。"
    );
  }

  // 3. 画像/PDFをダウンロード → Base64
  const { data: imageData, mimeType } = await downloadReceiptImage(
    receipt.image_path
  );
  const base64 = Buffer.from(imageData).toString("base64");
  const isPdf = mimeType === "application/pdf";

  // 4. Gemini Pro で明細行を抽出
  const model = getGeminiModel("vision");

  const result = await callGemini(() => model.generateContent([
    {
      inlineData: {
        mimeType: mimeType as "image/jpeg" | "image/png" | "application/pdf",
        data: base64,
      },
    },
    {
      text: `${isPdf ? "このPDF" : "この画像"}は銀行明細・クレジットカード明細などの「明細書」です。明細に含まれる取引行を全て漏れなく読み取り、以下のJSON形式で返してください。JSONのみ返し、説明文は不要です。

{"statement_subtype":"bank|card|other","issuer":"銀行名・カード会社名（はっきり書いてあるときだけ。無ければnull）","lines":[{"date":"YYYY-MM-DD","date_text":"日付欄に印字されているとおりの文字（例: 26-03-02）","description":"摘要","amount":金額数値,"direction":"deposit|withdrawal","balance_after":残高数値またはnull,"counterparty":"取引先名またはnull"}]}

statement_subtype の判定:
- bank: 銀行口座の入出金明細（普通預金・当座等）
- card: クレジットカードの利用明細
- other: 上記以外（電子マネー明細・証券明細等）

各行のルール:
- date_text: 日付欄の文字を書き換えずにそのまま返す（年が2桁でも補わない。時刻が印字されていれば時刻も入れる）
- amount: 正の数値（金額の絶対値）で返す
- direction: 入金/預入/返金は "deposit"、出金/引落/利用/支払は "withdrawal"
- クレジットカード明細の利用行は通常 "withdrawal"
- balance_after: 残高列があれば数値、なければ null
- counterparty: 振込先・利用店名など。不明なら null
- 画面の写しで、上下の端が切れていて日付か金額が見えない行は含めない
- 合計行・繰越行・見出し行は含めない（実取引行のみ）`,
    },
  ]));

  const responseText = result.response.text();
  const jsonMatch = responseText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("明細の解析に失敗しました");

  const parsed = JSON.parse(jsonMatch[0]) as {
    statement_subtype?: string;
    issuer?: unknown;
    lines?: Array<Record<string, unknown>>;
  };

  const validSubtypes = ["bank", "card", "other"];
  const subtype = validSubtypes.includes(parsed.statement_subtype ?? "")
    ? (parsed.statement_subtype as "bank" | "card" | "other")
    : "other";

  const parsedLines = Array.isArray(parsed.lines) ? parsed.lines : [];
  if (parsedLines.length === 0) {
    throw new Error("明細から取引行を検出できませんでした");
  }

  // 5. 既存の（未仕訳の）行を削除して作り直し（冪等）
  await admin.from("statement_lines").delete().eq("receipt_id", receiptId);

  const rows = parsedLines.map((l, i) => {
    const rawAmount =
      typeof l.amount === "number" ? Math.abs(l.amount) : 0;
    const direction: "deposit" | "withdrawal" =
      l.direction === "deposit" ? "deposit" : "withdrawal";
    const signed = direction === "deposit" ? rawAmount : -rawAmount;
    return {
      receipt_id: receiptId,
      client_id: receipt.client_id,
      // 年が2桁の通帳（26-03-02 など）を AI が平成と取り違えないよう、印字どおりの文字から年を決める
      line_date: resolvePrintedDate(l.date, l.date_text, toJstDate(receipt.uploaded_at) || toJstDate(new Date().toISOString())),
      description: (l.description as string) || "",
      amount: signed,
      direction,
      balance_after:
        typeof l.balance_after === "number" ? l.balance_after : null,
      counterparty: (l.counterparty as string) || null,
      status: "pending" as const,
      sort_order: i,
      raw_data: l as unknown as import("@/types/database").Json,
    };
  });

  const { data: inserted, error: insertError } = await admin
    .from("statement_lines")
    .insert(rows)
    .select("*");
  if (insertError) throw new Error(`明細行の保存に失敗しました: ${insertError.message}`);

  // 6. ocr_result に statement_subtype を保存（書類種別も確実に statement に）
  const currentOcr = (receipt.ocr_result as OcrResult | null) ?? { confidence: 0 };
  const mergedOcr: OcrResult = {
    ...currentOcr,
    document_type: "statement",
    statement_subtype: subtype,
    ...(typeof parsed.issuer === "string" && parsed.issuer.trim() ? { statement_issuer: parsed.issuer.trim().slice(0, 40) } : {}),
  };
  await admin
    .from("receipts")
    .update({
      ocr_result: mergedOcr as unknown as import("@/types/database").Json,
      document_type: "statement",
      status: "reviewed",
    })
    .eq("id", receiptId);

  return (inserted ?? [])
    .map((r) => rowToStatementLine(r as DbRow))
    .sort((a, b) => a.sort_order - b.sort_order);
}

/**
 * 明細行の手動修正（日付・摘要・金額・取引先）。
 * 金額の符号から direction を再計算する。
 */
export async function updateStatementLine(
  id: string,
  patch: {
    line_date?: string | null;
    description?: string;
    amount?: number; // 符号付き（+入金/-出金）
    counterparty?: string | null;
  }
): Promise<StatementLine> {
  const supabase = await createServerSupabaseClient();

  const update: DbRow = {};
  if (patch.line_date !== undefined) update.line_date = patch.line_date;
  if (patch.description !== undefined) update.description = patch.description;
  if (patch.counterparty !== undefined) update.counterparty = patch.counterparty;
  if (patch.amount !== undefined) {
    update.amount = patch.amount;
    update.direction = patch.amount >= 0 ? "deposit" : "withdrawal";
  }

  const { data, error } = await supabase
    .from("statement_lines")
    .update(update)
    .eq("id", id)
    .select("*")
    .single();
  if (error) throw new Error(error.message);
  return rowToStatementLine(data as DbRow);
}

/**
 * 明細行の状態変更（除外/解除）。journalized へは processStatementLines 経由でのみ遷移。
 */
export async function setStatementLineStatus(
  id: string,
  status: "pending" | "ignored"
): Promise<void> {
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase
    .from("statement_lines")
    .update({ status })
    .eq("id", id);
  if (error) throw new Error(error.message);
  const { data: line } = await supabase.from("statement_lines").select("receipt_id").eq("id", id).maybeSingle();
  if (line) await refreshStatementStatus(line.receipt_id as string);
}

// ---------------------------------------------------------------------------
// 自動で仕訳にする
// ---------------------------------------------------------------------------

export type StatementAutoResult = {
  /** 仕訳にして確認済にした行 */
  confirmed: number;
  /** 仕訳は作ったが、用途を利用者に聞く行（要確認ボックスに入れた） */
  review: number;
  /** ほかの明細書と同じ取引だったので除外した行（画面の写しの重なりなど） */
  duplicates: number;
  /** 仕訳を作らなかった行（同じ取引がもう帳簿にあるかもしれない・貸借が合わない など。理由は行に残す） */
  held: number;
  /** まだ処理していない行（多いときは分けて呼ぶ） */
  remaining: number;
  errors: string[];
};

/** 1回の処理で仕訳にする行の数（AIへの1回の依頼の上限と同じ） */
const AUTO_BATCH = 50;

type RawLine = { date_text?: string; auto_note?: string } & Record<string, unknown>;

const identityOf = (l: { line_date: string | null; amount: number; balance_after: number | null; raw_data: unknown }): LineIdentity => ({
  date: l.line_date,
  amount: l.amount,
  balance: l.balance_after,
  dateText: (l.raw_data as RawLine | null)?.date_text ?? null,
});

/** 行の処理が全部済んだら、明細書を「処理済み（仕訳済）」にする。残りや確かめる行があれば「要確認」 */
async function refreshStatementStatus(receiptId: string): Promise<void> {
  const admin = createAdminSupabaseClient();
  const { data } = await admin.from("statement_lines").select("line_date, amount, status").eq("receipt_id", receiptId);
  const state = statementState(summarizeStatement((data ?? []) as SummaryLine[]));
  if (state === "none") return;
  await admin
    .from("receipts")
    .update({ status: state === "done" ? "journalized" : "reviewed" })
    .eq("id", receiptId);
}

/**
 * 明細書の行を、人の確認なしで仕訳にする（1回に AUTO_BATCH 行まで。残りは remaining を見て続けて呼ぶ）。
 *   1. ほかの明細書でもう仕訳にした同じ取引は、除外する（画面の写しを続けて撮ると、端の行が2枚に写る）
 *   2. 通帳CSVと同じAIで仕訳を作り、自信があれば確認済にする。迷ったものは要確認で作り、用途を聞く
 *   3. 作れなかった行は未仕訳のまま残し、理由を行に書く
 * lineIds: 人が選んだ行だけを処理する。このときは「同じ取引がもうあるかも」でも、選ばれたとおり作る
 */
export async function processStatementLines(receiptId: string, lineIds?: string[]): Promise<StatementAutoResult> {
  const clientId = await resolveClientIdForRecord("receipts", receiptId);
  const db = await createServerSupabaseClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  const { data: canWrite } = await db.rpc("can_write_client", { p_client_id: clientId });
  if (!user || !canWrite) throw new Error("この会社の仕訳を登録する権限がありません");
  const admin = createAdminSupabaseClient();
  const result: StatementAutoResult = { confirmed: 0, review: 0, duplicates: 0, held: 0, remaining: 0, errors: [] };

  const { data: receipt } = await admin.from("receipts").select("ocr_result, original_filename").eq("id", receiptId).single();
  const subtype = (receipt?.ocr_result as OcrResult | null)?.statement_subtype;
  const kind: "bank" | "card" = subtype === "card" ? "card" : "bank";

  type Row = {
    id: string;
    line_date: string | null;
    description: string;
    counterparty: string | null;
    amount: number;
    direction: "deposit" | "withdrawal";
    balance_after: number | null;
    raw_data: unknown;
  };
  let q = admin
    .from("statement_lines")
    .select("id, line_date, description, counterparty, amount, direction, balance_after, raw_data")
    .eq("receipt_id", receiptId)
    .eq("status", "pending")
    .order("sort_order", { ascending: true });
  if (lineIds) q = q.in("id", lineIds);
  const { data: rowsRaw, error } = await q;
  if (error) throw new Error(error.message);
  // 前に「作らなかった」行は、人が選んだときだけもう一度処理する
  const all = ((rowsRaw ?? []) as Row[]).filter((r) => lineIds || !(r.raw_data as RawLine | null)?.auto_note);
  if (all.length === 0) {
    await refreshStatementStatus(receiptId);
    return result;
  }
  const lines = all.slice(0, AUTO_BATCH);
  result.remaining = all.length - lines.length;

  const hold = async (line: Row, note: string) => {
    result.held++;
    await admin
      .from("statement_lines")
      .update({ raw_data: { ...((line.raw_data as RawLine | null) ?? {}), auto_note: note } as unknown as Json })
      .eq("id", line.id);
  };

  // ---- 1. ほかの明細書の行とくらべる ----
  const dates = [...new Set(lines.map((l) => l.line_date).filter((d): d is string => !!d))];
  type Other = { id: string; receipt_id: string; line_date: string | null; amount: number; balance_after: number | null; raw_data: unknown; journal_entry_id: string | null };
  const { data: othersRaw } = dates.length
    ? await admin
        .from("statement_lines")
        .select("id, receipt_id, line_date, amount, balance_after, raw_data, journal_entry_id")
        .eq("client_id", clientId)
        .eq("status", "journalized")
        .in("line_date", dates)
    : { data: [] };
  const others = (othersRaw ?? []) as Other[];
  const todo: Row[] = [];
  const notDuplicateOf = new Map<number, Set<string>>();
  const exclude = async (line: { id: string; raw_data: unknown }, originalId: string) => {
    await admin
      .from("statement_lines")
      .update({ status: "ignored", raw_data: { ...((line.raw_data as RawLine | null) ?? {}), auto_note: "ほかの明細書と同じ取引のため除外しました", duplicate_of: originalId } as unknown as Json })
      .eq("id", line.id);
  };
  for (const line of lines) {
    const cutOff = others.find((o) => o.receipt_id !== receiptId && isCutOffCopy(identityOf(line), identityOf(o)));
    if (cutOff) {
      await exclude(line, cutOff.id);
      result.duplicates++;
      continue;
    }
    if (!line.line_date || !line.amount) {
      await hold(line, !line.line_date ? "日付が読み取れませんでした" : "金額が読み取れませんでした");
      continue;
    }
    const cmp = others.map((o) => ({ o, c: compareLines(identityOf(line), identityOf(o)) }));
    const same = cmp.find((x) => x.c === "same" && x.o.receipt_id !== receiptId);
    if (same) {
      await exclude(line, same.o.id);
      result.duplicates++;
      continue;
    }
    // 同じ日・同じ金額でも別の取引だと分かっている仕訳は、「もう入力済み」に数えない
    const different = cmp.filter((x) => x.c === "different" && x.o.amount === line.amount && x.o.journal_entry_id).map((x) => x.o.journal_entry_id as string);
    if (different.length) notDuplicateOf.set(todo.length, new Set(different));
    todo.push(line);
  }

  // ---- 2. AIで仕訳を作る ----
  if (todo.length > 0) {
    const byRow = new Map<number, BankCsvSuggestion>();
    const ask = async (rows: number[]) => {
      const part = rows.map((i) => todo[i]);
      const table = statementLinesToTable(
        part.map((l) => ({ date: l.line_date, description: l.description, counterparty: l.counterparty, amount: l.amount, direction: l.direction, balanceAfter: l.balance_after }))
      );
      const { suggestions } = await analyzeBankCsv(clientId, table.header, table.rows, {
        kind,
        notDuplicateOf: new Map(rows.flatMap((i, n) => (notDuplicateOf.has(i) ? [[n, notDuplicateOf.get(i)!] as const] : []))),
        known: part.map((l) => ({ date: l.line_date as string, amount: Math.abs(l.amount), direction: l.direction === "deposit" ? "in" : "out" })),
      });
      for (const s of suggestions) byRow.set(rows[s.rowIdx], s);
    };
    await ask(todo.map((_, i) => i));
    // 作れなかった行・貸借が合わない行は、その行だけでもう一度作らせる（1回だけ。それでもだめなら人に回す）
    const failed = todo.map((_, i) => i).filter((i) => !byRow.has(i) || byRow.get(i)!.problem);
    if (failed.length > 0) await ask(failed).catch((e) => console.error("[statement-lines] 作り直しに失敗:", e));

    // カードの明細は、登録しているカードが1枚ならカード取引の画面にも載せる（何枚もあるとどれか決められない）
    let cardAccountId: string | null = null;
    if (kind === "card") {
      const { data: cards } = await admin.from("card_accounts").select("id").eq("client_id", clientId).eq("is_active", true).limit(2);
      if (cards?.length === 1) cardAccountId = cards[0].id as string;
    }

    const vouchers: JournalImportVoucher[] = [];
    const meta: { line: Row; review: boolean }[] = [];
    for (const [i, line] of todo.entries()) {
      const s = byRow.get(i);
      if (!s) {
        await hold(line, "AIが仕訳を作れませんでした");
        continue;
      }
      const decision = decideStatementRow(s, Boolean(lineIds));
      // 先に入れた領収書・請求書の仕訳と同じ取引なら、行をその仕訳とつなぐ（2本目は作らない）
      if (
        decision === "hold" &&
        !s.problem &&
        s.alreadyBooked?.id &&
        (await linkBookedLine(
          admin,
          clientId,
          { id: line.id, date: line.line_date as string, amount: Math.abs(line.amount), direction: line.direction === "deposit" ? "in" : "out", text: line.counterparty ? `${line.description} ${line.counterparty}` : line.description, source: kind },
          s.alreadyBooked.id
        ).catch(() => false))
      ) {
        result.confirmed++;
        continue;
      }
      if (decision === "hold") {
        await hold(line, s.problem ?? `同じ日・同じ金額の仕訳がもうあります（${s.alreadyBooked?.description || "摘要なし"}）。別の取引なら、この行を選んで仕訳にしてください`);
        continue;
      }
      // 電子マネー・証券などの明細は、固定側（普通預金）が合っているか分からないので確かめてもらう
      const review = decision === "review" || (subtype !== "bank" && subtype !== "card");
      vouchers.push({
        date: line.line_date as string,
        // 摘要は明細に書いてあるとおりに残す（AIの言い換えだと、通帳とくらべられない）
        description: line.description || s.memo,
        lines: s.lines.map((l) => ({ accountCode: l.accountCode, debit: l.debit, credit: l.credit, taxCategory: l.taxCategory, subAccountId: l.subAccountId })),
        sourceRows: [i + 1],
        statementLineId: line.id,
        cardUse: kind === "card" ? { amount: s.amount, direction: s.direction, description: line.description } : null,
        needsReview: review,
      });
      meta.push({ line, review });
    }

    if (vouchers.length > 0) {
      const res = await importJournalEntries(clientId, vouchers, { source: kind, cardAccountId, auto: true });
      const idOf = new Map(res.entries.map((e) => [e.index, e.id]));
      // 先に入っている請求書・領収書と突き合わせる。書類と合った行は、用途が分かったので聞かない
      const settled = new Set((await autoSettle(admin, clientId, res.entries.map((e) => e.id), user.id)).map((x) => x.moneyId));
      // 同じ相手への質問がもう出ていれば、新しく聞かない（答えは同じ相手の行にまとめて反映する。ai-inbox.ts）
      const asked = new Set<string>();
      if (meta.some((m) => m.review)) {
        const { data: open } = await admin
          .from("ai_inbox_items")
          .select("title, journal_entries:journal_entry_id ( description )")
          .eq("client_id", clientId)
          .eq("kind", "statement")
          .eq("status", "open");
        for (const o of (open ?? []) as unknown as { title: string | null; journal_entries: { description: string | null } | null }[])
          asked.add(`${o.title}:${payeeKey(o.journal_entries?.description)}`);
      }
      for (const [i, m] of meta.entries()) {
        const entryId = idOf.get(i);
        if (!entryId) {
          await hold(m.line, res.errors.find((e) => e.row === vouchers[i].sourceRows?.[0])?.message ?? "仕訳を登録できませんでした");
          continue;
        }
        if (!m.review || settled.has(entryId)) {
          result.confirmed++;
          continue;
        }
        result.review++;
        const deposit = m.line.direction === "deposit";
        const title = deposit ? "入金の内容" : "出金の内容";
        const groupKey = `${title}:${payeeKey(m.line.description)}`;
        if (asked.has(groupKey)) continue;
        asked.add(groupKey);
        const yen = `${Math.abs(m.line.amount).toLocaleString()}円`;
        const question = `${(m.line.line_date as string).replace(/-/g, "/")} の「${m.line.description || "摘要なし"}」${yen} の${deposit ? "入金は、何のお金ですか？（例:「売上の入金」「社長が立て替えた分」）" : "出金は、何の支払いですか？（例:「外注費」「社長への返済」）"}同じ相手の${deposit ? "入金" : "出金"}がほかにもあれば、答えをまとめて反映します。`;
        const { error: itemErr } = await db.from("ai_inbox_items").insert({
          client_id: clientId,
          kind: "statement",
          reason: "low_confidence",
          title,
          question,
          options: (deposit ? ["売上の入金です", "社長が入れたお金です"] : ["外注費です", "社長への支払いです"]) as unknown as Json,
          messages: [{ role: "ai", text: question, at: new Date().toISOString() }] as unknown as Json,
          receipt_id: receiptId,
          journal_entry_id: entryId,
          file_name: receipt?.original_filename ?? null,
          created_by: user.id,
        });
        if (itemErr) console.error("[statement-lines] 要確認の登録に失敗:", itemErr.message);
      }
    }
  }

  // 先に取り込んだ明細書の端で金額が切れていた行は、この明細書で読めた行の写しなら除外する
  if (dates.length) {
    const { data: cut } = await admin
      .from("statement_lines")
      .select("id, receipt_id, line_date, amount, balance_after, raw_data")
      .eq("client_id", clientId)
      .eq("status", "pending")
      .eq("amount", 0)
      .neq("receipt_id", receiptId)
      .in("line_date", dates);
    for (const c of cut ?? []) {
      const full = lines.find((l) => isCutOffCopy(identityOf(c), identityOf(l)));
      if (!full) continue;
      await exclude(c, full.id);
      await refreshStatementStatus(c.receipt_id as string);
    }
  }

  await refreshStatementStatus(receiptId);
  return result;
}

/** まとめて自動処理する対象: まだ処理していない明細書と、読み取りや仕訳づくりが途中で止まっている証憑 */
export type AutoTargets = { statements: { id: string; name: string; hasLines: boolean }[]; receipts: { id: string; name: string }[] };

export async function listAutoTargets(clientId: string): Promise<AutoTargets> {
  await assertClientAccess(clientId);
  const db = await createServerSupabaseClient();
  type R = { id: string; status: string; document_type: string | null; original_filename: string | null; image_path: string; uploaded_at: string; ocr_result: OcrResult | null };
  const receipts = await fetchAllRows<R>((f, t) =>
    db
      .from("receipts")
      .select("id, status, document_type, original_filename, image_path, uploaded_at, ocr_result")
      .eq("client_id", clientId)
      .neq("status", "journalized")
      .order("uploaded_at", { ascending: true })
      .range(f, t) as unknown as PromiseLike<{ data: R[] | null; error: { message: string } | null }>
  );
  type L = { receipt_id: string; status: string; raw_data: unknown };
  const lines = await fetchAllRows<L>((f, t) =>
    db.from("statement_lines").select("receipt_id, status, raw_data").eq("client_id", clientId).order("id").range(f, t) as unknown as PromiseLike<{
      data: L[] | null;
      error: { message: string } | null;
    }>
  );
  const withLines = new Set(lines.map((l) => l.receipt_id));
  const waiting = new Set(lines.filter((l) => l.status === "pending" && !(l.raw_data as RawLine | null)?.auto_note).map((l) => l.receipt_id));
  // 銀行APIで届いた明細書は、画像は無いが行はもう入っている
  const readable = (r: R) => r.ocr_result?.source === "bank_api" || (!r.image_path.startsWith("raqto://") && !r.image_path.startsWith("receipts/"));
  const name = (r: R) => r.original_filename ?? "名前のないファイル";
  // いま読み取っている途中のものに手を出さない（10分たっても終わっていなければ止まっている）
  const stuck = (r: R) => Date.now() - new Date(r.uploaded_at).getTime() > 10 * 60 * 1000;
  // 外部連携（Macの自動仕訳など）で届いた証憑は、送り手が仕訳も送ってくる。ここで先に仕訳を作ると二重になる
  const sentByApi = (r: R) => r.ocr_result?.source === "api";
  const photos = new Set<string>();
  return {
    statements: receipts
      .filter((r) => readable(r) && r.document_type === "statement" && (waiting.has(r.id) || (!withLines.has(r.id) && stuck(r) && r.ocr_result?.source !== "bank_api")))
      .map((r) => ({ id: r.id, name: name(r), hasLines: withLines.has(r.id) })),
    receipts: receipts
      .filter((r) => readable(r) && r.document_type !== "statement" && !sentByApi(r) && stuck(r) && (r.status === "uploaded" || r.status === "processing" || r.ocr_result?.journal_pending === true))
      // 1枚の写真から分けた証憑は、写真ごとに1回
      .filter((r) => !photos.has(r.image_path) && photos.add(r.image_path))
      .map((r) => ({ id: r.id, name: name(r) })),
  };
}
