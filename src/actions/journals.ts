"use server";

import { releaseSettlements } from "@/lib/settlement-write";
import { createServerSupabaseClient, createAdminSupabaseClient } from "@/lib/supabase";
import { assertRecordsAccess, assertClientAccess, resolveClientIdForRecord } from "@/lib/authz";
import { recordLearnedRule } from "./learned-rules";
import { classifyEntryLines } from "@/lib/tax-classify-db";
import { defaultTaxCategory, sanitizeTaxCategory, taxCategoryAllowed, taxCategoryInfo } from "@/lib/tax-category";
import type { Database, Json } from "@/types/database";
import { dbError } from "@/lib/db-error";

type JournalEntryRow = Database["public"]["Tables"]["journal_entries"]["Row"];
type JournalEntryInsert = Database["public"]["Tables"]["journal_entries"]["Insert"];
type JournalEntryUpdate = Database["public"]["Tables"]["journal_entries"]["Update"];
type JournalLineInsert = Database["public"]["Tables"]["journal_entry_lines"]["Insert"];

/**
 * 指定した仕訳IDがロック済み会計年度に属していないかチェック。
 * admin client（RLSバイパス）を使う操作で呼び出す。
 */
async function assertNotInLockedFiscalYear(
  admin: ReturnType<typeof createAdminSupabaseClient>,
  entryIds: string[]
): Promise<void> {
  if (entryIds.length === 0) return;

  const { data: entries } = await admin
    .from("journal_entries")
    .select("id, client_id, entry_date")
    .in("id", entryIds);

  if (!entries || entries.length === 0) return;

  for (const entry of entries) {
    const { data: locked } = await admin
      .from("fiscal_years")
      .select("id")
      .eq("client_id", entry.client_id)
      .eq("status", "locked")
      .lte("start_date", entry.entry_date)
      .gte("end_date", entry.entry_date)
      .limit(1);

    if (locked && locked.length > 0) {
      throw new Error("ロック済み会計年度の仕訳は変更・削除できません");
    }
  }
}

export async function getJournalEntries(clientId: string) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("journal_entries")
    .select(`
      *,
      journal_entry_lines (
        *,
        accounts:account_id ( id, code, name )
      )
    `)
    .eq("client_id", clientId)
    .order("entry_date", { ascending: false })
    .limit(100);

  if (error) throw dbError(error);
  return data;
}

export async function getJournalEntry(id: string) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("journal_entries")
    .select(`
      *,
      journal_entry_lines (
        *,
        accounts:account_id ( id, code, name, category_id )
      )
    `)
    .eq("id", id)
    .single();

  if (error) throw dbError(error);
  return data;
}

export async function createJournalEntry(
  entry: JournalEntryInsert,
  lines: Omit<JournalLineInsert, "journal_entry_id">[]
) {
  await assertClientAccess(entry.client_id);
  const supabase = await createServerSupabaseClient();

  const { data: journalEntry, error: entryError } = await supabase
    .from("journal_entries")
    .insert(entry)
    .select()
    .single();

  if (entryError) throw dbError(entryError);

  if (lines.length > 0) {
    const { error: linesError } = await supabase
      .from("journal_entry_lines")
      .insert(
        lines.map((line, i) => ({
          ...line,
          journal_entry_id: journalEntry.id,
          sort_order: i,
        }))
      );

    if (linesError) throw dbError(linesError);
  }

  // 学習（簡易）: 摘要のある単純な1借1貸の手入力仕訳を ground truth として記録
  try {
    const desc = entry.description ?? null;
    const debits = lines.filter((l) => (l.debit_amount ?? 0) > 0);
    const credits = lines.filter((l) => (l.credit_amount ?? 0) > 0);
    if (desc && debits.length === 1 && credits.length === 1 && debits[0].account_id && credits[0].account_id) {
      await recordLearnedRule(entry.client_id, {
        keyword: desc,
        accountId: debits[0].account_id,
        counterAccountId: credits[0].account_id,
      });
    }
  } catch {
    // 学習失敗は本処理に影響させない
  }

  return journalEntry as JournalEntryRow;
}

