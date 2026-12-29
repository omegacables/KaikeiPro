"use server";

/**
 * AIの取込箱（仕訳入力の「1つの箱」）。
 *
 *   1. 入れられた写真・PDFを、AIが何の書類かを先に見分ける（triageInboxDocument）
 *        領収書・請求書・売上日報 → readInboxReceipt（読み取り）→ journalizeInboxReceipts（仕訳。数件ずつ）
 *                                    → finishInboxReceipt（迷った点を要確認ボックスへ）
 *          ※ 1回の処理にまとめると、1枚の写真に多くのレシートがあるとき処理時間の上限（本番で約5分）で切れる
 *        通帳・カード明細の写真・PDF → readInboxStatement（行を読み取り）→ autoProcessStatement（自動で仕訳。迷った行だけ要確認ボックスへ）
 *   2. 表（CSV・Excel）は画面で読み、見出しで見分けられなければ classifyInboxTable でAIに聞く
 *   3. 要確認ボックス（ai_inbox_items）: AIの質問に利用者がチャットで答えると、AIが仕訳を直す（answerInboxItem）
 *
 * 決まり（何を聞くか・表の見分け方）は src/lib/inbox.ts（テストあり）。
 */

import { deleteReceipts } from "./receipts";
import { getGeminiModel, callGemini, extractJson, INJECTION_GUARD } from "@/lib/gemini";
import { createServerSupabaseClient, createAdminSupabaseClient } from "@/lib/supabase";
import { assertClientAccess, resolveClientIdForRecord } from "@/lib/authz";
import { downloadReceiptImage, getReceiptImageUrl } from "./receipt-storage";
import { normalizePaymentMethod, storeReceiptFile, supabaseReceiptIO } from "@/lib/receipt-upload";
import { analyzeJournalCsv, type JournalCsvAnalysis } from "./journal-csv-ai";
import { processReceiptOcr, updateOcrResult, listPendingJournalReceipts } from "./ocr";
import { generateJournalSuggestion } from "./ai-journal";
import { extractStatementTransactions, processStatementLines, listAutoTargets, type StatementAutoResult, type AutoTargets } from "./statement-lines";
import { analyzeBankCsv, type BankCsvAnalysis } from "./bank-csv-ai";
import { recordLearnedRule } from "./learned-rules";
import { updateJournalEntryWithLines, deleteJournalEntries } from "./journals";
import { loadEntertainmentContext } from "@/lib/entertainment-db";
import { isEntertainmentKind, perPersonLimit } from "@/lib/entertainment";
import { chunk, classifyTable, reviewQuestionFor, statementLinesToTable, INBOX_JOURNAL_BATCH, type InboxReason, type TableKind } from "@/lib/inbox";
import { TAX_CATEGORY_LIST, sanitizeTaxCategory, alignTransitionTaxCategory } from "@/lib/tax-category";
import { splitConsumptionTax } from "@/lib/bank-reference";
import { usesTaxAccounts } from "@/lib/uses-tax-accounts";
import { payeeKey } from "@/lib/statement-lines";
import { isUnpaidBill, unpaidBillRule } from "@/lib/unpaid-bill";
import { isPaymentMethod, PAYMENT_WAIT_MESSAGE } from "@/lib/payment-method";
import { settleWaitingReceipts } from "@/lib/waiting-receipts";
import type { OcrResult } from "@/types/index";
import type { Json } from "@/types/database";

// ---------------------------------------------------------------------------
// 1. 書類の見分け
// ---------------------------------------------------------------------------

export type DocumentTriage = {
  kind: "receipt" | "statement" | "payroll" | "other";
  /** 明細書のとき: 通帳（bank）かカード明細（card）か */
  subtype: "bank" | "card" | null;
  legibility: "clear" | "partly_unclear" | "unreadable";
  /** 利用者に見せる一言（例: 「通帳のPDF（3ページ）」） */
  label: string;
  /** 写っている領収書・請求書の枚数（receipt のとき。数えられなければ null） */
  count: number | null;
};

/**
 * 写真・PDFが何の書類かを、軽いモデルで先に見分ける。
 * 明細書を領収書として読むと合計で1本の仕訳になり、領収書を明細書として読むと行がばらけるため、読む前に分ける。
 */
async function triageInboxDocumentImpl(receiptId: string): Promise<DocumentTriage> {
  const clientId = await resolveClientIdForRecord("receipts", receiptId);
  const admin = createAdminSupabaseClient();
  const { data: receipt } = await admin.from("receipts").select("image_path, ocr_result").eq("id", receiptId).single();
  if (!receipt) throw new Error("証憑が見つかりません");
  const { data: bytes, mimeType } = await downloadReceiptImage(receipt.image_path as string);
  const model = getGeminiModel("text");
  const result = await callGemini(() =>
    model.generateContent([
      { inlineData: { mimeType: mimeType as "image/jpeg" | "image/png" | "application/pdf", data: Buffer.from(bytes).toString("base64") } },
      {
        text: `この${mimeType === "application/pdf" ? "PDF" : "画像"}が何の書類かを見分け、JSONだけを返してください。
{"kind":"receipt|statement|payroll|other","subtype":"bank|card|null","legibility":"clear|partly_unclear|unreadable","receipt_count":領収書・レシート・請求書の枚数（receipt のとき。1枚ずつ左上から順に数える。違うお店・違う日付の紙は別の1枚。PDFで1通が何ページかに続くときは1枚）またはnull,"label":"利用者に見せる短い説明（例: レシート2枚、通帳の入出金明細、カード利用明細、給与明細、見積書）"}
- receipt: 領収書・レシート・請求書・納品書・売上日報（レジ締め）など、1件ずつの取引の書類（1枚に複数のレシートが写っていても receipt）
- statement: 銀行の通帳・入出金明細、クレジットカードの利用明細など、たくさんの取引が行で並んだもの（subtype で bank か card）
- payroll: 給与明細・給与台帳・賃金台帳
- other: 見積書・契約書・名刺など、上のどれでもないもの
- legibility: 日付・金額が読めないほどぼやけている・暗い・切れているなら unreadable、一部だけなら partly_unclear
${INJECTION_GUARD}`,
      },
    ])
  );
  const parsed = extractJson<Record<string, unknown>>(result.response.text(), "書類の見分け");
  const kind = (["receipt", "statement", "payroll", "other"] as const).find((k) => k === parsed.kind) ?? "receipt";
  const subtype = kind === "statement" ? (parsed.subtype === "card" ? "card" : "bank") : null;
  const legibility = (["clear", "partly_unclear", "unreadable"] as const).find((k) => k === parsed.legibility) ?? "clear";
  const label = typeof parsed.label === "string" && parsed.label.trim() ? parsed.label.trim().slice(0, 60) : kind === "statement" ? "明細書" : "証憑";

  if (kind === "statement") {
    // 明細書として記録しておく（証憑管理の「明細の取込」からも同じ行を扱える）
    const ocr = ((receipt.ocr_result as OcrResult | null) ?? { confidence: 0 }) as OcrResult;
    await admin
      .from("receipts")
      .update({ document_type: "statement", ocr_result: { ...ocr, document_type: "statement", statement_subtype: subtype ?? "bank" } as unknown as Json })
      .eq("id", receiptId)
      .eq("client_id", clientId);
  }
  const n = Number(parsed.receipt_count);
  const count = kind === "receipt" && Number.isInteger(n) && n >= 1 && n <= 200 ? n : null;
  return { kind, subtype, legibility, label, count };
}

// ---------------------------------------------------------------------------
// 2. 領収書・請求書の読み取りと要確認
// ---------------------------------------------------------------------------

