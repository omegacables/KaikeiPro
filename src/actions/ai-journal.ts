"use server";

import { getGeminiModel, callGemini } from "@/lib/gemini";
import {
  createServerSupabaseClient,
  createAdminSupabaseClient,
} from "@/lib/supabase";
import { resolveClientIdForRecord } from "@/lib/authz";
import { lookupLearnedRules, recordLearnedRule } from "./learned-rules";
import { TAX_CATEGORY_LIST, sanitizeTaxCategory, alignTransitionTaxCategory } from "@/lib/tax-category";
import { classifyEntryLines } from "@/lib/tax-classify-db";
import { loadEntertainmentContext } from "@/lib/entertainment-db";
import { isEntertainmentAccount, isEntertainmentKind, perPersonLimit } from "@/lib/entertainment";
import { isUnpaidBill, unpaidBillRule } from "@/lib/unpaid-bill";
import { PAYMENT_WAIT_MESSAGE, waitsForStatement } from "@/lib/payment-method";
import { autoSettle } from "@/lib/settlement-store";
import { assignPartnerSubAccounts } from "@/lib/partner-sub-accounts";
import { findPayableAccountId } from "@/lib/card-payable";
import { autoJournalNeedsReview } from "@/lib/auto-journal-review";
import { AUTO_CONFIRM_CONFIDENCE, cleanQuestion, documentReviewReasons } from "@/lib/auto-approve";
import { addMissingWithholding, amountsMatchDocument, pickWithholdingAccount } from "@/lib/withholding";

/**
 * AIに渡す税区分の一覧。
 *
 * 以前は「purchase_10等」とだけ書いて自由に書かせていたため、
 * purchase_80_percent_deductible / non_taxable / なし / no_tax など
 * 13通りの表記が生まれ、集計側と一つも一致しなかった。
 * 選択肢をその場で示し、この中から選ばせる。
 */
const TAX_CATEGORY_PROMPT = TAX_CATEGORY_LIST.map(
  (c) => `   - ${c.code}: ${c.name}`
).join("\n");
import type { OcrResult, AiJournalSuggestion } from "@/types/index";

/**
 * OCR結果から仕訳を提案
 */