export async function updateJournalEntry(
  id: string,
  entry: JournalEntryUpdate
) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("journal_entries")
    .update(entry)
    .eq("id", id)
    .select()
    .single();

  if (error) throw dbError(error);
  return data as JournalEntryRow;
}

/**
 * 既存仕訳の見出し（日付・摘要）と明細（科目・借方・貸方・補助科目・税区分）を丸ごと更新する。
 * AI生成や取込で作られた仕訳、帳簿閲覧の元帳から開いた仕訳を後から編集するために使う。
 * - 所有権チェック（resolveClientIdForRecord）とロック会計年度チェックを行う。
 * - 編集＝人手で確認したとみなし、needs_review は既定で解除する。
 * - 明細は作り直すので、補助科目・税区分・部門も渡された内容で保存する
 *   （以前は科目と金額しか引き継がず、編集すると税区分が消えていた）。
 */
export async function updateJournalEntryWithLines(
  id: string,
  /** status: "confirmed" を渡すと、下書きの仕訳を「確認済」にする（人が中身を見て「登録する」を押した） */
  header: { entry_date: string; description: string | null; needs_review?: boolean; status?: "confirmed" },
  lines: {
    account_id: string;
    debit_amount: number;
    credit_amount: number;
    sub_account_id?: string | null;
    tax_category?: string | null;
    department_id?: string | null;
    /** 仕入の用途区分（個別対応方式）。省略したら今の行の値を引き継ぐ */
    purchase_use?: "taxable" | "non_taxable" | "common" | null;
    /** 売上の事業区分（簡易課税、1〜6）。省略したら今の行の値を引き継ぐ */
    business_type?: number | null;
    /** 交際費の区分・参加人数・相手（src/lib/entertainment.ts）。省略したら今の行の値を引き継ぐ */
    entertainment_kind?: JournalLineInsert["entertainment_kind"];
    attendees?: number | null;
    attendee_note?: string | null;
  }[]
): Promise<void> {
  const clientId = await resolveClientIdForRecord("journal_entries", id);
  const admin = createAdminSupabaseClient();
  await assertNotInLockedFiscalYear(admin, [id]);

  // 補助科目は、その行の科目・この顧問先のものに限る。
  // 明細は削除→再作成なので、作り直しで失敗しないよう削除の前に確かめる
  const subIds = [...new Set(lines.map((l) => l.sub_account_id).filter(Boolean))] as string[];
  if (subIds.length) {
    const { data: subs } = await admin.from("sub_accounts").select("id, account_id, client_id").in("id", subIds);
    const subById = new Map((subs ?? []).map((s) => [s.id as string, s]));
    for (const l of lines) {
      if (!l.sub_account_id) continue;
      const s = subById.get(l.sub_account_id);
      if (!s || s.client_id !== clientId || s.account_id !== l.account_id) {
        throw new Error("補助科目が勘定科目と合っていません。科目を変えたときは補助科目を選び直してください");
      }
    }
  }

  // 税区分は収益・費用の行にだけ付ける（資産・負債の行に付けると消費税を多重に数える）。
  // 例外は仮払消費税の行の輸入の消費税（税関に納めた額）
  const accountIds = [...new Set(lines.map((l) => l.account_id).filter(Boolean))];
  const { data: accts } = await admin
    .from("accounts")
    .select("id, name, account_categories:category_id ( type )")
    .in("id", accountIds.length ? accountIds : ["00000000-0000-0000-0000-000000000000"]);
  type Acct = { id: string; name: string; account_categories: { type: string } | null };
  const acctRows = (accts ?? []) as unknown as Acct[];
  const typeOf = new Map(acctRows.map((a) => [a.id, a.account_categories?.type ?? ""]));
  const nameOf = new Map(acctRows.map((a) => [a.id, a.name]));

  // 明細は削除→再作成なので、画面から渡されない欄（用途区分・事業区分）は今の行から引き継ぐ。
  // 同じ位置で同じ科目の行、無ければ同じ科目の最初の行の値を使う
  const { data: oldLines } = await admin
    .from("journal_entry_lines")
    .select("account_id, purchase_use, business_type, entertainment_kind, attendees, attendee_note, sort_order")
    .eq("journal_entry_id", id)
    .order("sort_order");
  type Old = {
    account_id: string;
    purchase_use: "taxable" | "non_taxable" | "common" | null;
    business_type: number | null;
    entertainment_kind: JournalLineInsert["entertainment_kind"];
    attendees: number | null;
    attendee_note: string | null;
  };
  const olds = (oldLines ?? []) as Old[];
  const inherit = (l: (typeof lines)[number], i: number): Old | undefined =>
    (olds[i]?.account_id === l.account_id ? olds[i] : undefined) ?? olds.find((o) => o.account_id === l.account_id);

  const cleaned = lines
    .map((l, i) => {
      const type = typeOf.get(l.account_id);
      const prev = inherit(l, i);
      const raw = sanitizeTaxCategory(l.tax_category);
      const code = raw && taxCategoryAllowed(type ?? "", nameOf.get(l.account_id), raw) ? raw : null;
      return {
        account_id: l.account_id,
        debit_amount: Math.round(Number(l.debit_amount) || 0),
        credit_amount: Math.round(Number(l.credit_amount) || 0),
        sub_account_id: l.sub_account_id || null,
        department_id: l.department_id || null,
        tax_category: code,
        tax_rate: code ? taxCategoryInfo(code)?.rate ?? null : null,
        purchase_use:
          type === "expenses" || (code && taxCategoryInfo(code)?.importTax)
            ? l.purchase_use !== undefined
              ? l.purchase_use
              : prev?.purchase_use ?? null
            : null,
        business_type:
          type === "revenue" ? (l.business_type !== undefined ? l.business_type : prev?.business_type ?? null) : null,
        // 交際費の区分・人数は費用の行にだけ残す
        entertainment_kind:
          type === "expenses" ? (l.entertainment_kind !== undefined ? l.entertainment_kind : prev?.entertainment_kind ?? null) : null,
        attendees: type === "expenses" ? (l.attendees !== undefined ? l.attendees : prev?.attendees ?? null) : null,
        attendee_note: type === "expenses" ? (l.attendee_note !== undefined ? l.attendee_note : prev?.attendee_note ?? null) : null,
      };
    })
    .filter((l) => l.account_id && (l.debit_amount > 0 || l.credit_amount > 0));

  if (cleaned.length === 0) throw new Error("仕訳明細を入力してください");
  const totalD = cleaned.reduce((s, l) => s + l.debit_amount, 0);
  const totalC = cleaned.reduce((s, l) => s + l.credit_amount, 0);
  if (totalD <= 0 || totalD !== totalC) {
    throw new Error(`貸借が一致していません（借方 ${totalD} / 貸方 ${totalC}）`);
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(header.entry_date)) {
    throw new Error("日付の形式が不正です");
  }

  const { error: hErr } = await admin
    .from("journal_entries")
    .update({
      entry_date: header.entry_date,
      description: header.description?.trim() || null,
      needs_review: header.needs_review ?? false,
      ...(header.status ? { status: header.status } : {}),
    })
    .eq("id", id);
  if (hErr) throw dbError(hErr);

  // 明細を入れ替え（削除→再作成）
  const { error: delErr } = await admin
    .from("journal_entry_lines")
    .delete()
    .eq("journal_entry_id", id);
  if (delErr) throw dbError(delErr);

  const { error: insErr } = await admin.from("journal_entry_lines").insert(
    cleaned.map((l, i) => ({
      journal_entry_id: id,
      ...l,
      sort_order: i,
    }))
  );
  if (insErr) throw dbError(insErr);
}