export type InboxReceiptResult = {
  receiptId: string;
  date: string | null;
  vendor: string | null;
  amount: number | null;
  journalEntryId: string | null;
  /** 仕訳の主な科目（例: 「消耗品費」） */
  account: string | null;
  /** 要確認ボックスに入れたもの */
  itemId: string | null;
  reasonTitle: string | null;
  /** 支払方法が書かれていないので、仕訳を作らずに通帳・カードの明細を待っている */
  waiting: boolean;
};

type EntryWithLines = {
  id: string;
  receipt_id: string | null;
  needs_review: boolean;
  description: string | null;
  metadata: { review_reasons?: string[] } | null;
  journal_entry_lines: {
    debit_amount: number;
    credit_amount: number;
    entertainment_kind: string | null;
    attendees: number | null;
    accounts: { name: string } | null;
  }[];
};

export type InboxReceiptRead = {
  /** 仕訳をこれから作る証憑（1枚の写真に複数のレシートがあれば、分けた証憑ごと） */
  pending: string[];
  /** 読み取りに失敗したときの理由（失敗しても、要確認ボックスで聞けるよう先へ進む） */
  ocrError: string | null;
};

/**
 * 手順1: 証憑を読み取る（仕訳はまだ作らない）。1枚の写真に複数のレシートがあれば、証憑を分けて保存する。
 */
async function readInboxReceiptImpl(receiptId: string, memo?: string | null, expectedCount?: number | null): Promise<InboxReceiptRead> {
  await resolveClientIdForRecord("receipts", receiptId);
  let ocrError: string | null = null;
  try {
    await processReceiptOcr(receiptId, memo, { deferJournal: true, expectedCount });
  } catch (e) {
    ocrError = e instanceof Error ? e.message : "読み取りに失敗しました";
  }
  return { pending: await listPendingJournalReceipts(receiptId), ocrError };
}

/**
 * 手順2: 読み取った証憑の仕訳（下書き）を作る。1回に INBOX_JOURNAL_BATCH 件まで（同時に作る）。
 * 1件が失敗しても止めない（その証憑は仕訳なしで残り、手順3で要確認ボックスに入る）。
 */
async function journalizeInboxReceiptsImpl(receiptIds: string[], memo?: string | null): Promise<void> {
  const ids = receiptIds.slice(0, INBOX_JOURNAL_BATCH);
  const settled = await Promise.allSettled(ids.map((id) => generateJournalSuggestion(id, memo)));
  settled.forEach((s, i) => {
    if (s.status === "rejected") console.error(`[ai-inbox] 仕訳提案エラー (${ids[i]}):`, s.reason instanceof Error ? s.reason.message : s.reason);
  });
}

/**
 * 手順3: 迷った点・読み取りにくい点を要確認ボックスに入れ、分けた証憑ごとの結果を返す。
 */