export async function generateJournalSuggestion(
  receiptId: string,
  memo?: string | null,
  /** suggestOnly: 案だけを返し、仕訳は作らない（明細の仕訳に書類の中身を使うとき） */
  opts: { suggestOnly?: boolean } = {}
): Promise<AiJournalSuggestion> {
  console.log(`[ai-journal] generateJournalSuggestion開始: ${receiptId}, memo=${memo ? "あり" : "なし"}`);
  // 所有権チェック（IDOR対策）: 呼び出し者がこの証憑にアクセスできることを確認（下は admin client で読むため）
  await resolveClientIdForRecord("receipts", receiptId);
  const supabase = createAdminSupabaseClient();

  // 1. レシート取得
  const { data: receipt, error } = await supabase
    .from("receipts")
    .select("*")
    .eq("id", receiptId)
    .single();

  if (error || !receipt) throw new Error("領収書が見つかりません");

  const ocrResult = receipt.ocr_result as OcrResult | null;
  if (!ocrResult) {
    throw new Error("OCR結果がありません。先にOCRを実行してください。");
  }

  // 支払方法が分からない書類は、何で払ったかを決めつけず、明細が届くまで仕訳を作らない
  if (!opts.suggestOnly && waitsForStatement({ ...ocrResult, direction: receipt.direction, document_type: receipt.document_type ?? ocrResult.document_type, payment_method: receipt.payment_method })) {
    if (!(await existingJournalForReceipt(supabase, receiptId))) {
      await supabase
        .from("receipts")
        .update({ ocr_result: { ...ocrResult, payment_wait: true, journal_pending: undefined } as unknown as import("@/types/database").Json })
        .eq("id", receiptId);
    }
    throw new Error(PAYMENT_WAIT_MESSAGE);
  }

  // 2. クライアントの勘定科目一覧取得
  const { data: accounts } = await supabase
    .from("accounts")
    .select("id, code, name, account_categories(type, name)")
    .or(`client_id.eq.${receipt.client_id},client_id.is.null`)
    .eq("is_active", true)
    .order("code");

  const accountList = (accounts ?? [])
    .map(
      (a: Record<string, unknown>) =>
        `${a.code} ${a.name} (${(a.account_categories as Record<string, unknown>)?.name ?? ""})`
    )
    .join("\n");

  const accountNameById = new Map(
    (accounts ?? []).map((a: Record<string, unknown>) => [a.id as string, a.name as string])
  );

  // 3. 仕訳用金額（円ベース）を決定
  const isForex = ocrResult.currency && ocrResult.currency !== "JPY";
  const jpyTotal = isForex
    ? ocrResult.amount_jpy ?? ocrResult.amount_total
    : ocrResult.amount_total;
  const jpyTaxExcluded = isForex
    ? ocrResult.amount_tax_excluded // OCRで既に換算済み
    : ocrResult.amount_tax_excluded;
  const jpyTax = isForex
    ? ocrResult.tax_amount
    : ocrResult.tax_amount;

  // 4. Gemini APIで仕訳提案生成
  const forexNote = isForex
    ? `\n- 原通貨: ${ocrResult.currency} ${ocrResult.original_amount}\n- 適用レート: 1 ${ocrResult.currency} = ${ocrResult.exchange_rate} JPY\n- ※以下の金額は全て円換算後の値です`
    : "";

  // 証憑の区分（発行=自社の売上側 / 受領=経費・仕入側）で仕訳の方向を切り替える
  const direction =
    ((receipt as { direction?: "issued" | "received" }).direction) ?? "received";
  const isIssued = direction === "issued";

  // 学習ルール（取引先→科目）をヒントとしてプロンプトに注入
  const learnedRules = await lookupLearnedRules(receipt.client_id, {
    vendor: ocrResult.vendor_name,
    direction,
  });
  const learnedHint = learnedRules.length
    ? `\n\n## 過去の仕訳学習（参考。取引先が一致する場合は優先的に採用）\n` +
      learnedRules
        .map((r) => {
          const acc = accountNameById.get(r.accountId) ?? "";
          const cnt = r.counterAccountId ? accountNameById.get(r.counterAccountId) ?? "" : "";
          return `- 「${r.vendorName ?? r.keyword ?? ""}」→ 主科目: ${acc}${cnt ? ` / 相手科目: ${cnt}` : ""}${r.taxCategory ? ` (税区分: ${r.taxCategory})` : ""}（過去${r.usageCount}回確定）`;
        })
        .join("\n")
    : "";

  // 交際費の決まり（業種・1人当たりの基準額・この会社の決まり）。src/lib/entertainment.ts
  const ent = await loadEntertainmentContext(supabase, receipt.client_id, ocrResult.date ?? new Date().toISOString().slice(0, 10));
  const sb = ocrResult.sales_breakdown;
  const extraOcr = [
    ocrResult.guest_count ? `\n- 人数（レシートの印字）: ${ocrResult.guest_count}名` : "",
    ocrResult.withholding_tax ? `\n- 源泉徴収税額: ${ocrResult.withholding_tax}円` : "",
    ocrResult.payment_due_date ? `\n- 支払期限: ${ocrResult.payment_due_date}` : "",
    ocrResult.sales_report && sb
      ? `\n- 売上日報（税込）: 現金 ${sb.cash ?? 0} / クレジット ${sb.card ?? 0} / 電子マネー・QR ${sb.e_money ?? 0} / 売掛・その他 ${sb.other ?? 0}（税率10% ${sb.rate10 ?? 0}・軽減8% ${sb.rate8 ?? 0}）`
      : "",
    memo ? `\n- 利用者のメモ: ${memo}` : "",
  ].join("");

  // 経過措置の割合は取引の日で決まる（2026-10-01 から 70%）。その日の区分を名指しして、AIに選ばせない
  const transitionCode10 = alignTransitionTaxCategory("purchase_10_trans_80", ocrResult.date);
  const transitionHint = ocrResult.date
    ? `（この取引の日付 ${ocrResult.date} では、10% は ${transitionCode10}、軽減8% は ${alignTransitionTaxCategory("purchase_08_trans_80", ocrResult.date)}。ほかの割合の経過措置の区分は使わない）`
    : "";

  const ocrSection = `## OCR結果
- 日付: ${ocrResult.date ?? "不明"}
- ${isIssued ? "宛先（売上先）" : "取引先（支払先）"}: ${ocrResult.vendor_name ?? "不明"}
- 合計金額（税込・円）: ${jpyTotal ?? "不明"}
- 税抜金額（円）: ${jpyTaxExcluded ?? "不明"}
- 消費税額（円）: ${jpyTax ?? "不明"}
- 税率: ${ocrResult.tax_rate != null ? `${ocrResult.tax_rate * 100}%` : "不明"}
- 品目: ${ocrResult.items?.join(", ") ?? "不明"}
- インボイス番号: ${ocrResult.invoice_number ?? "なし"}
- ${isIssued ? "入金方法" : "支払方法"}: ${receipt.payment_method ?? "不明"}${forexNote}${extraOcr}${learnedHint}`;

  // 受領した書類の貸方（払ったお金の出どころ）。支払期限のある請求書は、まだ払っていない
  const unpaidBill = isUnpaidBill({ ...ocrResult, document_type: receipt.document_type ?? ocrResult.document_type, payment_method: receipt.payment_method });
  const settlementRule = unpaidBill
    ? unpaidBillRule(ocrResult.payment_due_date)
    : `支払方法に応じた貸方科目を選択:
   - cash → 現金
   - card → 未払金
   - bank_transfer → 普通預金
   - e_money → 未払金`;

  // 受領（経費・仕入側）の仕訳プロンプト
  const receivedPrompt = `あなたは日本の会計仕訳の専門家です。これは「取引先から受領した」証憑です。経費・仕入として仕訳を提案してください。

${ocrSection}

## 利用可能な勘定科目
${accountList}

## ルール
1. 借方・貸方は必ず均衡させること（合計が一致）
2. 消費税がある場合は「仮払消費税」科目で税額を分離
3. ${settlementRule}
4. 品目・取引先から適切な費用科目を推定:
   - 文房具・事務用品 → 消耗品費
   - タクシー・交通費 → 旅費交通費
   - 携帯・インターネット → 通信費
   - 飲食（打合せ）→ 会議費
   - 飲食（接待）→ 接待交際費
   - 書籍・新聞 → 新聞図書費
   - コンビニ(消耗品) → 消耗品費
   - 電気・ガス・水道 → 水道光熱費
   - 家賃 → 地代家賃
   - 交際費・会議費・福利厚生費などの判断は、下の「この会社の交際費の決まり」を優先すること
4-2. 飲食・贈答の行には entertainment_kind と attendees を付ける:
   - 取引先などとの飲食で、人数が分かり 1人当たりの額（費用の行の額 ÷ 人数）が基準額以下 → 科目は「${ent.settings.underLimitAccount}」、entertainment_kind="dining_under_limit"、attendees=人数
   - 合計が基準額以下の飲食（喫茶店・ランチなど）は、何人でも1人当たりが基準額以下なので人数を聞かない → 科目は「${ent.settings.underLimitAccount}」、entertainment_kind="dining_under_limit"、attendees=null、question=null
   - 取引先などとの飲食で基準額を超える、または人数が分からない → 接待交際費、entertainment_kind="dining"、attendees=人数（不明なら null）。人数が分からないときは question で「どなたと何人か」を聞く
   - 社内の人だけの飲食は基準額以下でも除けない（全員参加なら福利厚生費・一部なら接待交際費）。社内か取引先か分からなければ question で聞く
   - 贈答（お中元・お歳暮・手土産）→ gift、ゴルフ・旅行の招待 → golf、慶弔・見舞い → condolence、その他の交際費 → other
   - 飲食・交際費以外の行は entertainment_kind も attendees も null
4-3. 源泉徴収税額がある請求書（士業・デザイナー・講師など個人への報酬）:
   - 借方の科目は**報酬の中身**で選ぶ（科目一覧にあるもの）:
     税理士・弁護士・社労士など士業への報酬 → 支払報酬
     チラシ・広告・ホームページなど宣伝のためのデザイン・制作 → 広告宣伝費
     それ以外の仕事の外注 → 外注費（無ければ 支払報酬）
   - 借方の額は報酬（消費税はルール2のとおり仮払消費税に分ける）
   - 貸方 預り金（源泉所得税）（科目一覧に無ければ 預り金）に源泉徴収税額、残り（差引の支払額）をルール3の科目に
5. 摘要(description)には支払方法を括弧書きで末尾に付ける:
   - cash → （現金）
   - card → （カード）
   - e_money → （電子マネー）
   - bank_transfer → （振込）
   - 不明の場合は省略
6. tax_category は次の**一覧の中から必ず選ぶ**こと。一覧に無い語を作らないこと。
   判断できない場合は null にすること（推測で課税取引にしない）。
${TAX_CATEGORY_PROMPT}
   - tax_category を付けるのは**費用・収益の科目の行**と、**固定資産（建物・車両運搬具・器具備品・ソフトウェアなど）を買った借方の行**だけ。
     固定資産を買うのは課税仕入れなので、その行に仕入の税区分（purchase_10 など）を付ける。
     現金・預金・未払金・仮払消費税の行は必ず null にすること
     （同じ取引を何重にも数えることになるため）
   - tax_rate は小数で書くこと（10% は 0.1、8% は 0.08）
   - インボイス登録番号（T＋13桁）が無い課税仕入れは経過措置の区分を使う${transitionHint}
7. 外貨建て取引の場合:
   - 金額は全て円換算後の値を使用すること
   - 摘要に原通貨金額とレートを記載（例: 「$40.98 @150.32」）
   - 海外取引は消費税がかからないため、仮払消費税は計上しない
8. question（利用者への質問）は、利用者が知っている**事実**だけを聞く: 何に使ったか・誰と何人か・もう払ったか・支払方法・書類の読めない文字。
   利用者は経理を知らないので、科目・税区分・源泉徴収の要否など経理の判断は聞かない。書類から最も妥当なものに決めること。
   質問があると人の確認待ちになって止まるので、書類から常識で用途が分かるもの（文房具・交通費・切手・光熱費・カフェでの少額の飲食など）は聞かずに決め、null にする
   （「この科目で合っていますか？」のような質問はしない）。事実が分かっていて迷いが無ければ null

## この会社の交際費の決まり
${ent.prompt}

以下のJSON形式で回答してください:
{
  "description": "摘要（取引先名 + 内容の簡潔な説明 + 支払方法）例: 'Amazon 書籍購入（カード）'",
  "entry_date": "YYYY-MM-DD",
  "lines": [
    {
      "account_name": "勘定科目名",
      "account_code": "科目コード",
      "debit_amount": 数値,
      "credit_amount": 0,
      "tax_category": "一覧のコード または null",
      "tax_rate": 0.10,
      "entertainment_kind": "dining|dining_under_limit|gift|golf|condolence|other または null",
      "attendees": 人数またはnull
    }
  ],
  "confidence": 0.0-1.0,
  "reasoning": "この仕訳にした理由の簡潔な説明",
  "question": "判断に迷った点があれば、利用者への短い質問（敬語・1文）。迷いが無ければ null"
}

JSONのみ返してください。`;

  // 発行（自社の売上側）の仕訳プロンプト
  const issuedPrompt = `あなたは日本の会計仕訳の専門家です。これは「自社が発行した」領収書・証憑です。売上（収益）として仕訳を提案してください。

${ocrSection}

## 利用可能な勘定科目
${accountList}

## ルール
1. 借方・貸方は必ず均衡させること（合計が一致）
2. これは売上計上です。貸方に「売上高」、消費税がある場合は貸方に「仮受消費税」を計上すること（借方ではない）
3. 入金方法（payment_method）に応じた借方科目を選択:
   - cash → 現金
   - bank_transfer → 普通預金
   - card → 売掛金（後日入金のため）
   - e_money → 現金
   - 不明 → 売掛金
4. 摘要(description)には宛先（売上先）+ 内容 + 入金方法を記載:
   - cash → （現金）
   - bank_transfer → （振込）
   - card → （カード）
   - e_money → （電子マネー）
   - 不明の場合は省略
5. 外貨建て取引の場合:
   - 金額は全て円換算後の値を使用すること
   - 摘要に原通貨金額とレートを記載（例: 「$40.98 @150.32」）
   - 海外取引（輸出免税等）は消費税の扱いに注意し、不明な場合は仮受消費税を計上しない
6. 売上日報（レジ締め・Zレポート）の場合:
   - 借方は入金の方法ごとに分ける（現金 → 現金、クレジット・電子マネー・QR → 売掛金、売掛・その他 → 売掛金）
   - 貸方の売上高は税率ごとに行を分け、10%は sales_10、軽減8%は sales_08_reduced。仮受消費税はそれぞれの税率で分ける
   - 摘要は「○月○日 売上（レジ締め）」の形

以下のJSON形式で回答してください:
{
  "description": "摘要（宛先 + 内容の簡潔な説明 + 入金方法）例: '株式会社A 商品売上（振込）'",
  "entry_date": "YYYY-MM-DD",
  "lines": [
    {
      "account_name": "勘定科目名",
      "account_code": "科目コード",
      "debit_amount": 数値,
      "credit_amount": 0,
      "tax_category": "一覧のコード または null",
      "tax_rate": 0.10
    }
  ],
  "confidence": 0.0-1.0,
  "reasoning": "この仕訳にした理由の簡潔な説明",
  "question": "判断に迷った点があれば、利用者への短い質問（敬語・1文）。迷いが無ければ null"
}

JSONのみ返してください。`;

  const prompt = isIssued ? issuedPrompt : receivedPrompt;

  const model = getGeminiModel("text");
  const result = await callGemini(() => model.generateContent(prompt));
  const responseText = result.response.text();

  const jsonMatch = responseText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("仕訳提案のJSON解析に失敗しました");

  const suggestion = JSON.parse(jsonMatch[0]) as AiJournalSuggestion;
  suggestion.question = cleanQuestion(suggestion.question);

  // 経過措置の区分の割合を、取引の日に合わせる（AIが古い割合を選んでも、日付で決まる割合に直す）
  if (Array.isArray(suggestion.lines)) {
    const txDate = suggestion.entry_date ?? ocrResult.date;
    for (const line of suggestion.lines) line.tax_category = alignTransitionTaxCategory(line.tax_category, txDate);
  }

  // 請求書に源泉徴収税額が書いてあるのに預り金の行が無ければ、差し引いた形に直す（書類に書いてある事実なので聞かない）
  if (!isIssued && ocrResult.withholding_tax && Array.isArray(suggestion.lines)) {
    const whAccount = pickWithholdingAccount((accounts ?? []) as { name: string }[]);
    const fixed = whAccount
      ? addMissingWithholding(suggestion.lines, ocrResult.withholding_tax, jpyTotal, whAccount.name)
      : null;
    if (fixed) suggestion.lines = fixed;
  }

  // 4. レシートに保存
  // 「仕訳をまだ作っていない」印（読み取りと分けて作るとき）は、提案ができたここで消す
  await supabase
    .from("receipts")
    .update({
      ai_journal_suggestion:
        suggestion as unknown as import("@/types/database").Json,
      ...(ocrResult.journal_pending
        ? { ocr_result: { ...ocrResult, journal_pending: undefined } as unknown as import("@/types/database").Json }
        : {}),
    })
    .eq("id", receiptId);

  // 5. AI提案を自動で仕訳帳に記録
  if (opts.suggestOnly) return suggestion;
  await autoCreateJournalFromSuggestion(receiptId, receipt, suggestion, accounts ?? [], memo, perPersonLimit(suggestion.entry_date ?? ocrResult.date ?? new Date().toISOString().slice(0, 10), ent.settings));

  return suggestion;
}