/**
 * 下書きの仕訳を「確認済」にする（中身は変えない）。
 * AI・定期仕訳などが自動で作った仕訳を、人が見て「これでよい」としたときに使う。
 * 書き込みの権限はデータベース（RLS）でも確かめる。締めた会計年度の仕訳は変えられない。
 */
export async function confirmJournalEntry(id: string): Promise<void> {
  await resolveClientIdForRecord("journal_entries", id);
  const admin = createAdminSupabaseClient();
  await assertNotInLockedFiscalYear(admin, [id]);
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("journal_entries")
    .update({ status: "confirmed", needs_review: false })
    .eq("id", id)
    .select("id");
  if (error) throw dbError(error);
  if (!data || data.length === 0) throw new Error("この操作をする権限がありません（閲覧専用のアカウントでは、入力・変更・削除はできません）");
}

export async function deleteJournalEntry(id: string) {
  // 紐づく証憑も連動削除＋会計年度ロックチェックのため、まとめ削除に委譲
  await deleteJournalEntries([id]);
}

/**
 * 複数の仕訳を一括削除（明細→仕訳の順、レシートステータスもリセット）
 */
export async function deleteJournalEntries(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await assertRecordsAccess("journal_entries", ids);
  const admin = createAdminSupabaseClient();

  // 会計年度ロックチェック（admin clientはRLSバイパスするため）
  await assertNotInLockedFiscalYear(admin, ids);

  // 紐づくレシートIDを取得
  const { data: entries } = await admin
    .from("journal_entries")
    .select("id, receipt_id, source")
    .in("id", ids);

  // 消す仕訳と突き合わせていた相手（請求書・明細）は、先に元に戻す
  await releaseSettlements(admin, ids);

  // 明細から作った仕訳に領収書を突き合わせてあるときは、領収書は残して「未仕訳」に戻す
  const isStatement = (e: { source: string }) => e.source === "bank" || e.source === "card";
  const keptReceipts = (entries ?? []).filter(isStatement).map((e) => e.receipt_id).filter((rid): rid is string => !!rid);
  if (keptReceipts.length > 0) await admin.from("receipts").update({ status: "reviewed" }).in("id", keptReceipts);
  const receiptIds = (entries ?? [])
    .filter((e) => !isStatement(e))
    .map((e) => e.receipt_id)
    .filter((rid): rid is string => !!rid);

  // 紐づく請求書を取得（仕訳削除で journal_entry_id が SET NULL になる前に収集）
  const { data: linkedInvoices } = await admin
    .from("invoices")
    .select("id")
    .in("journal_entry_id", ids);
  const invoiceIds = (linkedInvoices ?? []).map((i) => i.id);

  // 紐づく請求書を先に削除（invoice_items はカスケード／請求書→仕訳の連動）
  if (invoiceIds.length > 0) {
    await admin.from("invoices").delete().in("id", invoiceIds);
  }

  // 通帳・カード明細の行から作った仕訳なら、行を「未仕訳」に戻す（戻さないと、仕訳が無いのに仕訳済のまま残る）。
  // 人が消したものなので、自動ではもう作らない（選んで「仕訳にする」を押せば作れる）
  const { data: stmtLines } = await admin.from("statement_lines").select("id, receipt_id, raw_data").in("journal_entry_id", ids);
  for (const l of stmtLines ?? []) {
    await admin
      .from("statement_lines")
      .update({
        status: "pending",
        journal_entry_id: null,
        raw_data: { ...((l.raw_data as Record<string, unknown> | null) ?? {}), auto_note: "作った仕訳が削除されました" } as Json,
      })
      .eq("id", l.id);
  }
  const stmtReceipts = [...new Set((stmtLines ?? []).map((l) => l.receipt_id as string))];
  if (stmtReceipts.length) await admin.from("receipts").update({ status: "reviewed" }).in("id", stmtReceipts);

  // 明細を先に削除（FK制約）
  await admin
    .from("journal_entry_lines")
    .delete()
    .in("journal_entry_id", ids);

  // 仕訳を削除
  await admin
    .from("journal_entries")
    .delete()
    .in("id", ids);

  // 紐づく証憑（領収書）も削除（仕訳→証憑の連動）。
  // 仕訳は上で削除済みのため、deleteReceipts 内の仕訳削除は実質no-opで再帰しない。
  if (receiptIds.length > 0) {
    const { deleteReceipts } = await import("./receipts");
    await deleteReceipts(receiptIds);
  }
}