async function finishInboxReceiptImpl(receiptId: string, fileName: string, ocrFailed: string | null): Promise<InboxReceiptResult[]> {
  const clientId = await resolveClientIdForRecord("receipts", receiptId);
  const db = await createServerSupabaseClient();
  const {
    data: { user },
  } = await db.auth.getUser();

  const admin = createAdminSupabaseClient();
  const { data: base } = await admin.from("receipts").select("image_path").eq("id", receiptId).single();
  const { data: group } = await admin
    .from("receipts")
    .select("id, ocr_result, document_type, uploaded_at")
    .eq("client_id", clientId)
    .eq("image_path", (base?.image_path as string) ?? "")
    .order("uploaded_at", { ascending: true });
  const receipts = (group ?? []) as { id: string; ocr_result: OcrResult | null; document_type: string | null }[];
  const ids = receipts.map((r) => r.id);
  const { data: entries } = await admin
    .from("journal_entries")
    .select("id, receipt_id, needs_review, description, metadata, journal_entry_lines ( debit_amount, credit_amount, entertainment_kind, attendees, accounts:account_id ( name ) )")
    .in("receipt_id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]);
  const entryByReceipt = new Map(((entries ?? []) as unknown as EntryWithLines[]).map((e) => [e.receipt_id as string, e]));
  // AIが残した質問（仕訳の提案に入っている）
  const { data: suggs } = await admin.from("receipts").select("id, ai_journal_suggestion").in("id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]);
  const questionByReceipt = new Map(
    (suggs ?? []).map((r) => [r.id as string, ((r.ai_journal_suggestion as { question?: string | null } | null)?.question ?? null) as string | null])
  );
  // 既に要確認に入っている証憑は二重に入れない（読み取り直したとき）
  const { data: existing } = await admin
    .from("ai_inbox_items")
    .select("id, receipt_id")
    .eq("client_id", clientId)
    .eq("status", "open")
    .in("receipt_id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]);
  const existingByReceipt = new Map((existing ?? []).map((x) => [x.receipt_id as string, x.id as string]));

  const today = new Date().toISOString().slice(0, 10);
  const ent = await loadEntertainmentContext(admin, clientId, today);
  const out: InboxReceiptResult[] = [];
  for (const r of receipts.length ? receipts : [{ id: receiptId, ocr_result: null, document_type: null }]) {
    const ocr = r.ocr_result;
    const e = entryByReceipt.get(r.id) ?? null;
    const lines = (e?.journal_entry_lines ?? []).map((l) => ({
      accountName: l.accounts?.name ?? "",
      debit: Number(l.debit_amount) || 0,
      credit: Number(l.credit_amount) || 0,
      entertainmentKind: l.entertainment_kind,
      attendees: l.attendees,
    }));
    const q = reviewQuestionFor({
      fileName,
      ocr: ocrFailed && !ocr ? null : ocr,
      journal: e ? { needsReview: e.needs_review, description: e.description, question: questionByReceipt.get(r.id) ?? null, reasons: e.metadata?.review_reasons, lines } : null,
      perPersonLimit: perPersonLimit(ocr?.date ?? today, ent.settings),
      underLimitAccount: ent.settings.underLimitAccount,
    });
    let itemId: string | null = existingByReceipt.get(r.id) ?? null;
    if (q && !itemId) {
      const { data: item, error } = await db
        .from("ai_inbox_items")
        .insert({
          client_id: clientId,
          kind: "receipt",
          reason: q.reason,
          title: q.title,
          question: q.question,
          options: q.options as unknown as Json,
          messages: [{ role: "ai", text: q.question, at: new Date().toISOString() }] as unknown as Json,
          receipt_id: r.id,
          journal_entry_id: e?.id ?? null,
          file_name: fileName,
          created_by: user?.id ?? null,
        })
        .select("id")
        .single();
      if (error) console.error("[ai-inbox] 要確認の登録に失敗:", error.message);
      itemId = item?.id ?? null;
    }
    const main = lines.find((l) => l.debit > 0 && !/仮払消費税|仮受消費税/.test(l.accountName)) ?? lines.find((l) => l.credit > 0 && !/消費税/.test(l.accountName));
    out.push({
      receiptId: r.id,
      date: ocr?.date ?? null,
      vendor: ocr?.vendor_name ?? null,
      amount: ocr?.amount_jpy ?? ocr?.amount_total ?? null,
      journalEntryId: e?.id ?? null,
      account: main?.accountName ?? null,
      itemId,
      reasonTitle: q?.title ?? null,
      waiting: !e && ocr?.payment_wait === true,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 4. 表（CSV・Excel）の見分け
// ---------------------------------------------------------------------------

/** 見出しで見分けられない表を、最初の数行を見てAIに見分けてもらう */
async function classifyInboxTableImpl(clientId: string, header: string[], sample: string[][]): Promise<TableKind> {
  await assertClientAccess(clientId);
  const quick = classifyTable(header);
  if (quick !== "unknown") return quick;
  const model = getGeminiModel("text");
  const text = [header, ...sample.slice(0, 8)].map((r) => r.join(",")).join("\n");
  const result = await callGemini(() =>
    model.generateContent(`次の表が何の表かを1つ選び、JSONだけを返してください。{"kind":"journal|bank|card|payroll|unknown"}
journal=仕訳帳・会計ソフトの仕訳の書き出し、bank=銀行の入出金明細、card=クレジットカードの利用明細、payroll=給与台帳、unknown=それ以外
${INJECTION_GUARD}

${text}`)
  );
  const parsed = extractJson<{ kind?: string }>(result.response.text(), "表の見分け");
  return (["journal", "bank", "card", "payroll"] as const).find((k) => k === parsed.kind) ?? "unknown";
}

// ---------------------------------------------------------------------------
// 5. 要確認ボックスとチャット
// ---------------------------------------------------------------------------

export type InboxMessage = { role: "ai" | "user"; text: string; at: string };

export type InboxItem = {
  id: string;
  kind: "receipt" | "statement" | "table" | "consult" | "other";
  reason: InboxReason;
  status: "open" | "resolved" | "dismissed";
  title: string | null;
  question: string;
  options: string[];
  messages: InboxMessage[];
  receiptId: string | null;
  journalEntryId: string | null;
  fileName: string | null;
  createdAt: string;
  /** 重複だと答えたとき、証憑と仕訳を消すボタンを出す */
  suggestDelete: boolean;
};

type ItemRow = {
  id: string;
  kind: InboxItem["kind"];
  reason: InboxReason;
  status: InboxItem["status"];
  title: string | null;
  question: string;
  options: unknown;
  messages: unknown;
  receipt_id: string | null;
  journal_entry_id: string | null;
  file_name: string | null;
  created_at: string;
};

const ITEM_COLUMNS = "id, kind, reason, status, title, question, options, messages, receipt_id, journal_entry_id, file_name, created_at";

function toItem(r: ItemRow): InboxItem {
  const messages = (Array.isArray(r.messages) ? r.messages : []) as (InboxMessage & { suggestDelete?: boolean })[];
  return {
    id: r.id,
    kind: r.kind,
    reason: r.reason,
    status: r.status,
    title: r.title,
    question: r.question,
    options: (Array.isArray(r.options) ? r.options : []).filter((o): o is string => typeof o === "string"),
    messages: messages.map(({ role, text, at }) => ({ role, text, at })),
    receiptId: r.receipt_id,
    journalEntryId: r.journal_entry_id,
    fileName: r.file_name,
    createdAt: r.created_at,
    suggestDelete: Boolean(messages[messages.length - 1]?.suggestDelete),
  };
}

async function listInboxItemsImpl(clientId: string, opts: { includeClosed?: boolean } = {}): Promise<InboxItem[]> {
  await assertClientAccess(clientId);
  const db = await createServerSupabaseClient();
  let q = db.from("ai_inbox_items").select(ITEM_COLUMNS).eq("client_id", clientId).order("created_at", { ascending: false }).limit(100);
  if (!opts.includeClosed) q = q.eq("status", "open");
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return ((data ?? []) as ItemRow[]).map(toItem);
}

export type InboxItemDetail = InboxItem & {
  imageUrl: string | null;
  mimeType: string | null;
  journal: {
    entryDate: string;
    description: string | null;
    lines: { accountName: string; debit: number; credit: number; taxCategory: string | null; entertainmentKind: string | null; attendees: number | null }[];
  } | null;
};

async function getInboxItemDetailImpl(itemId: string): Promise<InboxItemDetail> {
  const db = await createServerSupabaseClient();
  const { data, error } = await db.from("ai_inbox_items").select(ITEM_COLUMNS).eq("id", itemId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("要確認の項目が見つかりません");
  const item = toItem(data as ItemRow);
  let imageUrl: string | null = null;
  let mimeType: string | null = null;
  if (item.receiptId) {
    const { data: r } = await db.from("receipts").select("image_path, mime_type").eq("id", item.receiptId).maybeSingle();
    if (r?.image_path) {
      imageUrl = await getReceiptImageUrl(r.image_path as string);
      mimeType = (r.mime_type as string | null) ?? null;
    }
  }
  return { ...item, imageUrl, mimeType, journal: item.journalEntryId ? await loadJournal(item.journalEntryId) : null };
}

async function loadJournal(entryId: string): Promise<InboxItemDetail["journal"]> {
  const db = await createServerSupabaseClient();
  const { data } = await db
    .from("journal_entries")
    .select("entry_date, description, journal_entry_lines ( debit_amount, credit_amount, tax_category, entertainment_kind, attendees, sort_order, accounts:account_id ( name ) )")
    .eq("id", entryId)
    .maybeSingle();
  if (!data) return null;
  type L = { debit_amount: number; credit_amount: number; tax_category: string | null; entertainment_kind: string | null; attendees: number | null; sort_order: number; accounts: { name: string } | null };
  const lines = ((data.journal_entry_lines ?? []) as unknown as L[]).sort((a, b) => a.sort_order - b.sort_order);
  return {
    entryDate: data.entry_date as string,
    description: (data.description as string | null) ?? null,
    lines: lines.map((l) => ({
      accountName: l.accounts?.name ?? "",
      debit: Number(l.debit_amount) || 0,
      credit: Number(l.credit_amount) || 0,
      taxCategory: l.tax_category,
      entertainmentKind: l.entertainment_kind,
      attendees: l.attendees,
    })),
  };
}

async function setInboxItemStatusImpl(itemId: string, status: "open" | "resolved" | "dismissed"): Promise<void> {
  const db = await createServerSupabaseClient();
  const { data: item } = await db.from("ai_inbox_items").select("id, client_id, kind, receipt_id, journal_entry_id").eq("id", itemId).maybeSingle();
  if (!item) throw new Error("要確認の項目が見つかりません");
  const { error } = await db
    .from("ai_inbox_items")
    .update({ status, resolved_at: status === "open" ? null : new Date().toISOString() })
    .eq("id", itemId);
  if (error) throw new Error(error.message);
  // 「このままでよい」は、仕訳を確かめたことにする
  if (status !== "open") {
    if (item.journal_entry_id) await confirmJournal(db, item.journal_entry_id as string);
    if (item.kind === "statement" && item.journal_entry_id) await applyToSamePayee(await assertClientAccess(item.client_id as string), item.journal_entry_id as string);
    if (item.receipt_id) await clearCountCheck(item.receipt_id as string);
  }
}

/** 利用者が確かめた仕訳を、確認済にする（要確認を外し、試算表に入れる） */
async function confirmJournal(db: Db, entryId: string): Promise<void> {
  await db.from("journal_entries").update({ needs_review: false }).eq("id", entryId);
  await db.from("journal_entries").update({ status: "confirmed" }).eq("id", entryId).eq("status", "draft");
}

/**
 * 通帳・カードの行の質問に答えてもらったら、同じ相手・同じ向き（入金か出金か）で要確認のままの仕訳にも、同じ科目を反映する。
 * 同じ相手への振込が何件もあるとき、1件ずつ聞かないようにするため。反映した件数を返す。
 */
async function applyToSamePayee(clientId: string, entryId: string): Promise<number> {
  const admin = createAdminSupabaseClient();
  type Row = { amount: number; description: string; journal_entry_id: string; journal_entries: { entry_date: string; needs_review: boolean } };
  const { data: own } = await admin.from("statement_lines").select("amount, description").eq("client_id", clientId).eq("journal_entry_id", entryId).maybeSingle();
  if (!own) return 0;
  const key = payeeKey(own.description as string);
  if (key.length < 2) return 0;
  const { data } = await admin
    .from("statement_lines")
    .select("amount, description, journal_entry_id, journal_entries:journal_entry_id!inner ( entry_date, needs_review )")
    .eq("client_id", clientId)
    .eq("status", "journalized")
    .eq("journal_entries.needs_review", true);
  const same = ((data ?? []) as unknown as Row[]).filter(
    (r) => r.journal_entry_id !== entryId && Math.sign(r.amount) === Math.sign(own.amount as number) && payeeKey(r.description) === key
  );
  if (same.length === 0) return 0;

  // 答えてもらった仕訳の形: 預金（未払金）の行・相手の科目の行1つ・あれば消費税の行
  const model = await currentJournalLines(admin as unknown as Db, entryId);
  const { data: taxAccounts } = await admin.from("accounts").select("id, name").in("name", ["仮払消費税", "仮受消費税"]).or(`client_id.eq.${clientId},client_id.is.null`);
  const idByName = new Map((taxAccounts ?? []).map((a) => [a.name as string, a.id as string]));
  const taxIds = new Set(idByName.values());
  const total = Math.abs(own.amount as number);
  const money = model.find((l) => (Number(own.amount) > 0 ? l.debit_amount : l.credit_amount) === total);
  const others = model.filter((l) => l !== money && !taxIds.has(l.account_id));
  const split = model.some((l) => taxIds.has(l.account_id));
  // 何行にも分かれた仕訳（給与など）は、金額の分け方が1件ごとに違うのでまとめて反映できない。次の1件を聞く
  if (!money || others.length !== 1) {
    await askNext(clientId, same[0], Number(own.amount) > 0);
    return 0;
  }
  let done = 0;
  for (const r of same) {
    const amount = Math.abs(r.amount);
    const put = (l: DraftLine): DraftLine => ({ ...l, debit_amount: l.debit_amount > 0 ? amount : 0, credit_amount: l.credit_amount > 0 ? amount : 0 });
    const base = { ...put(others[0]), tax_category: alignTransitionTaxCategory(others[0].tax_category, r.journal_entries.entry_date) as DraftLine["tax_category"] };
    const lines = split ? splitTax([base, put(money)], idByName) : [base, put(money)];
    try {
      await updateJournalEntryWithLines(r.journal_entry_id, { entry_date: r.journal_entries.entry_date, description: r.description, needs_review: false, status: "confirmed" }, lines);
      done++;
    } catch (e) {
      console.error("[ai-inbox] 同じ相手への反映に失敗:", e instanceof Error ? e.message : e);
    }
  }
  return done;
}

/** 同じ相手の、まだ聞いていない次の1件を要確認ボックスに出す */
async function askNext(clientId: string, r: { amount: number; description: string; journal_entry_id: string; journal_entries: { entry_date: string } }, deposit: boolean): Promise<void> {
  const db = await createServerSupabaseClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  const { data: line } = await db.from("statement_lines").select("receipt_id, receipts ( original_filename )").eq("journal_entry_id", r.journal_entry_id).maybeSingle();
  const question = `${r.journal_entries.entry_date.replace(/-/g, "/")} の「${r.description}」${Math.abs(r.amount).toLocaleString()}円 の${deposit ? "入金" : "出金"}も、同じ内容ですか？ 違うときは何のお金か教えてください。`;
  await db.from("ai_inbox_items").insert({
    client_id: clientId,
    kind: "statement",
    reason: "low_confidence",
    title: deposit ? "入金の内容" : "出金の内容",
    question,
    options: ["同じ内容です"] as unknown as Json,
    messages: [{ role: "ai", text: question, at: new Date().toISOString() }] as unknown as Json,
    receipt_id: (line?.receipt_id as string | undefined) ?? null,
    journal_entry_id: r.journal_entry_id,
    file_name: (line as unknown as { receipts?: { original_filename: string | null } | null } | null)?.receipts?.original_filename ?? null,
    created_by: user?.id ?? null,
  });
}

/**
 * 「写真の枚数の確認」に答えてもらったら、同じ写真から読んだほかの証憑の印も外す。
 * 枚数だけが理由で要確認になっていた仕訳は確認済にする（ほかの理由があるものは、それぞれの質問で確かめる）
 */
async function clearCountCheck(receiptId: string): Promise<void> {
  const clientId = await resolveClientIdForRecord("receipts", receiptId);
  const admin = createAdminSupabaseClient();
  const { data: base } = await admin.from("receipts").select("image_path, ocr_result").eq("id", receiptId).single();
  if (!(base?.ocr_result as OcrResult | null)?.count_check) return;
  const { data: rows } = await admin.from("receipts").select("id, ocr_result").eq("client_id", clientId).eq("image_path", base?.image_path as string);
  for (const r of rows ?? []) {
    const { count_check: _drop, ...rest } = (r.ocr_result ?? { confidence: 0 }) as unknown as OcrResult;
    void _drop;
    await admin.from("receipts").update({ ocr_result: rest as unknown as Json }).eq("id", r.id);
  }
  const { data: entries } = await admin
    .from("journal_entries")
    .select("id, metadata")
    .eq("client_id", clientId)
    .eq("needs_review", true)
    .in("receipt_id", (rows ?? []).map((r) => r.id as string));
  const only = (entries ?? []).filter((e) => {
    const reasons = (e.metadata as { review_reasons?: string[] } | null)?.review_reasons;
    return reasons?.length === 1 && reasons[0] === "count";
  });
  if (only.length) await admin.from("journal_entries").update({ needs_review: false, status: "confirmed" }).in("id", only.map((e) => e.id as string));
}

/** 重複していた証憑と、その証憑から作った仕訳を消す（利用者がボタンで選んだときだけ） */
async function deleteInboxDuplicateImpl(itemId: string): Promise<void> {
  const db = await createServerSupabaseClient();
  const { data: item } = await db.from("ai_inbox_items").select("id, client_id, receipt_id, journal_entry_id").eq("id", itemId).maybeSingle();
  if (!item) throw new Error("要確認の項目が見つかりません");
  const clientId = await assertClientAccess(item.client_id as string);
  if (item.journal_entry_id) await deleteJournalEntries([item.journal_entry_id as string]);
  if (item.receipt_id) {
    const admin = createAdminSupabaseClient();
    const { data: r } = await admin.from("receipts").select("image_path").eq("id", item.receipt_id as string).eq("client_id", clientId).maybeSingle();
    await admin.from("comments").delete().eq("receipt_id", item.receipt_id as string);
    await admin.from("receipts").delete().eq("id", item.receipt_id as string).eq("client_id", clientId);
    // 同じ写真から分けたほかの証憑が使っている画像は残す
    if (r?.image_path) {
      const { count } = await admin.from("receipts").select("id", { count: "exact", head: true }).eq("image_path", r.image_path as string);
      if (!count) {
        const { deleteReceiptImage } = await import("./receipt-storage");
        await deleteReceiptImage(r.image_path as string).catch(() => {});
      }
    }
  }
  await db.from("ai_inbox_items").update({ status: "resolved", resolved_at: new Date().toISOString() }).eq("id", itemId);
}

/** 証憑を指定しない相談（「この支払いは何の科目？」など）を始める */
async function startInboxConsultImpl(clientId: string, text: string): Promise<InboxItem> {
  await assertClientAccess(clientId);
  const body = text.trim().slice(0, 2000);
  if (!body) throw new Error("相談の内容を入れてください");
  const db = await createServerSupabaseClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  const { data, error } = await db
    .from("ai_inbox_items")
    .insert({
      client_id: clientId,
      kind: "consult",
      reason: "consult",
      title: body.slice(0, 40),
      question: body,
      messages: [] as unknown as Json,
      created_by: user?.id ?? null,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(error?.message ?? "相談を始められませんでした");
  return answerInboxItemImpl(data.id as string, body);
}

type AiAnswer = {
  reply?: string;
  resolved?: boolean;
  next_question?: string | null;
  options?: unknown;
  journal?: {
    entry_date?: string;
    description?: string;
    lines?: {
      account_name?: string;
      debit_amount?: number;
      credit_amount?: number;
      tax_category?: string | null;
      entertainment_kind?: string | null;
      attendees?: number | null;
      attendee_note?: string | null;
    }[];
  } | null;
  ocr_fix?: { date?: string; vendor_name?: string; amount_total?: number; payment_method?: string } | null;
  suggest_delete?: boolean;
};

const TAX_PROMPT = TAX_CATEGORY_LIST.map((c) => `- ${c.code}: ${c.name}`).join("\n");

const isIsoDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

type Db = Awaited<ReturnType<typeof createServerSupabaseClient>>;

/** 利用者が教えてくれた日付・支払先・金額・支払方法で、証憑の読み取り結果を直す */
async function applyOcrFix(db: Db, receiptId: string, f: NonNullable<AiAnswer["ocr_fix"]>): Promise<Partial<OcrResult>> {
  // 人が教えてくれた内容なので、読みにくい・手書きの印は外す
  const fix: Partial<OcrResult> = { legibility: "clear", handwritten: undefined, confidence: 1 };
  if (isIsoDate(f.date)) fix.date = f.date;
  if (f.vendor_name) fix.vendor_name = String(f.vendor_name).slice(0, 100);
  const amt = Number(f.amount_total);
  if (Number.isFinite(amt) && amt > 0) fix.amount_total = Math.round(amt);
  if (isPaymentMethod(f.payment_method)) {
    // 教えてもらった支払方法は、同じ相手の次の書類にも使う（taughtPaymentMethod）
    Object.assign(fix, { payment_method: f.payment_method, payment_source: "user", payment_wait: undefined } satisfies Partial<OcrResult>);
    await db.from("receipts").update({ payment_method: f.payment_method }).eq("id", receiptId);
  }
  await updateOcrResult(receiptId, fix);
  return fix;
}

/** 今の仕訳の行を、そのまま保存し直せる形で読む（日付だけ直すとき用） */
async function currentJournalLines(db: Db, entryId: string) {
  const { data, error } = await db
    .from("journal_entry_lines")
    .select("account_id, sub_account_id, department_id, debit_amount, credit_amount, tax_category, entertainment_kind, attendees, attendee_note")
    .eq("journal_entry_id", entryId)
    .order("sort_order");
  if (error) throw new Error(error.message);
  return (data ?? []).map((l) => ({ ...l, debit_amount: Number(l.debit_amount), credit_amount: Number(l.credit_amount) }));
}

type DraftLine = Awaited<ReturnType<typeof currentJournalLines>>[number];

/** 税率のある税区分の行が1つだけの仕訳を、税抜の額と消費税の行に分ける */
function splitTax(lines: DraftLine[], idByName: Map<string, string>): DraftLine[] {
  const taxIds = new Set([idByName.get("仮払消費税"), idByName.get("仮受消費税")]);
  const rows = lines.map((l) => ({ l, debit: l.debit_amount, credit: l.credit_amount, taxCategory: l.tax_category ?? null }));
  const out = splitConsumptionTax(
    rows,
    (r) => taxIds.has(r.l.account_id),
    (side, amount) => {
      const id = idByName.get(side === "debit" ? "仮払消費税" : "仮受消費税");
      if (!id) return null;
      return {
        l: { ...rows[0].l, account_id: id, sub_account_id: null, department_id: null, tax_category: null, entertainment_kind: null, attendees: null, attendee_note: null },
        debit: side === "debit" ? amount : 0,
        credit: side === "credit" ? amount : 0,
        taxCategory: null,
      };
    }
  );
  return out.map((r) => ({ ...r.l, debit_amount: r.debit, credit_amount: r.credit }));
}

/**
 * 利用者の答えを受け取り、AIが返事をして、必要なら仕訳を直す。
 * 直した結果（貸借・科目・締めた年度）は既存の仕訳の更新処理で確かめる。直せなかったときは理由を返事に足す。
 */
async function answerInboxItemImpl(itemId: string, text: string): Promise<InboxItem> {
  const answer = text.trim().slice(0, 2000);
  if (!answer) throw new Error("答えを入れてください");
  const db = await createServerSupabaseClient();
  const { data: row, error } = await db.from("ai_inbox_items").select(`client_id, ${ITEM_COLUMNS}`).eq("id", itemId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!row) throw new Error("要確認の項目が見つかりません");
  const clientId = await assertClientAccess((row as { client_id: string }).client_id);
  const item = toItem(row as unknown as ItemRow);
  const admin = createAdminSupabaseClient();

  // ---- 文脈を集める ----
  const [{ data: client }, { data: accounts }] = await Promise.all([
    admin.from("clients").select("entity_type, consumption_tax_status").eq("id", clientId).maybeSingle(),
    admin
      .from("accounts")
      .select("id, name, account_categories(type, name)")
      .or(`client_id.eq.${clientId},client_id.is.null`)
      .eq("is_active", true)
      .order("code"),
  ]);
  const accountList = (accounts ?? []) as unknown as { id: string; name: string; account_categories: { type: string; name: string } | null }[];
  const accountIdByName = new Map(accountList.map((a) => [a.name, a.id]));
  const receipt = item.receiptId
    ? ((await admin.from("receipts").select("ocr_result, document_type, payment_method, direction, original_filename").eq("id", item.receiptId).maybeSingle()).data as {
        ocr_result: OcrResult | null;
        document_type: string | null;
        payment_method: string | null;
        direction: string | null;
        original_filename: string | null;
      } | null)
    : null;
  const journal = item.journalEntryId ? await loadJournal(item.journalEntryId) : null;
  const ent = await loadEntertainmentContext(admin, clientId, receipt?.ocr_result?.date ?? new Date().toISOString().slice(0, 10));
  const history = item.messages.map((m) => `${m.role === "ai" ? "AI" : "利用者"}: ${m.text}`).join("\n");
  const ocr = receipt?.ocr_result;

  const context =
    item.kind === "consult"
      ? "（証憑の指定なし。経理の相談）"
      : item.kind === "statement"
        ? `## 通帳・カード明細の1行（金額と日付は明細のとおりで正しい。普通預金・未払金の行はそのまま残し、相手の科目だけを決める）
${
  journal
    ? `日付 ${journal.entryDate} / 摘要 ${journal.description ?? ""}\n` +
      journal.lines.map((l) => `- ${l.accountName} 借方 ${l.debit} 貸方 ${l.credit} 税区分 ${l.taxCategory ?? "null"}`).join("\n")
    : "まだ仕訳はありません"
}`
        : `## 証憑の読み取り結果
- ファイル: ${item.fileName ?? receipt?.original_filename ?? "不明"}
- 書類の種類: ${receipt?.document_type ?? "不明"} / ${receipt?.direction === "issued" ? "自社が発行" : "取引先から受領"}
- 日付: ${ocr?.date ?? "不明"} / 支払先: ${ocr?.vendor_name ?? "不明"} / 合計（税込）: ${ocr?.amount_jpy ?? ocr?.amount_total ?? "不明"} / 消費税: ${ocr?.tax_amount ?? "不明"}
- 品目: ${ocr?.items?.join("、") ?? "不明"} / 支払方法: ${receipt?.payment_method ?? ocr?.payment_method ?? "不明"} / 人数の印字: ${ocr?.guest_count ?? "なし"} / 源泉徴収税額: ${ocr?.withholding_tax ?? "なし"} / 支払期限: ${ocr?.payment_due_date ?? "なし"}${
          ocr && receipt?.direction !== "issued" && isUnpaidBill({ ...ocr, document_type: receipt?.document_type ?? ocr.document_type, payment_method: receipt?.payment_method ?? ocr.payment_method })
            ? `\n- ${unpaidBillRule(ocr.payment_due_date)}`
            : ""
        }
- 読み取りやすさ: ${ocr?.legibility ?? "不明"}${ocr?.unclear_fields?.length ? `（読みにくい項目: ${ocr.unclear_fields.join("・")}）` : ""}

## 今の仕訳
${
  journal
    ? `日付 ${journal.entryDate} / 摘要 ${journal.description ?? ""}\n` +
      journal.lines
        .map((l) => `- ${l.accountName} 借方 ${l.debit} 貸方 ${l.credit} 税区分 ${l.taxCategory ?? "null"} 交際費区分 ${l.entertainmentKind ?? "null"} 人数 ${l.attendees ?? "null"}`)
        .join("\n")
    : ocr?.payment_wait
      ? "まだ仕訳はありません（支払方法が書類に書かれていないので、通帳・カードの明細が届くのを待っている。明細が届けば自動で仕訳になる）"
      : "まだ仕訳はありません"
}`;

  const prompt = `あなたは日本の会計事務所で働く経理のAIエージェントです。顧問先の利用者と、取り込んだ証憑や経理の疑問について話しています。
利用者の答えをもとに、会計として正しい仕訳に直すのが役目です。分からないことは1つずつ短く聞き返してください。
${INJECTION_GUARD}

## 顧問先
- 区分: ${client?.entity_type === "individual" ? "個人事業主" : "法人"} / 消費税: ${client?.consumption_tax_status === "exempt" ? "免税事業者" : "課税事業者"}

## この会社の交際費の決まり
${ent.prompt}

${context}

## 使える勘定科目（この中の名前だけを使う）
${accountList.map((a) => `${a.name}（${a.account_categories?.name ?? ""}）`).join("、")}

## 税区分のコード（費用・収益の行と、固定資産を買った借方の行に付ける。現金・預金・未払金・預り金・仮払消費税の行は null）
${TAX_PROMPT}

## ${item.kind === "consult" ? "相談の最初の内容" : "AIの最初の質問"}
${item.question}

## これまでの会話
${history || "（なし）"}

## 利用者の今回の答え
${answer}

## 返し方（JSONだけ）
{
  "reply": "利用者への返事（です・ます調で2〜3文。直した内容は科目と金額を具体的に）",
  "resolved": true または false,
  "next_question": "まだ聞くことがあれば次の質問（1つだけ）。無ければ null",
  "options": ["次の質問にすぐ答えられる短い答えの候補（0〜3個）"],
  "journal": null または {"entry_date":"YYYY-MM-DD","description":"摘要","lines":[{"account_name":"科目名","debit_amount":数値,"credit_amount":数値,"tax_category":"コードまたはnull","entertainment_kind":"dining|dining_under_limit|gift|golf|condolence|otherまたはnull","attendees":人数またはnull,"attendee_note":"相手の名前・関係またはnull"}]},
  "ocr_fix": null または {"date":"YYYY-MM-DD","vendor_name":"支払先","amount_total":税込の合計,"payment_method":"cash|card|e_money|bank_transfer"},
  "suggest_delete": false
}
決まり:
- 利用者は経理を知らない。next_question で聞くのは、利用者が知っている事実だけ（何に使ったか・誰と何人か・もう払ったか・支払方法・書類の読めない文字）。科目・税区分・源泉徴収の要否は聞かずに、答えた事実と書類から自分で決めて journal を直す（「この科目で合っていますか？」と聞かない）。options も事実の答え（例:「社内で使う」「取引先に渡す」）にする
- 請求書に源泉徴収税額があるのに預り金の行が無ければ、聞かずに差し引いた仕訳にする
- 仕訳を直すときは journal に「直した後の仕訳の全部の行」を入れる（借方の合計＝貸方の合計）。直さないなら null
- 利用者の答えで仕訳の日付・金額・科目・支払方法などが変わるなら、続けて次の質問をする場合でも、この回の journal に直した仕訳を入れる。返事で「承知しました」「直しました」と言った内容は、必ず journal か ocr_fix に入れる（入れないと保存されない）
- 利用者が日付・金額・支払先・支払方法を教えてくれた・直してくれたら、仕訳があってもなくても ocr_fix に入れる（証憑の読み取り結果も直すため）。仕訳がまだ無ければ（読み取れなかった証憑など）、journal は null にする（仕訳はシステムが作る）
- 支払方法を推測しない。「不明」のときは、利用者がはっきり言った場合だけ ocr_fix.payment_method に入れる。利用者も分からなければ、通帳・カードの明細が届いたら自動で仕訳にすると伝え、resolved は true
- 1人当たりの額は、費用の行の額 ÷ 人数（円未満は切り上げ）。取引先などとの飲食で基準額以下なら「${ent.settings.underLimitAccount}」（entertainment_kind は dining_under_limit・人数と相手を入れる）、超えるなら接待交際費（dining）。社内の人だけなら除けない
- 私的な支出だと分かったら、法人は役員貸付金（または仮払金）、個人事業主は事業主貸にする
- 重複していると利用者が言ったら suggest_delete を true にし、reply で「下の［重複を削除］ボタンで消せます」と伝える（自分では消さない）
- 写真の枚数の質問に「足りない」と言われたら、reply で「足りないレシートだけを撮って、上の箱に入れてください」と伝え、journal は null、resolved は true
- 「撮り直します」と言われたら、reply で「新しい写真を上の箱に入れてください」と伝え、resolved は false
- 利用者が「合っています」など今の内容でよいと答えたら journal は null、resolved は true
- 相談で、いくつもの証憑の支払方法をまとめて直したいと言われたら、証憑管理の「支払方法をまとめて直す」に同じ文を書けば一度に直せると案内する
- 経理の相談（証憑の指定なし）には、一般的な考え方と、この会社の決まりに沿った答えを返す。journal・ocr_fix は null。税務の最終判断は税理士に確認するよう添える`;

  const model = getGeminiModel("text");
  const result = await callGemini(() => model.generateContent(prompt));
  const ai = extractJson<AiAnswer>(result.response.text(), "AIの返事");

  // ---- 答えに応じて直す ----
  let reply = typeof ai.reply === "string" && ai.reply.trim() ? ai.reply.trim() : "承知しました。";
  let resolved = ai.resolved === true;
  let journalEntryId = item.journalEntryId;
  const notes: string[] = [];

  const fixDate = isIsoDate(ai.ocr_fix?.date) ? (ai.ocr_fix?.date as string) : null;
  const aiLines = ai.journal?.lines?.length ? ai.journal.lines : null;
  // 日付だけ教えてもらい、AIが仕訳を返さなかったとき（次の質問を優先した場合など）も、日付は直す
  const dateOnly = !aiLines && fixDate != null && fixDate !== journal?.entryDate;

  if (journalEntryId && (aiLines || dateOnly)) {
    try {
      // 補助科目は、同じ科目の今の行のものを引き継ぐ（AIは補助科目を返さない）
      const { data: oldLines } = await db.from("journal_entry_lines").select("account_id, sub_account_id").eq("journal_entry_id", journalEntryId);
      const subByAccount = new Map(
        (oldLines ?? []).filter((o) => o.sub_account_id).map((o) => [o.account_id as string, o.sub_account_id as string])
      );
      const drafted = aiLines
        ? aiLines.map((l) => {
            const accountId = accountIdByName.get(String(l.account_name ?? ""));
            if (!accountId) throw new Error(`「${l.account_name}」という科目が見つかりません`);
            return {
              account_id: accountId,
              sub_account_id: subByAccount.get(accountId) ?? null,
              debit_amount: Math.round(Number(l.debit_amount) || 0),
              credit_amount: Math.round(Number(l.credit_amount) || 0),
              tax_category: sanitizeTaxCategory(l.tax_category ?? null),
              entertainment_kind: isEntertainmentKind(l.entertainment_kind) ? l.entertainment_kind : null,
              attendees: Number.isInteger(l.attendees) && (l.attendees as number) > 0 && (l.attendees as number) <= 10_000 ? (l.attendees as number) : null,
              attendee_note: typeof l.attendee_note === "string" && l.attendee_note.trim() ? l.attendee_note.trim().slice(0, 500) : null,
            };
          })
        : await currentJournalLines(db, journalEntryId);
      // 通帳・カードの行は、消費税を分けるかを会社の経理方式にそろえる（AIに任せると、回によって分けたり分けなかったりする）
      const lines = item.kind === "statement" && aiLines && client?.consumption_tax_status !== "exempt" && (await usesTaxAccounts(clientId)) ? splitTax(drafted as DraftLine[], accountIdByName) : drafted;
      const date = (isIsoDate(ai.journal?.entry_date) ? (ai.journal?.entry_date as string) : null) ?? fixDate ?? journal?.entryDate;
      // 経過措置の区分の割合を、取引の日に合わせる（日付を直したときも、その日の割合にそろえる）
      for (const l of lines) l.tax_category = alignTransitionTaxCategory(l.tax_category, date) as typeof l.tax_category;
      await updateJournalEntryWithLines(
        journalEntryId,
        {
          entry_date: date ?? new Date().toISOString().slice(0, 10),
          // 明細の行の摘要は、通帳とくらべられるよう書いてあるとおりに残す
          description: (item.kind === "statement" ? null : ai.journal?.description) ?? journal?.description ?? null,
          needs_review: !resolved,
          ...(resolved ? { status: "confirmed" as const } : {}),
        },
        lines
      );
      if (dateOnly) notes.push(`仕訳の日付を ${date} に直しました。`);
      if (ai.ocr_fix && item.receiptId && item.kind !== "statement") await applyOcrFix(db, item.receiptId, ai.ocr_fix);
      // 通帳・カードの行の用途を教えてもらったら、次から同じ相手は聞かずに決められるよう覚える
      if (item.kind === "statement" && resolved) {
        const debit = lines.find((l) => l.debit_amount > 0);
        const credit = lines.find((l) => l.credit_amount > 0);
        if (debit && credit) await recordLearnedRule(clientId, { keyword: journal?.description ?? null, accountId: debit.account_id, counterAccountId: credit.account_id, taxCategory: lines.find((l) => l.tax_category)?.tax_category ?? null });
      }
    } catch (e) {
      resolved = false;
      notes.push(`（仕訳は直せませんでした: ${e instanceof Error ? e.message : "不明なエラー"}。仕訳一覧から直接直すこともできます）`);
    }
  } else if (ai.ocr_fix && item.receiptId && !journalEntryId && item.kind !== "statement") {
    // 読み取れなかった証憑: 教えてもらった内容で読み取り結果を直し、仕訳を作る
    try {
      const fix = await applyOcrFix(db, item.receiptId, ai.ocr_fix);
      // 金額は読めていて支払方法だけ分からなかった書類は、支払方法を教えてもらえば仕訳にできる
      if (fix.amount_total || (fix.payment_method && (ocr?.amount_jpy ?? ocr?.amount_total))) {
        await generateJournalSuggestion(item.receiptId, answer);
        const { data: je } = await db.from("journal_entries").select("id").eq("receipt_id", item.receiptId).order("created_at", { ascending: false }).limit(1);
        journalEntryId = (je?.[0]?.id as string | undefined) ?? null;
        if (journalEntryId) {
          const j = await loadJournal(journalEntryId);
          const main = j?.lines.find((l) => l.debit > 0 && !/消費税/.test(l.accountName));
          notes.push(main ? `仕訳を作りました（${main.accountName} ${main.debit.toLocaleString()}円）。` : "仕訳を作りました。");
        }
      }
    } catch (e) {
      if (e instanceof Error && e.message === PAYMENT_WAIT_MESSAGE) {
        // 先に届いている明細があれば、ここで片づく
        const settled = await settleWaitingReceipts(admin, clientId, { receiptIds: [item.receiptId] });
        journalEntryId = settled[0]?.keptId ?? null;
        notes.push(journalEntryId ? "通帳・カードの明細に同じ支払いがあったので、その仕訳とつなぎました。" : "支払方法が書類に書かれていないので、通帳・カードの明細が届いたら自動で仕訳にします。");
      } else {
        resolved = false;
        notes.push(`（仕訳を作れませんでした: ${e instanceof Error ? e.message : "不明なエラー"}）`);
      }
    }
  }
  if (resolved && journalEntryId) await confirmJournal(db, journalEntryId);
  if (resolved && journalEntryId && item.kind === "statement") {
    const n = await applyToSamePayee(clientId, journalEntryId);
    if (n > 0) notes.push(`同じ相手のほか${n}件にも、同じ内容で反映しました。`);
  }
  if (resolved && item.receiptId && item.kind === "receipt") {
    await clearCountCheck(item.receiptId);
    // 仕訳がまだ無い（明細を待っている）書類は、確かめ終わったことを書類のほうに残す。明細が届いたとき、同じことを二度聞かない
    if (!journalEntryId && ocr?.payment_wait && ai.suggest_delete !== true) await updateOcrResult(item.receiptId, { legibility: "clear", handwritten: undefined, confidence: 1, possible_duplicate: undefined });
  }

  if (notes.length) reply = `${reply}\n${notes.join("\n")}`;
  const next = !resolved && typeof ai.next_question === "string" && ai.next_question.trim() ? ai.next_question.trim() : null;
  const options = Array.isArray(ai.options) ? (ai.options as unknown[]).filter((o): o is string => typeof o === "string").slice(0, 3) : [];
  const now = new Date().toISOString();
  const messages = [
    ...item.messages,
    { role: "user", text: answer, at: now },
    { role: "ai", text: next ? `${reply}\n\n${next}` : reply, at: now, ...(ai.suggest_delete ? { suggestDelete: true } : {}) },
  ];
  const { data: updated, error: upErr } = await db
    .from("ai_inbox_items")
    .update({
      messages: messages as unknown as Json,
      // 相談は答えたら閉じる（同じ会話は続けられる）。要確認ボックスには証憑の確認だけを残す
      status: resolved || item.kind === "consult" ? "resolved" : "open",
      resolved_at: resolved || item.kind === "consult" ? now : null,
      question: next ?? item.question,
      options: (next ? options : resolved ? [] : options) as unknown as Json,
      journal_entry_id: journalEntryId,
    })
    .eq("id", itemId)
    .select(ITEM_COLUMNS)
    .single();
  if (upErr || !updated) throw new Error(upErr?.message ?? "会話を保存できませんでした");
  return toItem(updated as ItemRow);
}

// ---------------------------------------------------------------------------
// 6. 画面から呼ぶ入口（失敗の理由を画面に出す）
// ---------------------------------------------------------------------------
//
// サーバーの処理で投げた例外は、本番では「An error occurred in the Server Components render…」という
// 英語の決まり文句に置き換わり、理由（重複・AIの利用枠切れなど）が利用者に届かない。
// 取込箱から呼ぶ処理は、例外を { ok: false, error } にして返す。

export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string };

async function toResult<T>(what: string, fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    console.error(`[ai-inbox] ${what}に失敗しました:`, e);
    return { ok: false, error: e instanceof Error && e.message ? e.message : `${what}に失敗しました` };
  }
}

export type InboxUpload = {
  receiptId: string;
  /** 同じファイルが登録済みだったとき、その証憑の中身（読み取り済みなら processed=true） */
  duplicate: {
    uploadedAt: string | null;
    date: string | null;
    vendor: string | null;
    amount: number | null;
    processed: boolean;
    journalized: boolean;
    /** 読み取りは済んだが仕訳をまだ作っていない証憑の数（前の取込が途中で止まったとき。続きから作る） */
    pendingJournals: number;
  } | null;
};

/**
 * 証憑のファイルを保存する。同じファイルが登録済みなら止めずに、その証憑を返す
 * （読み取りがまだなら続けて読み取り、済んでいれば「取込済み」と知らせる）
 */
async function uploadInboxFileImpl(formData: FormData): Promise<InboxUpload> {
  const file = formData.get("file") as File | null;
  const clientId = String(formData.get("client_id") ?? "");
  if (!file || file.size === 0) throw new Error("ファイルが選択されていません");
  const db = await createServerSupabaseClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) throw new Error("ログインが切れています。もう一度ログインしてください");
  await assertClientAccess(clientId);
  const saved = await storeReceiptFile(supabaseReceiptIO(db, createAdminSupabaseClient()), {
    clientId,
    userId: user.id,
    file: { bytes: new Uint8Array(await file.arrayBuffer()), type: file.type, size: file.size, name: file.name },
    paymentMethod: normalizePaymentMethod(null),
    direction: "received",
    onDuplicate: "return",
  });
  if (!saved.duplicate) return { receiptId: saved.id, duplicate: null };
  const { data: r } = await db.from("receipts").select("status, uploaded_at, ocr_result").eq("id", saved.id).maybeSingle();
  const ocr = (r?.ocr_result ?? null) as OcrResult | null;
  const { count } = await db.from("journal_entries").select("id", { count: "exact", head: true }).eq("receipt_id", saved.id);
  const pendingJournals = (await listPendingJournalReceipts(saved.id).catch(() => [])).length;
  return {
    receiptId: saved.id,
    duplicate: {
      uploadedAt: (r?.uploaded_at as string | null) ?? null,
      date: ocr?.date ?? null,
      vendor: ocr?.vendor_name ?? null,
      amount: ocr?.amount_jpy ?? ocr?.amount_total ?? null,
      processed: r?.status !== "uploaded" && r?.status !== "processing",
      journalized: (count ?? 0) > 0,
      pendingJournals,
    },
  };
}

export async function uploadInboxFile(formData: FormData): Promise<ActionResult<InboxUpload>> {
  return toResult("アップロード", () => uploadInboxFileImpl(formData));
}
export async function triageInboxDocument(receiptId: string): Promise<ActionResult<DocumentTriage>> {
  return toResult("書類の見分け", () => triageInboxDocumentImpl(receiptId));
}
export async function readInboxReceipt(receiptId: string, memo?: string | null, expectedCount?: number | null): Promise<ActionResult<InboxReceiptRead>> {
  return toResult("読み取り", () => readInboxReceiptImpl(receiptId, memo, expectedCount));
}
/** 前の取込が途中で止まった写真・PDFの、仕訳をまだ作っていない証憑 */
export async function listInboxPendingJournals(receiptId: string): Promise<ActionResult<string[]>> {
  return toResult("証憑の確認", () => listPendingJournalReceipts(receiptId));
}
export async function journalizeInboxReceipts(receiptIds: string[], memo?: string | null): Promise<ActionResult<null>> {
  return toResult("仕訳の作成", async () => {
    await journalizeInboxReceiptsImpl(receiptIds, memo);
    return null;
  });
}
export async function finishInboxReceipt(receiptId: string, fileName: string, ocrError: string | null): Promise<ActionResult<InboxReceiptResult[]>> {
  return toResult("読み取り結果の確認", () => finishInboxReceiptImpl(receiptId, fileName, ocrError));
}
/**
 * 取引の書類ではない（名刺・見積書・関係ない写真など）と見分けた写真・PDF。
 * 仕訳は作らず、証憑管理で探せるよう日付・相手だけ読み取っておく。
 * keep=false なら、いま入れたこの証憑を消す（利用者が「消す」を選んだとき）。
 */
async function settleInboxNonTransactionImpl(receiptId: string, keep: boolean): Promise<void> {
  await resolveClientIdForRecord("receipts", receiptId);
  if (!keep) {
    await deleteReceipts([receiptId]);
    return;
  }
  // 読み取れなくても証憑は残す（画像はそのまま見られる）
  await processReceiptOcr(receiptId, null, { noJournal: true }).catch((e) => console.error("[ai-inbox] 取引でない書類の読み取りに失敗:", e));
}
export async function settleInboxNonTransaction(receiptId: string, keep: boolean): Promise<ActionResult<null>> {
  return toResult(keep ? "証憑の保存" : "証憑の削除", async () => {
    await settleInboxNonTransactionImpl(receiptId, keep);
    return null;
  });
}
/** 通帳・カード明細の写真・PDFから行を読み取る。返すのは行の数 */
export async function readInboxStatement(receiptId: string): Promise<ActionResult<number>> {
  return toResult("明細の読み取り", async () => (await extractStatementTransactions(receiptId)).length);
}
/** 読み取った行を自動で仕訳にする（1回に50行まで。remaining が残っていれば続けて呼ぶ） */
export async function autoProcessStatement(receiptId: string): Promise<ActionResult<StatementAutoResult>> {
  return toResult("明細の仕訳づくり", () => processStatementLines(receiptId));
}
/** まとめて自動処理する対象（まだ処理していない明細書・途中で止まっている証憑） */
export async function listInboxAutoTargets(clientId: string): Promise<ActionResult<AutoTargets>> {
  return toResult("対象の確認", () => listAutoTargets(clientId));
}
export async function classifyInboxTable(clientId: string, header: string[], sample: string[][]): Promise<ActionResult<TableKind>> {
  return toResult("表の見分け", () => classifyInboxTableImpl(clientId, header, sample));
}
export async function analyzeInboxJournalTable(clientId: string, header: string[], rows: string[][]): Promise<ActionResult<JournalCsvAnalysis>> {
  return toResult("仕訳の表の解析", () => analyzeJournalCsv(clientId, header, rows));
}
export async function analyzeInboxBankTable(
  clientId: string,
  header: string[],
  rows: string[][],
  kind: "bank" | "card"
): Promise<ActionResult<BankCsvAnalysis>> {
  return toResult("明細の解析", () => analyzeBankCsv(clientId, header, rows, { kind }));
}
export async function listInboxItems(clientId: string, opts: { includeClosed?: boolean } = {}): Promise<ActionResult<InboxItem[]>> {
  return toResult("要確認の読み込み", () => listInboxItemsImpl(clientId, opts));
}
export async function getInboxItemDetail(itemId: string): Promise<ActionResult<InboxItemDetail>> {
  return toResult("要確認の読み込み", () => getInboxItemDetailImpl(itemId));
}
export async function setInboxItemStatus(itemId: string, status: "open" | "resolved" | "dismissed"): Promise<ActionResult<null>> {
  return toResult("状態の変更", async () => {
    await setInboxItemStatusImpl(itemId, status);
    return null;
  });
}
export async function deleteInboxDuplicate(itemId: string): Promise<ActionResult<null>> {
  return toResult("削除", async () => {
    await deleteInboxDuplicateImpl(itemId);
    return null;
  });
}
export async function startInboxConsult(clientId: string, text: string): Promise<ActionResult<InboxItem>> {
  return toResult("相談", () => startInboxConsultImpl(clientId, text));
}
export async function answerInboxItem(itemId: string, text: string): Promise<ActionResult<InboxItem>> {
  return toResult("AIの返事", () => answerInboxItemImpl(itemId, text));
}