/**
 * この証憑から作った仕訳がもうあれば、その id（無ければ null）。
 * 1枚の証憑から作る仕訳は1本。「仕訳済を解除」→ 読み取り直し（再OCR）や「仕訳を作成」を押しても、
 * 2本目を作らないために使う。仕訳を直すときは、仕訳帳の「修正する」から直す。
 */
async function existingJournalForReceipt(
  db: Pick<ReturnType<typeof createAdminSupabaseClient>, "from">,
  receiptId: string
): Promise<string | null> {
  const { data } = await db.from("journal_entries").select("id").eq("receipt_id", receiptId).limit(1).maybeSingle();
  return (data as { id: string } | null)?.id ?? null;
}

/**
 * AI提案から仕訳エントリーを自動作成（fire-and-forget用、admin権限）
 */
async function autoCreateJournalFromSuggestion(
  receiptId: string,
  receipt: { client_id: string; uploaded_by: string; ocr_result?: unknown },
  suggestion: AiJournalSuggestion,
  accounts: { id: string; name: string; code: string }[],
  memo: string | null | undefined,
  /** 飲食の1人当たりの基準額（この会社の設定か、法律の額） */
  diningLimit: number
): Promise<void> {
  console.log(`[ai-journal] autoCreateJournal開始: ${receiptId}, 科目数=${accounts.length}`);
  const admin = createAdminSupabaseClient();

  // 読み取り直し（再OCR）など、この証憑の仕訳がもうあるときは作らない。仕訳はあるので仕訳済に戻す
  const existing = await existingJournalForReceipt(admin, receiptId);
  if (existing) {
    await admin.from("receipts").update({ status: "journalized" as const }).eq("id", receiptId);
    console.log(`[ai-journal] 仕訳がすでにあるため作らない: receipt=${receiptId}, journal=${existing}`);
    return;
  }

  // 科目名 → 科目ID を解決
  const accountMap = new Map(
    accounts.map((a: { name: string; id: string }) => [a.name, a.id])
  );

  // 未対応の科目があればエラー
  const missingAccounts = suggestion.lines
    .filter((line) => !accountMap.has(line.account_name))
    .map((line) => line.account_name);

  if (missingAccounts.length > 0) {
    const msg = `勘定科目「${missingAccounts.join("、")}」が見つかりません。手動で仕訳を作成してください。`;
    console.error(`[ai-journal] ${msg} (receipt: ${receiptId})`);
    throw new Error(msg);
  }

  // 自動記帳の信頼性チェック: 信頼度が低い／貸借不一致／OCR合計と金額が不整合な場合や、
  // 書類そのものがあやしい（ぼやけ・手書き・重複・枚数が合わない）場合は「要確認(needs_review)」を立て、
  // 人手レビューへ回す（プロンプトインジェクション等で不正な仕訳がノーチェックで計上されるのを防ぐ）。
  // どれにも当たらなければ、人の確認なしで確認済にする（決まりは src/lib/auto-approve.ts）
  const ocr = (receipt.ocr_result ?? null) as OcrResult | null;
  const totalDebit = suggestion.lines.reduce((s, l) => s + (l.debit_amount || 0), 0);
  const totalCredit = suggestion.lines.reduce((s, l) => s + (l.credit_amount || 0), 0);
  const balanced = totalDebit > 0 && Math.abs(totalDebit - totalCredit) < 1;
  const ocrTotal = ocr?.amount_jpy ?? ocr?.amount_total ?? null;
  // 源泉徴収のある請求書は「差引請求額＋源泉税＝借方合計」になるので、それも合っているとみなす
  const amountsReconcile = amountsMatchDocument(totalDebit, ocrTotal, ocr?.withholding_tax);
  // 交際費の飲食で人数が分からないもの、AIが質問を残したものも人手で確かめる
  // （合計が1人当たりの基準額以下なら、何人でも基準額以下なので聞かない）
  const smallDining = ocrTotal !== null && ocrTotal <= diningLimit && suggestion.lines.some((l) => /^dining/.test(l.entertainment_kind ?? ""));
  if (smallDining) suggestion.question = null;
  const entertainmentUnknown =
    !smallDining && suggestion.lines.some((l) => isEntertainmentAccount(l.account_name) && l.entertainment_kind === "dining" && !l.attendees);
  const reviewReasons: string[] = [
    ...documentReviewReasons(ocr),
    ...(suggestion.confidence >= AUTO_CONFIRM_CONFIDENCE ? [] : ["confidence"]),
    ...(balanced ? [] : ["balance"]),
    ...(amountsReconcile ? [] : ["amount"]),
    ...(entertainmentUnknown ? ["entertainment"] : []),
    ...(suggestion.question ? ["question"] : []),
  ];
  const needsReview = reviewReasons.length > 0;

  // 仕訳エントリー作成
  const { data: entry, error: entryError } = await admin
    .from("journal_entries")
    .insert({
      client_id: receipt.client_id,
      entry_date: suggestion.entry_date,
      description: suggestion.description,
      status: needsReview ? "draft" : "confirmed",
      source: "ai",
      receipt_id: receiptId,
      created_by: receipt.uploaded_by,
      needs_review: needsReview,
      metadata: needsReview ? { auto_registered: true, review_reasons: reviewReasons } : { auto_registered: true },
    })
    .select()
    .single();

  if (entryError) {
    console.error(`自動仕訳エントリー作成エラー: ${entryError.message}`);
    return;
  }

  // 仕訳明細作成
  const lines = suggestion.lines.map((line, i) => ({
    journal_entry_id: entry.id,
    account_id: accountMap.get(line.account_name)!,
    debit_amount: line.debit_amount,
    credit_amount: line.credit_amount,
    tax_category: sanitizeTaxCategory(line.tax_category),
    tax_rate: line.tax_rate ?? null,
    entertainment_kind: isEntertainmentKind(line.entertainment_kind) ? line.entertainment_kind : null,
    attendees: Number.isInteger(line.attendees) && (line.attendees as number) > 0 && (line.attendees as number) <= 10_000 ? (line.attendees as number) : null,
    attendee_note: typeof line.attendee_note === "string" && line.attendee_note.trim() ? line.attendee_note.trim().slice(0, 500) : null,
    sort_order: i,
  }));

  const { error: linesError } = await admin
    .from("journal_entry_lines")
    .insert(lines);

  if (linesError) {
    console.error(`自動仕訳明細作成エラー: ${linesError.message}`);
    return;
  }

  // 科目と摘要から税区分を補う・直す（給与・利息など、はっきりした決まりのあるもの）
  await classifyEntryLines(admin, [entry.id]).catch((e) => console.error("[ai-journal] 税区分の判別に失敗:", e));
  // 買掛金の行に、書類の発行元（取引先）の補助科目を付ける。付けないと買掛帳で取引先ごとに見えない
  await assignPartnerSubAccounts(admin, receipt.client_id, { entryIds: [entry.id] }).catch((e) => console.error("[ai-journal] 補助科目の付与に失敗:", e));

  // レシートを仕訳済に更新
  await admin
    .from("receipts")
    .update({
      status: "journalized" as const,
      reviewed_at: new Date().toISOString(),
      reviewed_by: receipt.uploaded_by,
    })
    .eq("id", receiptId);

  // 先に入っている通帳・カードの明細と突き合わせる（同じ取引なら1本に、未払いの請求書なら消し込む）
  await autoSettle(admin, receipt.client_id, [entry.id], receipt.uploaded_by);

  console.log(`自動仕訳作成完了: receipt=${receiptId}, journal=${entry.id}`);
}