/** 取り込む仕訳1本（他ソフトの表から、伝票番号などでまとめたもの） */
export type JournalImportVoucher = {
  date: string;
  description?: string | null;
  lines: {
    accountCode: string;
    debit: number;
    credit: number;
    taxCategory?: string | null;
    /** 補助科目（その会社の、その科目の補助科目だけ受け付ける） */
    subAccountId?: string | null;
  }[];
  /** 表の中の行番号（1始まり・見出しの行を含む）。エラーの知らせに使う */
  sourceRows?: number[];
  /** 通帳・カード明細のPDFから読んだ行（statement_lines）。仕訳を作ったら行を仕訳済みにしてつなぐ */
  statementLineId?: string | null;
  /** カードの利用明細の行なら、その利用の金額と向き（out=利用、in=返金）。カード取引の画面にも載せるのに使う */
  cardUse?: { amount: number; direction: "in" | "out"; description: string } | null;
  /** 明細に書いてあるとおりの文字（摘要をAIが言い換えたとき）。請求書・領収書との突き合わせで、相手の名前を見るのに使う */
  statementText?: string | null;
  /** AIが自動で登録するとき: 用途などを利用者に確かめる仕訳（下書き・要確認で作り、確かめるまで試算表に入れない） */
  needsReview?: boolean;
};

export type JournalImportResult = {
  created: number;
  errors: { row: number; message: string }[];
  /** 作った仕訳（渡した vouchers の何番目か・仕訳の id） */
  entries: { index: number; id: string }[];
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeDate(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  if (DATE_RE.test(s)) return s;
  const slash = s.match(/^(\d{4})[\/.](\d{1,2})[\/.](\d{1,2})$/);
  if (slash) {
    const [, y, m, d] = slash;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }
  return null;
}

/**
 * CSV/Excel から仕訳を一括インポート。
 * 1本の仕訳に何行でも入れられる（他ソフトの書き出しは、1本が伝票番号の同じ何行かに分かれている）。
 * 仕訳ごとに確かめる: 日付・その会社の科目・金額は正の整数・借方と貸方の合計が同じ・締めた年度に入らない。
 * 税区分は表のものを使い、その科目で選べない区分なら捨てる。表に無ければ科目の初期値（手入力と同じ）。
 */
export async function importJournalEntries(
  clientId: string,
  vouchers: JournalImportVoucher[],
  /**
   * source: 仕訳の出どころ。通帳の明細から作った仕訳は "bank"、カードの明細は "card"（どちらも摘要と科目を学習する）。
   * cardAccountId: カードの明細のとき、どのカードか。渡すと、登録した行をカード取引の画面にも「仕訳済」で載せる
   * （AIの取込箱から入れたカード明細も、カード取引の画面で見られるようにするため）
   * auto: AIが人の確認なしで登録するとき。人が確かめた正解ではないので、摘要と科目の学習はしない
   */
  options: { source?: "import" | "bank" | "card"; cardAccountId?: string | null; auto?: boolean } = {}
): Promise<JournalImportResult> {
  const source = options.source ?? "import";
  if (options.cardAccountId) {
    const { data: card } = await (await createServerSupabaseClient())
      .from("card_accounts")
      .select("id")
      .eq("id", options.cardAccountId)
      .eq("client_id", clientId)
      .maybeSingle();
    if (!card) throw new Error("選んだカードが見つかりません");
  }
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error("認証が必要です");
  await assertClientAccess(clientId);

  // 勘定科目（その会社の科目と共通の科目。候補を作るときと同じ範囲）
  const { data: accounts, error: accErr } = await supabase
    .from("accounts")
    .select("id, code, name, client_id, account_categories(type)")
    .or(`client_id.eq.${clientId},client_id.is.null`);
  if (accErr) throw dbError(accErr);

  const byCode = new Map<string, { id: string; name: string; type: string }>();
  for (const a of accounts ?? []) {
    if (!a.code) continue;
    const code = String(a.code).trim();
    const type = (a.account_categories as unknown as { type: string } | null)?.type ?? "";
    // 同じコードがあれば、その会社の科目を先に使う（共通の科目は client_id が無い）
    if (!byCode.has(code) || a.client_id) byCode.set(code, { id: a.id, name: a.name, type });
  }

  // 補助科目（この会社のもの。どの科目の補助科目か）
  const { data: subAccounts } = await supabase.from("sub_accounts").select("id, account_id").eq("client_id", clientId);
  const subAccountOf = new Map((subAccounts ?? []).map((sa) => [sa.id, sa.account_id]));

  // 締めた（ロック済みの）年度
  const { data: lockedYears } = await supabase
    .from("fiscal_years")
    .select("start_date, end_date")
    .eq("client_id", clientId)
    .eq("status", "locked");

  const errors: { row: number; message: string }[] = [];
  const entries: JournalImportResult["entries"] = [];
  let created = 0;

  for (let i = 0; i < vouchers.length; i++) {
    const v = vouchers[i];
    const lineNo = v.sourceRows?.[0] ?? i + 2;
    const fail = (message: string) => errors.push({ row: lineNo, message });

    const date = normalizeDate(v.date ?? "");
    if (!date) { fail(`日付が不正です: "${v.date}"`); continue; }
    if ((lockedYears ?? []).some((y) => y.start_date <= date && date <= y.end_date)) {
      fail(`${date} は締めた（ロック済みの）会計年度に入るため登録できません`);
      continue;
    }

    const rows: Omit<JournalLineInsert, "journal_entry_id">[] = [];
    let bad: string | null = null;
    for (const l of v.lines ?? []) {
      const acc = byCode.get(String(l.accountCode ?? "").trim());
      if (!acc) { bad = `勘定科目コードが見つかりません: "${l.accountCode}"`; break; }
      const debit = Math.round(Number(l.debit) || 0);
      const credit = Math.round(Number(l.credit) || 0);
      if (debit < 0 || credit < 0 || (debit > 0) === (credit > 0)) { bad = `金額が不正です（${acc.name}）`; break; }
      const fromFile = sanitizeTaxCategory(l.taxCategory);
      const tax = fromFile && taxCategoryAllowed(acc.type, acc.name, fromFile) ? fromFile : defaultTaxCategory(acc.type, acc.name);
      if (l.subAccountId && subAccountOf.get(l.subAccountId) !== acc.id) { bad = `補助科目が ${acc.name} のものではありません`; break; }
      rows.push({
        account_id: acc.id,
        debit_amount: debit,
        credit_amount: credit,
        tax_category: tax,
        tax_rate: tax ? taxCategoryInfo(tax)?.rate ?? null : null,
        sub_account_id: l.subAccountId ?? null,
        sort_order: rows.length,
      });
    }
    if (bad) { fail(bad); continue; }
    const debitTotal = rows.reduce((s, r) => s + (r.debit_amount ?? 0), 0);
    const creditTotal = rows.reduce((s, r) => s + (r.credit_amount ?? 0), 0);
    if (!rows.some((r) => (r.debit_amount ?? 0) > 0) || !rows.some((r) => (r.credit_amount ?? 0) > 0)) { fail("借方と貸方の両方の行が要ります"); continue; }
    if (debitTotal !== creditTotal) { fail(`借方の合計と貸方の合計が合いません（借方 ${debitTotal} / 貸方 ${creditTotal}）`); continue; }

    const { data: entry, error: entryErr } = await supabase
      .from("journal_entries")
      .insert({
        client_id: clientId,
        entry_date: date,
        description: v.description?.trim() || null,
        // 人が表で中身を確かめて「登録」を押したものか、AIが自信をもって作ったものなので確認済にする。
        // AIが迷ったものだけ、下書き・要確認で作る
        status: v.needsReview ? "draft" : "confirmed",
        needs_review: v.needsReview === true,
        ...(options.auto || v.statementText
          ? { metadata: { ...(options.auto ? { auto_registered: true } : {}), ...(v.statementText ? { statement_text: v.statementText.slice(0, 200) } : {}) } }
          : {}),
        source,
        created_by: user.id,
      })
      .select("id")
      .single();
    if (entryErr || !entry) { fail(`仕訳作成エラー: ${entryErr?.message ?? "unknown"}`); continue; }

    const { error: linesErr } = await supabase
      .from("journal_entry_lines")
      .insert(rows.map((r) => ({ ...r, journal_entry_id: entry.id })));
    if (linesErr) {
      // ロールバック: 作成済みエントリを削除
      await supabase.from("journal_entries").delete().eq("id", entry.id);
      fail(`仕訳明細作成エラー: ${linesErr.message}`);
      continue;
    }

    // 通帳・カード明細のPDFから読んだ行なら、その行を仕訳済みにして仕訳とつなぐ（この顧問先の行だけ）
    if (v.statementLineId) {
      await supabase
        .from("statement_lines")
        .update({ status: "journalized", journal_entry_id: entry.id })
        .eq("id", v.statementLineId)
        .eq("client_id", clientId)
        .eq("status", "pending");
    }

    // カードの明細なら、カード取引の画面にも「仕訳済」で載せる（どのカードの利用か分かるように）
    if (options.cardAccountId && v.cardUse && v.cardUse.amount > 0) {
      const { error: cardErr } = await supabase.from("card_transactions").insert({
        card_account_id: options.cardAccountId,
        transaction_date: date,
        description: v.cardUse.description || v.description?.trim() || "（摘要なし）",
        amount: Math.round(v.cardUse.amount),
        transaction_type: v.cardUse.direction === "in" ? "refund" : "charge",
        journal_entry_id: entry.id,
        match_status: "matched",
      });
      if (cardErr) console.error("[import] カード取引への記録に失敗:", cardErr.message);
    }

    // 学習: 通帳・カードの摘要 → 科目（人が確かめて登録した行＝正解）。次の取込のヒントになる
    if (source === "bank" || source === "card") {
      // 科目と摘要から税区分を補う・直す（給与・社会保険料・利息など、はっきりした決まりのあるもの）
      await classifyEntryLines(supabase, [entry.id]).catch((e) => console.error("[import] 税区分の判別に失敗:", e));
      const firstDebit = rows.find((r) => (r.debit_amount ?? 0) > 0);
      const firstCredit = rows.find((r) => (r.credit_amount ?? 0) > 0);
      if (firstDebit && firstCredit && !options.auto) {
        await recordLearnedRule(clientId, {
          keyword: v.description ?? null,
          accountId: firstDebit.account_id,
          counterAccountId: firstCredit.account_id,
        });
      }
    }
    entries.push({ index: i, id: entry.id });
    created++;
  }

  return { created, errors, entries };
}

// 摘要の予測候補: 直近の仕訳から重複を除いた摘要リストを返す（新しい順）
export async function getDescriptionSuggestions(clientId: string, scanLimit = 400): Promise<string[]> {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("journal_entries")
    .select("description, entry_date")
    .eq("client_id", clientId)
    .not("description", "is", null)
    .order("entry_date", { ascending: false })
    .limit(scanLimit);

  if (error) throw dbError(error);

  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of data ?? []) {
    const d = ((r as { description?: string | null }).description ?? "").trim();
    if (!d || seen.has(d)) continue;
    seen.add(d);
    out.push(d);
  }
  return out;
}

export async function getRecentJournals(clientId: string, limit = 10) {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("journal_entries")
    .select(`
      *,
      journal_entry_lines (
        *,
        accounts:account_id ( id, code, name )
      )
    `)
    .eq("client_id", clientId)
    .order("entry_date", { ascending: false })
    .limit(limit);

  if (error) throw dbError(error);
  return data;
}