/**
 * 仕訳提案を承認して実際の仕訳エントリーを作成
 */
export async function approveJournalSuggestion(
  receiptId: string
): Promise<string> {
  const supabase = await createServerSupabaseClient();

  // 1. レシート取得
  const { data: receipt, error } = await supabase
    .from("receipts")
    .select("*")
    .eq("id", receiptId)
    .single();

  if (error || !receipt) throw new Error("領収書が見つかりません");

  const suggestion = receipt.ai_journal_suggestion as AiJournalSuggestion | null;
  if (!suggestion) throw new Error("仕訳提案がありません");

  if (await existingJournalForReceipt(supabase, receiptId)) {
    throw new Error("この証憑の仕訳はもうあります。直すときは、帳簿閲覧の仕訳帳で「修正する」を押してください。");
  }

  // 2. 科目名→科目IDを解決
  const accountNames = suggestion.lines.map((l) => l.account_name);
  const { data: accounts } = await supabase
    .from("accounts")
    .select("id, name, code")
    .or(`client_id.eq.${receipt.client_id},client_id.is.null`)
    .in("name", accountNames);

  const accountMap = new Map(
    (accounts ?? []).map((a: { name: string; id: string }) => [a.name, a.id])
  );

  // 未対応の科目があればエラー
  for (const line of suggestion.lines) {
    if (!accountMap.has(line.account_name)) {
      throw new Error(
        `勘定科目「${line.account_name}」が見つかりません。手動で仕訳を作成してください。`
      );
    }
  }

  // 3. 認証ユーザー取得
  const {
    data: { user: authUser },
  } = await supabase.auth.getUser();
  if (!authUser) throw new Error("認証エラー");

  // 4. 仕訳エントリー作成（raqto-sync.tsパターン踏襲）
  const { data: entry, error: entryError } = await supabase
    .from("journal_entries")
    .insert({
      client_id: receipt.client_id,
      entry_date: suggestion.entry_date,
      description: suggestion.description,
      status: "draft",
      source: "ai",
      receipt_id: receiptId,
      created_by: authUser.id,
    })
    .select()
    .single();

  if (entryError) throw new Error(`仕訳作成エラー: ${entryError.message}`);

  // 5. 仕訳明細作成
  const lines = suggestion.lines.map((line, i) => ({
    journal_entry_id: entry.id,
    account_id: accountMap.get(line.account_name)!,
    debit_amount: line.debit_amount,
    credit_amount: line.credit_amount,
    tax_category: sanitizeTaxCategory(line.tax_category),
    tax_rate: line.tax_rate ?? null,
    sort_order: i,
  }));

  const { error: linesError } = await supabase
    .from("journal_entry_lines")
    .insert(lines);

  if (linesError) throw new Error(`仕訳明細作成エラー: ${linesError.message}`);

  // 科目と摘要から税区分を補う・直す（給与・利息など、はっきりした決まりのあるもの）
  await classifyEntryLines(supabase, [entry.id]).catch((e) => console.error("[ai-journal] 税区分の判別に失敗:", e));
  // 買掛金の行に、書類の発行元（取引先）の補助科目を付ける
  await assignPartnerSubAccounts(supabase, receipt.client_id, { entryIds: [entry.id] }).catch((e) => console.error("[ai-journal] 補助科目の付与に失敗:", e));

  // 6. レシートを仕訳済に更新
  await supabase
    .from("receipts")
    .update({
      status: "journalized",
      reviewed_at: new Date().toISOString(),
      reviewed_by: authUser.id,
    })
    .eq("id", receiptId);

  // 先に入っている通帳・カードの明細と突き合わせる
  const [settled] = await autoSettle(createAdminSupabaseClient(), receipt.client_id, [entry.id], authUser.id);
  const keptId = settled?.kind === "same" ? settled.keptId : entry.id;

  // 7. 学習: 取引先 → 主科目 を記録（人手で承認された確定情報＝ground truth）
  try {
    const ocr = receipt.ocr_result as OcrResult | null;
    const vendor = ocr?.vendor_name ?? null;
    const dir = (receipt as { direction?: string }).direction ?? "received";
    const isIssued = dir === "issued";
    const TAX_NAMES = ["仮払消費税", "仮受消費税"];
    // 主科目: received=費用(借方)/issued=収益(貸方) のうち税科目を除いた最大金額の行
    const mainCandidates = suggestion.lines.filter((l) =>
      !TAX_NAMES.includes(l.account_name) &&
      (isIssued ? l.credit_amount > 0 : l.debit_amount > 0)
    );
    const primary = mainCandidates.sort((a, b) =>
      isIssued ? b.credit_amount - a.credit_amount : b.debit_amount - a.debit_amount
    )[0];
    // 相手科目: 反対側の最大金額の行（支払/入金手段）
    const counterCandidates = suggestion.lines.filter((l) =>
      isIssued ? l.debit_amount > 0 : l.credit_amount > 0
    );
    const counter = counterCandidates.sort((a, b) =>
      isIssued ? b.debit_amount - a.debit_amount : b.credit_amount - a.credit_amount
    )[0];

    if (vendor && primary && accountMap.get(primary.account_name)) {
      await recordLearnedRule(receipt.client_id, {
        vendor,
        direction: dir,
        accountId: accountMap.get(primary.account_name)!,
        counterAccountId: counter ? accountMap.get(counter.account_name) ?? null : null,
        taxCategory: primary.tax_category ?? null,
        taxRate: primary.tax_rate ?? null,
      });
    }
  } catch {
    // 学習失敗は承認処理に影響させない
  }

  return keptId;
}

// ---------------------------------------------------------------------------
// 銀行取引からの自動仕訳作成
// ---------------------------------------------------------------------------

/**
 * 銀行取引からAIで仕訳を提案し自動作成
 */
export async function autoCreateJournalFromBankTransaction(
  transactionId: string
): Promise<string> {
  const admin = createAdminSupabaseClient();

  // 1. 銀行取引を取得
  const { data: txn, error: txnError } = await admin
    .from("bank_transactions")
    .select("*, bank_accounts!inner(id, client_id, account_id, bank_name)")
    .eq("id", transactionId)
    .single();

  if (txnError || !txn) throw new Error("銀行取引が見つかりません");

  const bankAccount = txn.bank_accounts as unknown as {
    id: string;
    client_id: string;
    account_id: string | null;
    bank_name: string;
  };

  if (!bankAccount.account_id) {
    throw new Error("銀行口座に勘定科目が紐付けられていません。口座設定で勘定科目を設定してください。");
  }

  // 2. 利用可能な勘定科目一覧を取得
  const { data: accounts } = await admin
    .from("accounts")
    .select("id, code, name, account_categories(type, name)")
    .or(`client_id.eq.${bankAccount.client_id},client_id.is.null`)
    .eq("is_active", true)
    .order("code");

  const accountList = (accounts ?? [])
    .map(
      (a: Record<string, unknown>) =>
        `${a.code} ${a.name} (${(a.account_categories as Record<string, unknown>)?.name ?? ""})`
    )
    .join("\n");

  // 3. Gemini APIで仕訳提案生成
  const isDeposit = txn.amount >= 0;
  const absAmount = Math.abs(txn.amount);

  // 預金口座の科目名を取得
  const depositAccount = (accounts ?? []).find(
    (a: Record<string, unknown>) => a.id === bankAccount.account_id
  );
  const depositAccountName = (depositAccount as Record<string, unknown>)?.name as string ?? "普通預金";

  const prompt = `あなたは日本の会計仕訳の専門家です。以下の銀行取引を元に仕訳を提案してください。

## 銀行取引データ
- 取引日: ${txn.transaction_date}
- 摘要: ${txn.description}
- 取引先: ${txn.counterparty ?? "不明"}
- 金額: ${absAmount}円
- 取引種別: ${isDeposit ? "入金（預入）" : "出金（引出）"}
- 銀行名: ${bankAccount.bank_name}

## 預金口座の勘定科目
- ${depositAccountName}（この科目は ${isDeposit ? "借方" : "貸方"} に使用すること）

## 利用可能な勘定科目
${accountList}

## ルール
1. 借方・貸方は必ず均衡させること
2. 入金（預入）の場合:
   - 借方: ${depositAccountName}（金額: ${absAmount}）
   - 貸方: 摘要から推定した適切な科目
3. 出金（引出）の場合:
   - 借方: 摘要から推定した適切な科目
   - 貸方: ${depositAccountName}（金額: ${absAmount}）
4. 摘要から適切な相手科目を推定:
   - 給与・賞与 → 給料手当
   - 家賃 → 地代家賃
   - 電話・通信 → 通信費
   - 電気・ガス・水道 → 水道光熱費
   - 振込・送金 → 相手先名から推定
   - ATM引出 → 現金
   - 利息 → 受取利息
   - 手数料 → 支払手数料
   - 税金 → 租税公課
   - 売上入金 → 売上高 or 売掛金
5. 消費税が推定できる場合は仮払消費税/仮受消費税を計上

税区分（tax_category）について:
- 次の一覧の中から必ず選ぶこと。一覧に無い語を作らないこと。判断できない場合は null（推測で課税取引にしない）
${TAX_CATEGORY_PROMPT}
- 付けるのは**費用・収益の科目の行**と、**固定資産（建物・車両運搬具・器具備品・ソフトウェアなど）を買った借方の行**だけ（固定資産を買うのは課税仕入れ）。現金・預金・未払金・仮払消費税／仮受消費税の行は必ず null
  （同じ取引を何重にも数えることになるため）
- tax_rate は小数で書くこと（10% は 0.1、8% は 0.08）

以下のJSON形式で回答してください:
{
  "description": "摘要（取引内容の簡潔な説明）",
  "entry_date": "${txn.transaction_date}",
  "lines": [
    {
      "account_name": "勘定科目名",
      "account_code": "科目コード",
      "debit_amount": 数値,
      "credit_amount": 0,
      "tax_category": null,
      "tax_rate": null
    }
  ],
  "confidence": 0.0-1.0,
  "reasoning": "この仕訳にした理由"
}

JSONのみ返してください。`;

  const model = getGeminiModel("text");
  const result = await callGemini(() => model.generateContent(prompt));
  const responseText = result.response.text();

  const jsonMatch = responseText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("仕訳提案のJSON解析に失敗しました");

  const suggestion = JSON.parse(jsonMatch[0]) as AiJournalSuggestion;

  // 4. 科目名 → ID を解決
  const accountMap = new Map(
    (accounts ?? []).map((a: Record<string, unknown>) => [a.name as string, a.id as string])
  );

  const missingAccounts = suggestion.lines
    .filter((line) => !accountMap.has(line.account_name))
    .map((line) => line.account_name);

  if (missingAccounts.length > 0) {
    throw new Error(`勘定科目「${missingAccounts.join("、")}」が見つかりません`);
  }

  // 5. 仕訳エントリー作成
  const { data: entry, error: entryError } = await admin
    .from("journal_entries")
    .insert({
      client_id: bankAccount.client_id,
      entry_date: suggestion.entry_date,
      description: suggestion.description,
      status: "draft",
      source: "bank",
      created_by: bankAccount.client_id, // システム作成
      // 迷い・食い違いがあるときだけ要確認（領収書からの仕訳と同じ考え方）
      needs_review: autoJournalNeedsReview(suggestion, txn.amount),
    })
    .select()
    .single();

  if (entryError) throw new Error(`仕訳作成エラー: ${entryError.message}`);

  // 6. 仕訳明細作成
  const lines = suggestion.lines.map((line, i) => ({
    journal_entry_id: entry.id,
    account_id: accountMap.get(line.account_name)!,
    debit_amount: line.debit_amount,
    credit_amount: line.credit_amount,
    tax_category: sanitizeTaxCategory(line.tax_category),
    tax_rate: line.tax_rate ?? null,
    entertainment_kind: isEntertainmentKind(line.entertainment_kind) ? line.entertainment_kind : null,
    attendees: Number.isInteger(line.attendees) && (line.attendees as number) > 0 && (line.attendees as number) <= 10_000 ? (line.attendees as number) : null,
    attendee_note: typeof line.attendee_note === "string" && line.attendee_note.trim() ? line.attendee_note.trim().slice(0, 500) : null,
    sort_order: i,
  }));

  const { error: linesError } = await admin
    .from("journal_entry_lines")
    .insert(lines);

  if (linesError) throw new Error(`仕訳明細作成エラー: ${linesError.message}`);

  // 科目と摘要から税区分を補う・直す（給与・利息など、はっきりした決まりのあるもの）
  await classifyEntryLines(admin, [entry.id]).catch((e) => console.error("[ai-journal] 税区分の判別に失敗:", e));

  // 7. 銀行取引を照合済みに更新
  await admin
    .from("bank_transactions")
    .update({
      journal_entry_id: entry.id,
      match_status: "matched" as const,
      match_confidence: suggestion.confidence,
      suggested_account_id: accountMap.get(
        suggestion.lines.find((l) => l.account_name !== depositAccountName)?.account_name ?? ""
      ) ?? null,
    })
    .eq("id", transactionId);

  // 先に入っている請求書・領収書と突き合わせる
  const [settled] = await autoSettle(admin, bankAccount.client_id, [entry.id], bankAccount.client_id);
  return settled?.keptId ?? entry.id;
}

/**
 * 複数の銀行取引から一括でAI仕訳を作成
 */
export async function autoCreateJournalsFromBankTransactions(
  transactionIds: string[]
): Promise<{ success: number; failed: number; errors: string[] }> {
  let success = 0;
  let failed = 0;
  const errors: string[] = [];

  for (const txnId of transactionIds) {
    try {
      await autoCreateJournalFromBankTransaction(txnId);
      success++;
    } catch (e) {
      failed++;
      errors.push(`${txnId.slice(0, 8)}: ${e instanceof Error ? e.message : "不明なエラー"}`);
    }
  }

  return { success, failed, errors };
}

// ---------------------------------------------------------------------------
// カード取引からの自動仕訳作成
// ---------------------------------------------------------------------------

/**
 * カード取引からAIで仕訳を提案し自動作成
 * カード利用: Dr 費用 / Cr 未払金
 * カード返金: Dr 未払金 / Cr 費用
 */
export async function autoCreateJournalFromCardTransaction(
  transactionId: string
): Promise<string> {
  const admin = createAdminSupabaseClient();

  // 1. カード取引を取得
  const { data: txn, error: txnError } = await admin
    .from("card_transactions")
    .select("*, card_accounts!inner(id, client_id, payable_account_id, card_name, card_company)")
    .eq("id", transactionId)
    .single();

  if (txnError || !txn) throw new Error("カード取引が見つかりません");

  const cardAccount = txn.card_accounts as unknown as {
    id: string;
    client_id: string;
    payable_account_id: string | null;
    card_name: string;
    card_company: string;
  };

  // 未払金が入っていない古いカードも、会社の「未払金」で進める
  const payableAccountId = cardAccount.payable_account_id ?? (await findPayableAccountId(admin, cardAccount.client_id));
  if (!payableAccountId) {
    throw new Error("この会社に「未払金」の科目が見つかりません。勘定科目管理で「未払金」を有効にしてください。");
  }

  // 2. 利用可能な勘定科目一覧を取得
  const { data: accounts } = await admin
    .from("accounts")
    .select("id, code, name, account_categories(type, name)")
    .or(`client_id.eq.${cardAccount.client_id},client_id.is.null`)
    .eq("is_active", true)
    .order("code");

  const accountList = (accounts ?? [])
    .map(
      (a: Record<string, unknown>) =>
        `${a.code} ${a.name} (${(a.account_categories as Record<string, unknown>)?.name ?? ""})`
    )
    .join("\n");

  // 3. 未払金の科目名を取得
  const payableAccount = (accounts ?? []).find(
    (a: Record<string, unknown>) => a.id === payableAccountId
  );
  const payableName = (payableAccount as Record<string, unknown>)?.name as string ?? "未払金";

  // 4. transaction_typeで分岐
  const isCharge = txn.transaction_type === "charge" || txn.transaction_type === "fee" || txn.transaction_type === "interest";
  const absAmount = Math.abs(txn.amount);

  const prompt = `あなたは日本の会計仕訳の専門家です。以下のクレジットカード取引から仕訳を提案してください。

## カード取引データ
- 利用日: ${txn.transaction_date}
- 利用店舗/摘要: ${txn.description}
- 取引先: ${txn.counterparty ?? "不明"}
- 金額: ${absAmount}円
- 取引種別: ${txn.transaction_type === "charge" ? "利用" : txn.transaction_type === "refund" ? "返金" : txn.transaction_type === "fee" ? "手数料" : txn.transaction_type === "interest" ? "利息" : "その他"}
- カード: ${cardAccount.card_company} ${cardAccount.card_name}
- 支払区分: ${txn.installment_type === "installment" ? `分割${txn.installment_count ?? ""}回` : txn.installment_type === "revolving" ? "リボ" : txn.installment_type === "bonus" ? "ボーナス" : "一括"}

## 未払金科目（必ず使用）
- ${payableName}（${isCharge ? "貸方" : "借方"} に計上すること）

## 利用可能な勘定科目
${accountList}

## ルール
1. 借方・貸方は必ず均衡させること
2. カード利用の場合:
   - 借方: 推定した費用科目（消費税があれば仮払消費税も）
   - 貸方: ${payableName}（${absAmount}円）
3. カード返金の場合:
   - 借方: ${payableName}（${absAmount}円）
   - 貸方: 推定した費用科目（逆仕訳）
4. 利用店舗から適切な費用科目を推定:
   - タクシー・交通費 → 旅費交通費
   - 飲食店（打合せ）→ 会議費
   - 飲食店（接待）→ 接待交際費
   - コンビニ・スーパー（消耗品）→ 消耗品費
   - 書籍・Amazon（書籍）→ 新聞図書費
   - 通信（NTT等）→ 通信費
   - 電気・ガス・水道 → 水道光熱費
   - 宿泊（ホテル）→ 旅費交通費
   - 広告（Google/Facebook）→ 広告宣伝費
   - 手数料 → 支払手数料
   - 利息 → 支払利息
5. 消費税10%を含むと仮定し、必要であれば仮払消費税で分離（約1.1で割って10%部分を算出）
6. 摘要末尾に「（カード）」を付ける

税区分（tax_category）について:
- 次の一覧の中から必ず選ぶこと。一覧に無い語を作らないこと。判断できない場合は null（推測で課税取引にしない）
${TAX_CATEGORY_PROMPT}
- 付けるのは**費用・収益の科目の行**と、**固定資産（建物・車両運搬具・器具備品・ソフトウェアなど）を買った借方の行**だけ（固定資産を買うのは課税仕入れ）。現金・預金・未払金・仮払消費税／仮受消費税の行は必ず null
  （同じ取引を何重にも数えることになるため）
- tax_rate は小数で書くこと（10% は 0.1、8% は 0.08）

以下のJSON形式で回答してください:
{
  "description": "摘要（利用店舗 + 内容 + （カード））",
  "entry_date": "${txn.transaction_date}",
  "lines": [
    {
      "account_name": "勘定科目名",
      "account_code": "科目コード",
      "debit_amount": 数値,
      "credit_amount": 数値,
      "tax_category": "一覧のコード または null",
      "tax_rate": 0.10 or null
    }
  ],
  "confidence": 0.0-1.0,
  "reasoning": "推定理由"
}

JSONのみ返してください。`;

  const model = getGeminiModel("text");
  const result = await callGemini(() => model.generateContent(prompt));
  const responseText = result.response.text();

  const jsonMatch = responseText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("仕訳提案のJSON解析に失敗しました");

  const suggestion = JSON.parse(jsonMatch[0]) as AiJournalSuggestion;

  // 5. 科目名 → ID を解決
  const accountMap = new Map(
    (accounts ?? []).map((a: Record<string, unknown>) => [a.name as string, a.id as string])
  );

  const missingAccounts = suggestion.lines
    .filter((line) => !accountMap.has(line.account_name))
    .map((line) => line.account_name);

  if (missingAccounts.length > 0) {
    throw new Error(`勘定科目「${missingAccounts.join("、")}」が見つかりません`);
  }

  // 6. 仕訳エントリー作成
  const { data: entry, error: entryError } = await admin
    .from("journal_entries")
    .insert({
      client_id: cardAccount.client_id,
      entry_date: suggestion.entry_date,
      description: suggestion.description,
      status: "draft",
      source: "card",
      created_by: cardAccount.client_id,
      // 迷い・食い違いがあるときだけ要確認（領収書からの仕訳と同じ考え方）
      needs_review: autoJournalNeedsReview(suggestion, txn.amount),
    })
    .select()
    .single();

  if (entryError) throw new Error(`仕訳作成エラー: ${entryError.message}`);

  // 7. 仕訳明細作成
  const lines = suggestion.lines.map((line, i) => ({
    journal_entry_id: entry.id,
    account_id: accountMap.get(line.account_name)!,
    debit_amount: line.debit_amount,
    credit_amount: line.credit_amount,
    tax_category: sanitizeTaxCategory(line.tax_category),
    tax_rate: line.tax_rate ?? null,
    entertainment_kind: isEntertainmentKind(line.entertainment_kind) ? line.entertainment_kind : null,
    attendees: Number.isInteger(line.attendees) && (line.attendees as number) > 0 && (line.attendees as number) <= 10_000 ? (line.attendees as number) : null,
    attendee_note: typeof line.attendee_note === "string" && line.attendee_note.trim() ? line.attendee_note.trim().slice(0, 500) : null,
    sort_order: i,
  }));

  const { error: linesError } = await admin
    .from("journal_entry_lines")
    .insert(lines);

  if (linesError) throw new Error(`仕訳明細作成エラー: ${linesError.message}`);

  // 科目と摘要から税区分を補う・直す（給与・利息など、はっきりした決まりのあるもの）
  await classifyEntryLines(admin, [entry.id]).catch((e) => console.error("[ai-journal] 税区分の判別に失敗:", e));

  // 8. カード取引を照合済みに更新
  await admin
    .from("card_transactions")
    .update({
      journal_entry_id: entry.id,
      match_status: "matched" as const,
      match_confidence: suggestion.confidence,
      suggested_account_id: accountMap.get(
        suggestion.lines.find((l) => l.account_name !== payableName)?.account_name ?? ""
      ) ?? null,
    })
    .eq("id", transactionId);

  // 先に入っている請求書・領収書と突き合わせる
  const [settled] = await autoSettle(admin, cardAccount.client_id, [entry.id], cardAccount.client_id);
  return settled?.keptId ?? entry.id;
}

/**
 * 複数のカード取引から一括でAI仕訳を作成
 */
export async function autoCreateJournalsFromCardTransactions(
  transactionIds: string[]
): Promise<{ success: number; failed: number; errors: string[] }> {
  let success = 0;
  let failed = 0;
  const errors: string[] = [];

  for (const txnId of transactionIds) {
    try {
      await autoCreateJournalFromCardTransaction(txnId);
      success++;
    } catch (e) {
      failed++;
      errors.push(`${txnId.slice(0, 8)}: ${e instanceof Error ? e.message : "不明なエラー"}`);
    }
  }

  return { success, failed, errors };
}
