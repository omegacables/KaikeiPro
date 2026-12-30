"use client";

import { ReceiptIntegrityBadge } from "@/components/receipt-integrity-badge";
import { journalHref } from "@/lib/journal-link";
import { JournalLink, currentPathWithQuery } from "@/components/journal/journal-link";
import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { ReviewList } from "@/components/receipts/review-list";
import { StatementReviewList } from "@/components/receipts/statement-review-list";
import { BulkPayment, PaymentField, WaitingList } from "@/components/receipts/payment-method";
import { IconButton } from "@/components/ui/icon-button";
import { HoverTip } from "@/components/ui/hover-tip";
import { useParams, useRouter } from "next/navigation";
import {
  Receipt,
  Upload,
  Grid3X3,
  List,
  Search,
  CreditCard,
  Banknote,
  Smartphone,
  Eye,
  Clock,
  ScanLine,
  FileCheck,
  BookOpen,
  Loader2,
  X,
  Trash2,
  FileText,
  Pencil,
  Save,
  RefreshCw,
  Globe,
  FileSpreadsheet,
  Sparkles,
  Check,
  Ban,
  AlertTriangle,
  CalendarRange,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { AmountInput } from "@/components/ui/amount-input";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { useData } from "@/lib/use-data";
import {
  checkInvoiceNumber,
  getReviewReasons,
  reviewReasonLabels,
  type InvoiceCheck,
} from "@/lib/receipt-review";
import { getReceipts, updateReceipt, deleteReceipt, deleteReceipts } from "@/actions/receipts";
import { useFiscalPeriods } from "@/lib/use-fiscal-periods";
import { getReceiptImageUrl } from "@/actions/receipt-storage";
import { processReceiptOcr, listPendingJournalReceipts, updateOcrResult } from "@/actions/ocr";
import { generateJournalSuggestion, approveJournalSuggestion } from "@/actions/ai-journal";
import {
  getStatementLines,
  extractStatementTransactions,
  setStatementLineStatus,
  processStatementLines,
} from "@/actions/statement-lines";
import type { StatementLine } from "@/types/index";
import Link from "next/link";
import { getJournalEntriesForReceipt, type ReceiptJournalRef } from "@/actions/ledgers";
import { DateInput } from "@/components/ui/date-input";
import { MonthInput } from "@/components/ui/month-input";
import { hiddenMonthsOutside, monthLabel, monthRange } from "@/lib/receipt-period";
import { ReceiptThumbnail } from "@/components/receipt-thumbnail";
import { handleBarKeyNav } from "@/lib/key-nav";
import { statementPeriod, statementState, statementTitle, type StatementSummary } from "@/lib/statement-lines";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ReceiptStatus =
  | "uploaded"
  | "processing"
  | "ocr_done"
  | "reviewed"
  | "journalized";

type PaymentMethod = "cash" | "card" | "bank_transfer" | "e_money";

interface ReceiptItem {
  item_name: string;
  quantity: number;
  unit_price: number;
  tax_rate?: number;
  subtotal: number;
  tax_amount?: number;
}

interface ReceiptOcrRaw {
  source?: string;
  document_number?: string;
  subtotal?: number;
  tax_amount?: number;
  raqto_document_id?: string;
}

export interface ReceiptData {
  id: string;
  vendor: string;
  date: string;
  amount: number;
  /** 記録が無いときは null（「現金」とは決めつけない） */
  paymentMethod: PaymentMethod | null;
  /** 支払方法が書かれていないので、通帳・カードの明細を待っている（仕訳はまだ無い） */
  paymentWait: boolean;
  status: ReceiptStatus;
  direction: "issued" | "received";
  category?: string;
  memo?: string;
  items: (ReceiptItem | string)[];
  ocrRaw?: ReceiptOcrRaw;
  imagePath?: string;
  mimeType?: string;
  aiSuggestion?: import("@/types/index").AiJournalSuggestion;
  needsReview: boolean;
  /** この証憑から作った仕訳。あれば一覧で選んだとき仕訳帳で開く */
  journal: { id: string; date: string } | null;
  /** 取り込んだときのファイルの指紋（電子帳簿保存法の「改ざんしていない」確かめに使う） */
  fileHash?: string | null;
  hashVerifiedAt?: string | null;
  // 多通貨
  currency?: string;
  originalAmount?: number;
  exchangeRate?: number;
  amountJpy?: number;
  taxAmount?: number;
  taxExcluded?: number;
  taxRate?: number;
  invoiceNumber?: string;
  documentType?: DocumentType;
  statementSubtype?: "bank" | "card" | "other";
  /** 明細書のとき: 期間・入金と出金の合計・行の処理の進み具合 */
  statement: StatementSummary | null;
  /** 仕訳が確認済（自動で処理したか、人が確かめた） */
  confirmed: boolean;
  possibleDuplicate?: boolean;
  ocrConfidence?: number;
  folderId?: string | null;
  /** アップロードした日時（読み取りが止まっているかの判断に使う） */
  uploadedAt?: string;
  /** 1枚の写真に複数のレシートが写っていたとき: 写真の中の位置（[上, 左, 下, 右]、0〜1000）と何件目か */
  box?: [number, number, number, number];
  photoIndex?: number;
}


// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const statusConfig: Record<
  ReceiptStatus,
  { label: string; variant: "muted" | "success" | "warning" | "default" | "destructive" | "accent"; icon: React.ElementType; step: number }
> = {
  uploaded: { label: "アップロード済", variant: "muted", icon: Upload, step: 1 },
  processing: { label: "処理中", variant: "warning", icon: Clock, step: 2 },
  ocr_done: { label: "OCR完了", variant: "accent", icon: ScanLine, step: 3 },
  reviewed: { label: "要確認", variant: "warning", icon: FileCheck, step: 4 },
  journalized: { label: "処理済み", variant: "success", icon: BookOpen, step: 5 },
};

/**
 * 一覧・詳細に出す状態。自動で片づいたものは「処理済み」、人が確かめるものだけ「要確認」にする。
 * 明細書は行の進み具合から、領収書は仕訳が要確認かどうかから決める。
 */
function statusView(r: Pick<ReceiptData, "status" | "needsReview" | "statement" | "documentType">) {
  if (r.documentType === "statement") {
    const s = statementState(r.statement);
    if (s === "done") return statusConfig.journalized;
    if (s === "review") return statusConfig.reviewed;
  }
  if (r.status === "journalized" && r.needsReview) return statusConfig.reviewed;
  return statusConfig[r.status];
}

/** 金額の欄。明細書は1つの金額にならないので、入金と出金の合計を出す */
function AmountText({ r, className }: { r: ReceiptData; className?: string }) {
  if (!r.statement) return <span className={className}>{formatCurrency(r.amount)}</span>;
  return (
    <span className="block text-sm font-bold leading-relaxed">
      <span className="block">入金 {formatCurrency(r.statement.deposit)}</span>
      <span className="block">出金 {formatCurrency(r.statement.withdrawal)}</span>
    </span>
  );
}
/** 日付の欄。明細書は期間と行の数を出す */
const dateText = (r: ReceiptData) => (r.statement ? `${statementPeriod(r.statement)}（${r.statement.count}行）` : formatDate(r.date));

const paymentMethodConfig: Record<
  PaymentMethod,
  { label: string; icon: React.ElementType }
> = {
  cash: { label: "現金", icon: Banknote },
  card: { label: "クレジットカード", icon: CreditCard },
  bank_transfer: { label: "銀行振込", icon: CreditCard },
  e_money: { label: "電子マネー", icon: Smartphone },
};

// 支払方法が記録されていない証憑（以前は「現金」と表示していた。振込で払ったものまで現金に見えていた）
const defaultPaymentConfig = { label: "未設定", icon: Banknote };

// インボイス検証・「要確認」判定は共通ロジック（src/lib/receipt-review.ts）を利用。
const invoiceCheckConfig: Record<
  InvoiceCheck,
  { label: string; variant: "success" | "warning" | "muted" }
> = {
  valid: { label: "適格", variant: "success" },
  invalid: { label: "番号不正", variant: "warning" },
  none: { label: "番号なし", variant: "muted" },
};

type DocumentType = import("@/types/index").ReceiptDocumentType;

const documentTypeConfig: Record<DocumentType, { label: string; variant: "success" | "accent" | "muted" | "default" | "warning" }> = {
  qualified_invoice: { label: "適格請求書", variant: "success" },
  category_invoice: { label: "区分記載請求書", variant: "accent" },
  receipt: { label: "領収書", variant: "muted" },
  statement: { label: "明細書", variant: "default" },
  delivery_note: { label: "納品書", variant: "default" },
  purchase_order: { label: "発注書", variant: "accent" },
  goods_receipt: { label: "受領書", variant: "success" },
  estimate: { label: "見積書", variant: "warning" },
  contract: { label: "契約書", variant: "warning" },
  other: { label: "その他", variant: "muted" },
};


// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function ReceiptsPageContent({
  hideHeader = false,
  lockedDirection,
  processingOnly = false,
  hideProcessingSection = false,
  lockedDocType,
  excludeDocTypes,
  onlyDocTypes,
  refreshToken,
  review,
  cache,
}: {
  hideHeader?: boolean;
  lockedDirection?: "received" | "issued";
  // 「処理中」タブ用：処理中（OCR待ち）の証憑だけを表示し、他のフィルタ・一覧は隠す
  processingOnly?: boolean;
  // 区分タブ用：処理中はタブ側で集約するため、インラインの処理中セクションを隠す
  hideProcessingSection?: boolean;
  // 「明細書」タブ用：指定した書類種別だけを表示（区分・書類種別フィルタは隠す）
  lockedDocType?: DocumentType;
  // 領収書タブ用：指定した書類種別を一覧から除外（明細書は専用タブに集約）
  excludeDocTypes?: DocumentType[];
  // 「受発注書類」タブ用：指定した書類種別群だけを表示（種別チップでの絞り込みは可能）
  onlyDocTypes?: DocumentType[];
  // 親側でアップロード完了時などにインクリメントすると一覧を再取得する（状態は保持）
  refreshToken?: number;
  /** 画面のいちばん上に「確かめる書類」を出すとき: 出す場所と、件数の知らせ先（タブに関係なく全部の証憑から出す） */
  review?: {
    slot: HTMLElement | null;
    canWrite: boolean;
    showEmpty: boolean;
    onCount: (n: number) => void;
    /** 「明細書」タブで、記録になっていない明細の一覧も出すとき。only: 明細だけにする（かんたん画面では、書類は別のページ） */
    statements: { only: boolean; simple: boolean; onCount: (n: number) => void };
  };
  /** タブを移るたびに読み込みから始まらないよう、読んだ一覧を親に預ける */
  cache?: { current: { clientId: string; rows: ReceiptData[] } | null };
}) {
  const { id } = useParams<{ id: string }>();

  // 区分に応じた用語・機能の出し分け（発行=自社の売上側 / 受領=経費・仕入側）
  const isIssued = lockedDirection === "issued";
  const isReceived = lockedDirection === "received";
  // インボイス番号の確認は受領（仕入税額控除）側で重要。発行側・明細書では強調しない。
  const showInvoiceCheck = !isIssued && !lockedDocType;
  const partnerLabel = isIssued ? "宛先" : isReceived ? "支払先" : "取引先";
  const payLabel = isIssued ? "入金方法" : "支払方法";

  // Fetch real data
  const { data: dbReceipts, refetch } = useData<ReceiptData[] | null>(
    () =>
      getReceipts(id).then((recs) =>
        recs.map((r) => {
          const ocr = r.ocr_result as {
            source?: string;
            document_number?: string;
            vendor_name?: string;
            amount_total?: number;
            total_amount?: number;
            subtotal?: number;
            tax_amount?: number;
            amount_tax_excluded?: number;
            tax_rate?: number;
            date?: string;
            issued_date?: string;
            items?: ReceiptItem[] | string[];
            raqto_document_id?: string;
            invoice_number?: string;
            currency?: string;
            original_amount?: number;
            exchange_rate?: number;
            amount_jpy?: number;
            confidence?: number;
            statement_subtype?: "bank" | "card" | "other";
            statement_issuer?: string;
            possible_duplicate?: boolean;
            payment_wait?: boolean;
            box?: [number, number, number, number];
            photo_index?: number;
            photo_count?: number;
          } | null;
          return {
            id: r.id,
            // 明細書は1つの店・1つの日付にならないので、「銀行明細」と期間の最後の日で並べる
            vendor: (r as { document_type?: string }).document_type === "statement" ? ocr?.vendor_name ?? statementTitle(ocr?.statement_subtype, ocr?.statement_issuer) : ocr?.vendor_name ?? "不明",
            date: ocr?.date ?? ocr?.issued_date ?? r.statement?.to ?? r.uploaded_at.split("T")[0],
            amount: ocr?.amount_total ?? ocr?.total_amount ?? 0,
            paymentMethod: (r.payment_method ?? null) as PaymentMethod | null,
            paymentWait: ocr?.payment_wait === true && !r.journal_ref,
            status: r.status as ReceiptStatus,
            direction: ((r as { direction?: "issued" | "received" }).direction ?? "received"),
            category: undefined as string | undefined,
            items: ocr?.items ?? [],
            ocrRaw: ocr ? {
              source: ocr.source,
              document_number: ocr.document_number,
              subtotal: ocr.subtotal,
              tax_amount: ocr.tax_amount,
              raqto_document_id: ocr.raqto_document_id,
            } : undefined,
            imagePath: r.image_path,
            mimeType: r.mime_type ?? undefined,
            aiSuggestion: r.ai_journal_suggestion as unknown as import("@/types/index").AiJournalSuggestion | undefined,
            currency: ocr?.currency,
            originalAmount: ocr?.original_amount,
            exchangeRate: ocr?.exchange_rate,
            amountJpy: ocr?.amount_jpy,
            taxAmount: ocr?.tax_amount,
            taxExcluded: ocr?.amount_tax_excluded,
            taxRate: ocr?.tax_rate,
            invoiceNumber: ocr?.invoice_number,
            needsReview: r.needs_review ?? false,
            journal: r.journal_ref,
            documentType: ((): DocumentType | undefined => {
              const dt = (r as { document_type?: string }).document_type as DocumentType | undefined;
              // 既存データ救済: 登録番号(T+13)が無いのに適格請求書になっている書類は
              // 区分記載請求書として表示する（非インボイス登録事業者対応）。
              if (dt === "qualified_invoice" && checkInvoiceNumber(ocr?.invoice_number) !== "valid") {
                return "category_invoice";
              }
              return dt;
            })(),
            statementSubtype: ocr?.statement_subtype,
            statement: (r as { document_type?: string }).document_type === "statement" ? r.statement : null,
            confirmed: r.confirmed,
            possibleDuplicate: ocr?.possible_duplicate === true,
            ocrConfidence: typeof ocr?.confidence === "number" ? ocr.confidence : undefined,
            folderId: (r as { folder_id?: string | null }).folder_id ?? null,
            uploadedAt: r.uploaded_at,
            fileHash: (r as { file_hash?: string | null }).file_hash ?? null,
            hashVerifiedAt: (r as { hash_verified_at?: string | null }).hash_verified_at ?? null,
            box: ocr?.box,
            photoIndex: ocr?.photo_index,
          };
        })
      ),
    cache?.current?.clientId === id ? cache.current.rows : null
  );
  useEffect(() => {
    if (cache && dbReceipts) cache.current = { clientId: id, rows: dbReceipts };
  }, [cache, dbReceipts, id]);

  // null = まだ取得前（ローディング中）
  const receiptsLoading = dbReceipts === null;
  const receipts: ReceiptData[] = dbReceipts ?? [];

  // 親からのリフレッシュ要求（ドロップゾーンでのアップロード完了時など）
  useEffect(() => {
    if (refreshToken) refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshToken]);

  // OCR処理中のレシートがある間は10秒ごとに自動リフレッシュ
  const hasProcessing = receipts.some(
    (r) => r.status === "processing" || r.status === "uploaded"
  );
  useEffect(() => {
    if (!hasProcessing) return;
    const timer = setInterval(() => { refetch(); }, 10000);
    return () => clearInterval(timer);
  }, [hasProcessing, refetch]);

  // Detail / status change / delete
  const [selectedReceipt, setSelectedReceipt] = useState<string | null>(null);
  // 明細書の中で行を仕訳にしたとき、上の「確かめる明細」も読み直す
  const [lineToken, setLineToken] = useState(0);
  const router = useRouter();
  // 一覧で選んだとき: 仕訳があれば仕訳帳でその仕訳を開く。まだ無ければ詳細（AI読み取り・仕訳の作成）を開く。
  // 画像だけ見たいときは目のボタン、または仕訳の詳細の「証憑」ボタンから
  const openReceipt = (r: ReceiptData) => {
    // 仕訳帳の上に「← 証憑に戻る」を出すため、いまの画面（タブ込み）を戻り先として渡す
    if (r.journal) router.push(journalHref(id, r.journal.id, r.journal.date, currentPathWithQuery()));
    else setSelectedReceipt(r.id);
  };
  const [updatingStatus, setUpdatingStatus] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Bulk selection
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);

  const handleToggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const handleToggleSelectAll = () => {
    if (selectedIds.size === filtered.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filtered.map((r) => r.id)));
    }
  };

  const handleBulkDelete = async () => {
    const count = selectedIds.size;
    if (count === 0) return;
    if (!confirm(`${count}件の領収書を削除しますか？紐づく仕訳も削除されます。`)) return;
    setBulkDeleting(true);
    try {
      await deleteReceipts([...selectedIds]);
      setSelectedIds(new Set());
      if (selectedReceipt && selectedIds.has(selectedReceipt)) setSelectedReceipt(null);
      refetch();
    } catch (e) {
      alert(e instanceof Error ? e.message : "削除に失敗しました");
    } finally {
      setBulkDeleting(false);
    }
  };

  const handleDelete = async (receiptId: string) => {
    if (!confirm("この領収書を削除しますか？")) return;
    setDeletingId(receiptId);
    try {
      await deleteReceipt(receiptId);
      if (selectedReceipt === receiptId) setSelectedReceipt(null);
      refetch();
    } catch (e) {
      alert(e instanceof Error ? e.message : "削除に失敗しました");
    } finally {
      setDeletingId(null);
    }
  };

  const handleStatusChange = async (receiptId: string, newStatus: ReceiptStatus) => {
    setUpdatingStatus(true);
    try {
      await updateReceipt(receiptId, { status: newStatus });
      refetch();
      setSelectedReceipt(null);
    } catch (e) {
      alert(e instanceof Error ? e.message : "ステータス更新に失敗しました");
    } finally {
      setUpdatingStatus(false);
    }
  };

  const [updatingDirection, setUpdatingDirection] = useState(false);
  const handleDirectionChange = async (receiptId: string, dir: "received" | "issued") => {
    setUpdatingDirection(true);
    try {
      await updateReceipt(receiptId, { direction: dir });
      refetch();
    } catch (e) {
      alert(e instanceof Error ? e.message : "区分の更新に失敗しました");
    } finally {
      setUpdatingDirection(false);
    }
  };

  const [runningOcr, setRunningOcr] = useState(false);
  const handleRunOcr = async (receiptId: string) => {
    setRunningOcr(true);
    try {
      // 読み取りと仕訳づくりを分けて呼ぶ（1枚の写真に多くのレシートがあると、1回の処理では時間の上限で切れる）
      await processReceiptOcr(receiptId, null, { deferJournal: true });
      for (const id of await listPendingJournalReceipts(receiptId)) {
        await generateJournalSuggestion(id).catch((e) => console.error("仕訳提案の生成に失敗しました:", e));
      }
      refetch();
    } catch (e) {
      alert(e instanceof Error ? e.message : "OCR処理に失敗しました");
    } finally {
      setRunningOcr(false);
    }
  };

  const [generatingSuggestion, setGeneratingSuggestion] = useState(false);
  const handleGenerateSuggestion = async (receiptId: string) => {
    setGeneratingSuggestion(true);
    try {
      await generateJournalSuggestion(receiptId);
      refetch();
    } catch (e) {
      alert(e instanceof Error ? e.message : "仕訳提案の生成に失敗しました");
    } finally {
      setGeneratingSuggestion(false);
    }
  };

  const [approvingSuggestion, setApprovingSuggestion] = useState(false);
  const handleApproveSuggestion = async (receiptId: string) => {
    setApprovingSuggestion(true);
    try {
      await approveJournalSuggestion(receiptId);
      refetch();
      setSelectedReceipt(null);
    } catch (e) {
      alert(e instanceof Error ? e.message : "仕訳の作成に失敗しました");
    } finally {
      setApprovingSuggestion(false);
    }
  };

  const selectedData = selectedReceipt ? receipts.find((r) => r.id === selectedReceipt) : null;

  // OCR結果編集モード
  const [editingOcr, setEditingOcr] = useState(false);
  const [editForm, setEditForm] = useState({
    vendor_name: "",
    date: "",
    amount_total: 0,
    tax_amount: 0,
    tax_rate: 0,
    exchange_rate: 0,
    original_amount: 0,
    currency: "JPY",
    invoice_number: "",
  });
  const [savingOcr, setSavingOcr] = useState(false);

  const startEditOcr = () => {
    if (!selectedData) return;
    setEditForm({
      vendor_name: selectedData.vendor ?? "",
      date: selectedData.date ?? "",
      amount_total: selectedData.amount ?? 0,
      tax_amount: selectedData.taxAmount ?? 0,
      tax_rate: selectedData.taxRate ? selectedData.taxRate * 100 : 0,
      exchange_rate: selectedData.exchangeRate ?? 0,
      original_amount: selectedData.originalAmount ?? selectedData.amount ?? 0,
      currency: selectedData.currency ?? "JPY",
      invoice_number: selectedData.invoiceNumber ?? "",
    });
    setEditingOcr(true);
  };

  const handleSaveOcr = async () => {
    if (!selectedData) return;
    setSavingOcr(true);
    try {
      const isForex = editForm.currency !== "JPY";
      await updateOcrResult(selectedData.id, {
        vendor_name: editForm.vendor_name,
        date: editForm.date,
        amount_total: isForex && editForm.exchange_rate > 0
          ? Math.round(editForm.original_amount * editForm.exchange_rate)
          : editForm.amount_total,
        tax_amount: editForm.tax_amount || undefined,
        tax_rate: editForm.tax_rate ? editForm.tax_rate / 100 : undefined,
        currency: editForm.currency,
        original_amount: isForex ? editForm.original_amount : undefined,
        exchange_rate: isForex ? editForm.exchange_rate : undefined,
        amount_jpy: isForex && editForm.exchange_rate > 0
          ? Math.round(editForm.original_amount * editForm.exchange_rate)
          : editForm.amount_total,
        invoice_number: editForm.invoice_number || undefined,
      });
      setEditingOcr(false);
      refetch();
    } catch (e) {
      alert(e instanceof Error ? e.message : "OCR結果の保存に失敗しました");
    } finally {
      setSavingOcr(false);
    }
  };

  // 編集モードを閉じる
  useEffect(() => {
    setEditingOcr(false);
  }, [selectedReceipt]);

  const [documentTypeFilter, setDocumentTypeFilter] = useState<DocumentType | "all">("all");
  const [directionFilter, setDirectionFilter] = useState<"all" | "received" | "issued">("all");
  // インボイス登録番号フィルター（受領側でのみ使用）
  const [invoiceFilter, setInvoiceFilter] = useState<"all" | "registered" | "unregistered">("all");
  // 年度の選択肢（決算月を変えた年の変則期間も記録どおり）
  const { options: fiscalOptions } = useFiscalPeriods(id);
  // カード／リストの表示は、次に開いたときも同じにする（このブラウザに覚えておく）
  const VIEW_MODE_KEY = "receipts-view-mode";
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  useEffect(() => {
    try {
      const v = localStorage.getItem(VIEW_MODE_KEY);
      if (v === "grid" || v === "list") setViewMode(v);
    } catch {
      // 読めなければカード表示のまま
    }
  }, []);
  const chooseViewMode = (v: "grid" | "list") => {
    setViewMode(v);
    try {
      localStorage.setItem(VIEW_MODE_KEY, v);
    } catch {
      // 覚えられなくても切り替えはできる
    }
  };
  const [searchQuery, setSearchQuery] = useState("");
  // デフォルトは今月分を表示（月セレクタを空にすると全期間）
  const initialPeriod = (() => {
    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth() + 1;
    const ld = new Date(y, m, 0).getDate();
    const mm = String(m).padStart(2, "0");
    return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(ld).padStart(2, "0")}` };
  })();
  const [periodMode, setPeriodMode] = useState<"none" | "year" | "month">("month");
  const [fiscalYear, setFiscalYear] = useState("");
  const [dateFrom, setDateFrom] = useState(initialPeriod.from);
  const [dateTo, setDateTo] = useState(initialPeriod.to);

  // 絞り込みを覚えておく。一覧から仕訳帳へ移って「戻る」で帰ってきたとき、
  // 今月に戻ってしまうと証憑を順に確かめる作業が続けられないため（このタブの間だけ）
  const filterKey = `receipts-filters:${id}:${lockedDirection ?? ""}:${lockedDocType ?? ""}`;
  // 読み戻しが画面に反映されるまで保存しない（既定値で上書きしないように）
  const [filtersRestored, setFiltersRestored] = useState(false);
  // 覚えていた絞り込みが無いとき（初めて開いたとき）だけ、表示する月を自動で選ぶ
  const hadSavedFilters = useRef(false);
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(filterKey) ?? "null");
      if (saved) {
        hadSavedFilters.current = true;
        setDocumentTypeFilter(saved.documentTypeFilter);
        setDirectionFilter(saved.directionFilter);
        setInvoiceFilter(saved.invoiceFilter);
        setSearchQuery(saved.searchQuery);
        setPeriodMode(saved.periodMode);
        setFiscalYear(saved.fiscalYear);
        setDateFrom(saved.dateFrom);
        setDateTo(saved.dateTo);
      }
    } catch {
      // 読めなければ既定（今月）のまま
    }
    setFiltersRestored(true);
  }, [filterKey]);
  useEffect(() => {
    if (!filtersRestored) return;
    try {
      sessionStorage.setItem(
        filterKey,
        JSON.stringify({ documentTypeFilter, directionFilter, invoiceFilter, searchQuery, periodMode, fiscalYear, dateFrom, dateTo })
      );
    } catch {
      // 保存できなくても一覧は使える
    }
  }, [filtersRestored, filterKey, documentTypeFilter, directionFilter, invoiceFilter, searchQuery, periodMode, fiscalYear, dateFrom, dateTo]);

  // 画像URL管理（詳細パネル用）
  const [detailImageUrl, setDetailImageUrl] = useState<string | null>(null);
  const [loadingImage, setLoadingImage] = useState(false);

  // 詳細パネルを開いた時に画像URLを取得
  useEffect(() => {
    if (!selectedData?.imagePath) {
      setDetailImageUrl(null);
      return;
    }
    setLoadingImage(true);
    getReceiptImageUrl(selectedData.imagePath)
      .then((url) => setDetailImageUrl(url))
      .catch(() => setDetailImageUrl(null))
      .finally(() => setLoadingImage(false));
  }, [selectedData?.id, selectedData?.imagePath]);

  // 処理中（アップロード直後・OCR待ち）の証憑は発行／受領が未確定のため、
  // 方向タブには振り分けず専用の「処理中」セクションに一時表示する。
  // OCR完了後に発行／受領が確定すると、自動的に該当タブへ移動する。
  const processingReceipts = receipts.filter(
    (r) => r.status === "uploaded" || r.status === "processing"
  );
  // 1枚の写真から分けた証憑のまとまり（写真ごとに、何件目かの順）。2件以上のときだけ
  const photoGroups = new Map<string, ReceiptData[]>();
  for (const r of receipts) {
    if (!r.imagePath) continue;
    photoGroups.set(r.imagePath, [...(photoGroups.get(r.imagePath) ?? []), r]);
  }
  for (const [k, g] of photoGroups) {
    if (g.length < 2) photoGroups.delete(k);
    else g.sort((a, b) => (a.photoIndex ?? 999) - (b.photoIndex ?? 999) || (a.uploadedAt ?? "").localeCompare(b.uploadedAt ?? ""));
  }
  const photoPosition = (r: ReceiptData) => {
    const g = r.imagePath ? photoGroups.get(r.imagePath) : undefined;
    return g ? { index: g.findIndex((x) => x.id === r.id) + 1, count: g.length, group: g } : null;
  };
  /** アップロードから10分たっても読み取りが終わっていない（AIの利用枠切れなどで止まっている） */
  const isStuck = (r: ReceiptData) => !!r.uploadedAt && Date.now() - new Date(r.uploadedAt).getTime() > 10 * 60 * 1000;
  // 処理中を除いた確定済みの証憑（一覧・件数集計の対象）
  // 書類種別固定（明細書タブ等）・除外（受領/発行から明細書を除く等）・区分固定（受領/発行タブ）を
  // ここで先に適用し、「全○件」やステータス集計が区分ごとに正しく分かれるようにする。
  const classifiedReceipts = receipts.filter(
    (r) =>
      r.status !== "uploaded" &&
      r.status !== "processing" &&
      (!lockedDirection || r.direction === lockedDirection) &&
      (!lockedDocType || r.documentType === lockedDocType) &&
      !(excludeDocTypes && r.documentType && excludeDocTypes.includes(r.documentType)) &&
      (!onlyDocTypes || (r.documentType != null && onlyDocTypes.includes(r.documentType)))
  );

  // 要確認の証憑（このタブに無いものも含めた全部。件数の数え方は getReviewCountsByClient と同じ）
  const reviewReasonsOf = (r: ReceiptData) => getReviewReasons(r, r.direction !== "issued");
  const reviewReceipts = review
    ? receipts.filter((r) => r.status !== "uploaded" && r.status !== "processing" && reviewReasonsOf(r).length > 0).sort((a, b) => a.date.localeCompare(b.date))
    : [];
  const typeLabelOf = (r: ReceiptData) => `${r.documentType && r.documentType !== "other" ? documentTypeConfig[r.documentType].label : "書類"}（${r.direction === "issued" ? "発行" : "受領"}）`;
  const waitingReceipts = review ? receipts.filter((r) => r.paymentWait).sort((a, b) => a.date.localeCompare(b.date)) : [];
  const onReviewCount = review?.onCount;
  useEffect(() => {
    if (!receiptsLoading) onReviewCount?.(reviewReceipts.length);
  }, [receiptsLoading, reviewReceipts.length, onReviewCount]);

  // 書類種別ごとの件数（フォルダ・方向フィルター適用前の全件から集計）
  const docTypeCounts = classifiedReceipts.reduce<Record<string, number>>((acc, r) => {
    const key = r.documentType ?? "unknown";
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});

  // Filtered
  // 明細書タブなど書類種別固定時は区分（発行/受領）の概念がないため "all" に固定
  const effectiveDirection = lockedDocType ? "all" : (lockedDirection ?? directionFilter);
  // 初めて開いたとき、今月の証憑が無ければ、証憑のある最新の月を表示する
  // （今月だけを出すと何も表示されず、証憑が無いように見えてしまうため）
  const autoPicked = useRef(false);
  const [autoMonthNote, setAutoMonthNote] = useState<string | null>(null);
  useEffect(() => {
    if (autoPicked.current || !filtersRestored || receiptsLoading || hadSavedFilters.current) return;
    autoPicked.current = true;
    const mine = classifiedReceipts.filter((r) => effectiveDirection === "all" || r.direction === effectiveDirection);
    if (mine.length === 0 || mine.some((r) => r.date >= dateFrom && r.date <= dateTo)) return;
    const latest = mine.reduce((m, r) => (r.date > m ? r.date : m), "");
    const [y, mo] = latest.split("-").map(Number);
    if (!y || !mo) return;
    const mm = String(mo).padStart(2, "0");
    setPeriodMode("month");
    setDateFrom(`${y}-${mm}-01`);
    setDateTo(`${y}-${mm}-${String(new Date(y, mo, 0).getDate()).padStart(2, "0")}`);
    setAutoMonthNote(`今月の証憑が無いため、証憑のある最新の月（${y}年${mo}月）を表示しています。`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtersRestored, receiptsLoading]);

  // 期間以外の絞り込み（区分・書類種別・登録番号・検索）。期間で隠れている件数を数えるためにも使う
  const matchesExceptPeriod = (r: ReceiptData) => {
    if (effectiveDirection !== "all" && r.direction !== effectiveDirection) return false;
    // 書類種別フィルター
    if (documentTypeFilter !== "all") {
      if (r.documentType !== documentTypeFilter) return false;
    }
    // インボイス登録番号フィルター（受領側）
    if (showInvoiceCheck && invoiceFilter !== "all") {
      const ic = checkInvoiceNumber(r.invoiceNumber);
      if (invoiceFilter === "registered" && ic !== "valid") return false;
      if (invoiceFilter === "unregistered" && ic === "valid") return false;
    }
    // テキスト検索（取引先、会社名、支払い方法、金額、メモ等）
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      const paymentLabel = ((r.paymentMethod && paymentMethodConfig[r.paymentMethod]?.label) ?? defaultPaymentConfig.label).toLowerCase();
      if (
        !r.vendor.toLowerCase().includes(q) &&
        !r.id.toLowerCase().includes(q) &&
        !r.date.includes(q) &&
        !String(r.amount).includes(q) &&
        !paymentLabel.includes(q) &&
        !(r.paymentMethod ?? "").toLowerCase().includes(q) &&
        !(r.invoiceNumber || "").toLowerCase().includes(q) &&
        !(r.category || "").toLowerCase().includes(q) &&
        !(r.memo || "").toLowerCase().includes(q)
      )
        return false;
    }
    return true;
  };
  const inPeriod = (r: ReceiptData) => (!dateFrom || r.date >= dateFrom) && (!dateTo || r.date <= dateTo);
  const filtered = classifiedReceipts.filter((r) => matchesExceptPeriod(r) && inPeriod(r));
  // 期間の絞り込みで見えていない証憑（ほかの月にあるもの）。「無い」と見えないよう、件数と移る先を出す
  const hiddenMonths = hiddenMonthsOutside(
    classifiedReceipts.filter(matchesExceptPeriod).map((r) => r.date),
    dateFrom,
    dateTo
  );
  const hiddenCount = hiddenMonths.reduce((n, m) => n + m.count, 0);
  const showMonth = (ym: string) => {
    const { from, to } = monthRange(ym);
    setPeriodMode("month");
    setFiscalYear("");
    setDateFrom(from);
    setDateTo(to);
    setAutoMonthNote(null);
  };
  const showAllPeriods = () => {
    setPeriodMode("none");
    setFiscalYear("");
    setDateFrom("");
    setDateTo("");
    setAutoMonthNote(null);
  };

  return (
    <>
      {review?.slot &&
        !receiptsLoading &&
        createPortal(
          <>
          {lockedDocType === "statement" && (
            <StatementReviewList
              key={id}
              clientId={id}
              canWrite={review.canWrite}
              simple={review.statements.simple}
              token={`${refreshToken ?? 0}:${lineToken}`}
              onOpen={setSelectedReceipt}
              onChanged={refetch}
              onCount={review.statements.onCount}
            />
          )}
          {!(lockedDocType === "statement" && review.statements.only) && (
          <>
            <ReviewList
            clientId={id}
            canWrite={review.canWrite}
            showEmpty={review.showEmpty}
            items={reviewReceipts.map((r) => ({
              id: r.id,
              vendor: r.vendor,
              date: r.date,
              amount: r.amount,
              typeLabel: typeLabelOf(r),
              reasons: reviewReasonsOf(r),
              hasJournal: r.journal !== null,
            }))}
            onOpen={setSelectedReceipt}
            onApproved={refetch}
          />
          <WaitingList
            clientId={id}
            canWrite={review.canWrite}
            items={waitingReceipts.map((r) => ({ id: r.id, vendor: r.vendor, date: r.date, amount: r.amount, typeLabel: typeLabelOf(r) }))}
            onOpen={setSelectedReceipt}
            onChanged={refetch}
          />
          {review.canWrite && receipts.length > 0 && <BulkPayment clientId={id} onOpen={setSelectedReceipt} onChanged={refetch} />}
          </>
          )}
          </>,
          review.slot
        )}
      {/* Page Header */}
      {!hideHeader && (
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <div>
            <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
              <Receipt className="size-6 text-primary" />
              領収書管理
            </h1>
            <p className="text-muted-foreground text-sm mt-1">
              領収書のアップロード・AI読取（OCR）・仕訳化
            </p>
          </div>
        </div>
      )}

      <div>

      {/* Document Type Filter Tabs（明細書など書類種別固定タブでも「全○件」は表示） */}
      {!processingOnly && (
      <div className="flex gap-1.5 mb-4 flex-wrap">
        {/* すべて */}
        <button
          onClick={() => setDocumentTypeFilter("all")}
          className={cn(
            "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-all",
            documentTypeFilter === "all"
              ? "bg-primary text-cream border-primary"
              : "bg-card text-muted-foreground border-border hover:border-primary/40 hover:text-foreground"
          )}
        >
          全{classifiedReceipts.length}件
        </button>
        {/* 各書類種別（書類種別固定タブでは不要・1件以上ある場合のみ表示） */}
        {!lockedDocType && (Object.entries(documentTypeConfig) as [DocumentType, typeof documentTypeConfig[DocumentType]][]).map(([type, cfg]) => {
          const count = docTypeCounts[type] ?? 0;
          if (count === 0) return null;
          const isActive = documentTypeFilter === type;
          return (
            <button
              key={type}
              onClick={() => setDocumentTypeFilter(type)}
              className={cn(
                "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-all",
                isActive
                  ? "bg-primary text-cream border-primary"
                  : "bg-card text-muted-foreground border-border hover:border-primary/40 hover:text-foreground"
              )}
            >
              {cfg.label}
              <span className={cn(
                "rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none",
                isActive ? "bg-white/20 text-cream" : "bg-muted/40 text-muted-foreground"
              )}>
                {count}
              </span>
            </button>
          );
        })}
      </div>
      )}

      {/* Filter Bar */}
      {!processingOnly && (
      <div className="flex flex-wrap items-center justify-between mb-4 gap-4">
        {/* 左側フィルター群（発行/受領・インボイス） */}
        <div className="flex items-center gap-2 flex-wrap">
        {/* 発行/受領フィルター（区分固定時・書類種別固定時は非表示） */}
        {!lockedDirection && !lockedDocType && (
        <div className="inline-flex gap-1 bg-muted/20 p-1 rounded-lg shrink-0">
          {([["all", "すべて"], ["received", "受領"], ["issued", "発行"]] as const).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setDirectionFilter(key)}
              className={cn(
                "px-2.5 py-1 rounded-md text-xs font-bold transition-colors whitespace-nowrap",
                directionFilter === key ? "bg-card text-primary shadow-sm" : "text-muted-foreground hover:text-foreground"
              )}
            >
              {label}
            </button>
          ))}
        </div>
        )}

        {/* インボイス登録番号フィルター（受領＝仕入税額控除の確認用） */}
        {showInvoiceCheck && (
        <div className="inline-flex gap-1 bg-muted/20 p-1 rounded-lg shrink-0">
          {([["all", "インボイス：全て"], ["registered", "適格のみ"], ["unregistered", "未登録のみ"]] as const).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setInvoiceFilter(key)}
              className={cn(
                "px-2.5 py-1 rounded-md text-xs font-bold transition-colors whitespace-nowrap",
                invoiceFilter === key ? "bg-card text-primary shadow-sm" : "text-muted-foreground hover:text-foreground"
              )}
            >
              {label}
            </button>
          ))}
        </div>
        )}
        </div>

        {/* Period filter + search + view toggle */}
        <div className="flex flex-wrap items-center gap-2" onKeyDown={handleBarKeyNav}>
          <select
            value={periodMode === "year" ? fiscalYear : ""}
            onChange={(e) => {
              const v = e.target.value;
              setFiscalYear(v);
              if (!v) { setPeriodMode("none"); setDateFrom(""); setDateTo(""); return; }
              const p = fiscalOptions.find((o) => o.key === v);
              if (!p) return;
              setDateFrom(p.startDate);
              setDateTo(p.endDate);
              setPeriodMode("year");
            }}
            className="px-2 py-1.5 rounded-lg border border-border bg-card text-foreground text-xs"
          >
            <option value="">年度</option>
            {fiscalOptions.map((o) => (
              <option key={o.key} value={o.key}>{o.label}</option>
            ))}
          </select>
          <MonthInput
            allowEmpty wheelFromEmpty wrapperClassName="w-32 shrink-0"
            value={periodMode === "year" ? "" : (dateFrom ? dateFrom.slice(0, 7) : "")}
            onChange={(v) => {
              if (!v) { setPeriodMode("none"); setDateFrom(""); setDateTo(""); return; }
              const [y, m] = v.split("-").map(Number);
              const ld = new Date(y, m, 0).getDate();
              setDateFrom(`${y}-${String(m).padStart(2, "0")}-01`);
              setDateTo(`${y}-${String(m).padStart(2, "0")}-${String(ld).padStart(2, "0")}`);
              setPeriodMode("month");
            }}
            className="px-2 py-1.5 rounded-lg border border-border bg-card text-foreground text-xs w-full pr-7"
          />
          <div className="relative flex-1 sm:flex-none min-w-40">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={`${partnerLabel}・${payLabel}で検索...`}
              className="pl-9 pr-3 py-1.5 rounded-lg border border-border bg-card text-foreground text-sm placeholder:text-muted-foreground w-full sm:w-56"
            />
          </div>
          <div className="flex items-center border border-border rounded-lg overflow-hidden">
            <IconButton unstyled label="画像を並べて表示"
              onClick={() => chooseViewMode("grid")}
              className={cn(
                "p-2 transition-colors cursor-pointer",
                viewMode === "grid"
                  ? "bg-primary text-cream"
                  : "text-muted-foreground hover:bg-muted/30"
              )}
            >
              <Grid3X3 className="size-4" />
            </IconButton>
            <IconButton unstyled label="表で一覧表示"
              onClick={() => chooseViewMode("list")}
              className={cn(
                "p-2 transition-colors cursor-pointer",
                viewMode === "list"
                  ? "bg-primary text-cream"
                  : "text-muted-foreground hover:bg-muted/30"
              )}
            >
              <List className="size-4" />
            </IconButton>
          </div>
        </div>
      </div>
      )}

      {autoMonthNote && !processingOnly && (
        <p className="mb-3 text-xs text-muted-foreground">{autoMonthNote}</p>
      )}

      {/* 期間の絞り込みで見えていない証憑がある */}
      {!processingOnly && !receiptsLoading && hiddenCount > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-info/30 bg-info/10 px-3 py-2 text-xs text-info">
          <CalendarRange className="size-4 shrink-0" />
          <span className="font-bold">
            {periodMode === "year" ? "この年度" : "この月"}のほかに{hiddenCount}件あります:
          </span>
          {hiddenMonths.slice(0, 6).map((m) => (
            <button
              key={m.ym}
              onClick={() => showMonth(m.ym)}
              className="rounded-md border border-info/40 bg-card px-2 py-0.5 font-bold text-info hover:bg-info/10 cursor-pointer"
            >
              {monthLabel(m.ym)}（{m.count}件）
            </button>
          ))}
          {hiddenMonths.length > 6 && <span>ほか{hiddenMonths.length - 6}か月</span>}
          <button onClick={showAllPeriods} className="underline underline-offset-2 font-bold hover:opacity-80 cursor-pointer">
            全期間を表示
          </button>
        </div>
      )}

      {/* Bulk action bar */}
      {!processingOnly && (
      <div className="flex items-center gap-3 mb-4">
        <input
          type="checkbox"
          checked={filtered.length > 0 && selectedIds.size === filtered.length}
          onChange={handleToggleSelectAll}
          className="size-4 cursor-pointer"
        />
        <span className="text-xs text-muted-foreground">
          {selectedIds.size > 0 ? `${selectedIds.size}件選択中` : "全選択"}
        </span>
        {selectedIds.size > 0 && (
          <>
            <Button
              size="sm"
              variant="outline"
              onClick={handleBulkDelete}
              disabled={bulkDeleting}
              className="text-destructive border-destructive/30 hover:bg-destructive/10"
            >
              {bulkDeleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              削除
            </Button>
          </>
        )}
      </div>
      )}

      {/* 処理中セクション（発行／受領が未確定の証憑を一時表示）
          ・通常タブ: インライン表示（区分タブでは hideProcessingSection で抑制）
          ・処理中タブ(processingOnly): このセクションが主役。0件時は専用の空表示。 */}
      {(processingOnly || !hideProcessingSection) && processingReceipts.length > 0 && (
        <div className="mb-4 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4">
          <div className="flex items-center gap-2 mb-3 flex-wrap">
            {processingReceipts.every(isStuck) ? <AlertTriangle className="size-4 text-warning" /> : <Loader2 className="size-4 animate-spin text-warning" />}
            <h3 className="text-sm font-bold text-warning">
              {processingReceipts.every(isStuck) ? "読み取りが止まっている証憑" : "処理中"}（{processingReceipts.length}件）
            </h3>
            <span className="text-xs text-muted-foreground">
              {processingReceipts.some(isStuck)
                ? "AIの読み取りが終わっていない証憑です（AIの利用枠切れなど）。開いて「OCR実行」を押すと、もう一度読み取ります。画像はそのまま見られます。"
                : "AIが内容を読み取り、発行／受領を判定しています。完了すると自動的に各タブへ振り分けられます。"}
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {processingReceipts.map((r) => (
              <button
                key={r.id}
                onClick={() => setSelectedReceipt(r.id)}
                className="flex items-center gap-2 p-2 rounded-lg bg-card border border-border text-left hover:border-primary/30 transition-colors"
              >
                <div className="size-8 rounded bg-muted/30 flex items-center justify-center shrink-0">
                  {isStuck(r) ? <AlertTriangle className="size-4 text-warning" /> : <Loader2 className="size-4 animate-spin text-muted-foreground" />}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-foreground truncate">
                    {r.vendor && r.vendor !== "不明" ? r.vendor : isStuck(r) ? "読み取りが止まっています" : "読み取り中…"}
                  </p>
                  <p className="text-[10px] text-muted-foreground">{formatDate(r.date)}</p>
                </div>
                <Badge variant="warning" className="text-[10px] shrink-0">
                  {statusConfig[r.status].label}
                </Badge>
                <HoverTip label="証憑を表示（画像・読み取り結果）" className="shrink-0">
                  <Eye className="size-4 text-muted-foreground" />
                </HoverTip>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 処理中タブの空状態 */}
      {processingOnly && (
        receiptsLoading ? (
          <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card p-12 text-muted-foreground">
            <Loader2 className="size-5 animate-spin" />
            <span className="text-sm">読み込み中...</span>
          </div>
        ) : processingReceipts.length === 0 ? (
          <Card className="p-12 text-center">
            <p className="text-muted-foreground">処理中の証憑はありません</p>
          </Card>
        ) : null
      )}

      {/* Receipt Cards / List */}
      {!processingOnly && (receiptsLoading ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card p-12 text-muted-foreground">
          <Loader2 className="size-5 animate-spin" />
          <span className="text-sm">読み込み中...</span>
        </div>
      ) : filtered.length === 0 ? (
        processingReceipts.length > 0 ? null : (
          <Card className="p-12 text-center">
            <p className="text-muted-foreground">条件に一致する領収書がありません</p>
          </Card>
        )
      ) : viewMode === "grid" ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filtered.map((receipt) => {
            const sCfg = statusView(receipt);
            const pCfg = (receipt.paymentMethod && paymentMethodConfig[receipt.paymentMethod]) || defaultPaymentConfig;
            const SIcon = sCfg.icon;
            const PIcon = pCfg.icon;

            return (
              <Card
                key={receipt.id}
                className="overflow-hidden hover:shadow-md transition-all hover:border-primary/30 cursor-pointer group"
                onClick={() => openReceipt(receipt)}
                title={receipt.journal ? "仕訳帳で開く" : undefined}
              >
                {/* Thumbnail with document info */}
                <div className="aspect-[4/3] bg-muted/20 flex flex-col items-center justify-center border-b border-border relative p-4">
                  <div className="absolute top-2 left-2 z-10 flex flex-col gap-1" onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" checked={selectedIds.has(receipt.id)} onChange={() => handleToggleSelect(receipt.id)} className="size-4 cursor-pointer" />
                    {receipt.documentType && documentTypeConfig[receipt.documentType] && (
                      <Badge variant={documentTypeConfig[receipt.documentType].variant} className="text-[9px] px-1 py-0">
                        {documentTypeConfig[receipt.documentType].label}
                      </Badge>
                    )}
                  </div>
                  {receipt.ocrRaw?.source === "raqto" ? (
                    <>
                      <FileText className="size-8 text-primary/40 mb-1" />
                      {receipt.ocrRaw.document_number && (
                        <span className="text-xs font-mono text-muted-foreground">{receipt.ocrRaw.document_number}</span>
                      )}
                      <span className="text-sm font-bold text-foreground mt-1 truncate max-w-full">{receipt.vendor}</span>
                      <span className="text-lg font-bold font-mono text-primary mt-0.5">{formatCurrency(receipt.amount)}</span>
                    </>
                  ) : receipt.imagePath && receipt.mimeType?.startsWith("image/") ? (
                    <>
                      {/* 画像の証憑は、カードの段階で中身が分かるよう見本を出す（見えたカードの分だけ読む） */}
                      <ReceiptThumbnail clientId={id} receiptId={receipt.id} alt={receipt.vendor} />
                      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/40 to-transparent px-3 pb-2 pt-8 text-left">
                        <div className="text-sm font-bold text-white truncate">{receipt.vendor}</div>
                        {receipt.amount > 0 && (
                          <div className="text-base font-bold font-mono text-white">{formatCurrency(receipt.amount)}</div>
                        )}
                      </div>
                    </>
                  ) : (
                    <>
                      {receipt.mimeType === "application/pdf" ? (
                        <span className="mb-1 inline-flex flex-col items-center text-muted-foreground/50">
                          <FileText className="size-8" />
                          <span className="text-[10px] font-bold">PDF</span>
                        </span>
                      ) : (
                        <Receipt className="size-8 text-muted-foreground/30 mb-1" />
                      )}
                      <span className="text-sm font-bold text-foreground mt-1 truncate max-w-full">{receipt.vendor}</span>
                      {receipt.amount > 0 && (
                        <span className="text-lg font-bold font-mono text-primary mt-0.5">{formatCurrency(receipt.amount)}</span>
                      )}
                    </>
                  )}
                  {/* 写真の上でも読めるよう、札の下に地の色を敷く */}
                  <div className="absolute top-2 right-2 rounded-full bg-card">
                    <Badge variant={sCfg.variant} className="text-[10px]">
                      <SIcon className="size-3 mr-1" />
                      {sCfg.label}
                    </Badge>
                  </div>
                </div>

                <CardContent className="pt-3 pb-4">
                  <div className="flex items-center gap-1 mb-1 flex-wrap">
                    {receipt.documentType !== "statement" && (
                      <Badge variant={receipt.direction === "issued" ? "accent" : "muted"} className="text-[10px]">
                        {receipt.direction === "issued" ? "発行" : "受領"}
                      </Badge>
                    )}
                    {(() => {
                      const pos = photoPosition(receipt);
                      return pos ? (
                        <Badge variant="info" className="text-[10px]" title="1枚の写真から分けた証憑です">
                          写真 {pos.index}/{pos.count}
                        </Badge>
                      ) : null;
                    })()}
                    {showInvoiceCheck && (() => {
                      const ic = checkInvoiceNumber(receipt.invoiceNumber);
                      // 形式不正は、確かめる前なら「要確認」に集約する。自動で処理済みになったあとも、番号の誤りは見えるようにしておく
                      if (ic === "invalid" && !receipt.confirmed) return null;
                      return (
                        <Badge variant={invoiceCheckConfig[ic].variant} className="text-[10px]">
                          {invoiceCheckConfig[ic].label}
                        </Badge>
                      );
                    })()}
                    {sCfg !== statusConfig.reviewed && getReviewReasons(receipt, showInvoiceCheck).length > 0 && (
                      <Badge variant="warning" className="text-[10px]">
                        <AlertTriangle className="size-3 mr-1" />
                        要確認
                      </Badge>
                    )}
                  </div>
                  <h4 className="text-sm font-bold text-foreground truncate">
                    {receipt.vendor}
                  </h4>
                  <p className="text-xs text-muted-foreground mt-1">
                    {dateText(receipt)}
                  </p>
                  <div className="text-lg font-bold font-mono text-foreground mt-2">
                    <AmountText r={receipt} />
                  </div>
                  <div className="flex flex-wrap items-center justify-between mt-3 gap-2">
                    {/* 明細書に支払方法は無い */}
                    {receipt.statement ? <span /> : (
                      <Badge variant="muted" className="text-[10px]">
                        <PIcon className="size-3 mr-1" />
                        {pCfg.label}
                      </Badge>
                    )}
                    {receipt.category && (
                      <span className="text-[10px] text-muted-foreground">
                        {receipt.category}
                      </span>
                    )}
                    <IconButton
                      label="証憑を表示（画像・読み取り結果）"
                      onClick={(e) => { e.stopPropagation(); setSelectedReceipt(receipt.id); }}
                      className="text-muted-foreground hover:text-primary"
                    >
                      <Eye className="size-4" />
                    </IconButton>
                  </div>
                  {receipt.memo && (
                    <p className="text-[10px] text-muted-foreground mt-2 truncate">
                      {receipt.memo}
                    </p>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      ) : (
        /* List view */
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-muted/20 border-b border-border">
                  <th className="px-2 py-3 w-[40px]" />
                  <th className="text-left px-4 py-3 text-xs font-bold text-muted-foreground uppercase tracking-wider">
                    ID
                  </th>
                  <th className="text-left px-4 py-3 text-xs font-bold text-muted-foreground uppercase tracking-wider">
                    {partnerLabel}
                  </th>
                  <th className="text-left px-4 py-3 text-xs font-bold text-muted-foreground uppercase tracking-wider">
                    日付
                  </th>
                  <th className="text-right px-4 py-3 text-xs font-bold text-muted-foreground uppercase tracking-wider">
                    金額
                  </th>
                  <th className="text-center px-4 py-3 text-xs font-bold text-muted-foreground uppercase tracking-wider">
                    {payLabel}
                  </th>
                  {showInvoiceCheck && (
                    <th className="text-center px-4 py-3 text-xs font-bold text-muted-foreground uppercase tracking-wider">
                      インボイス
                    </th>
                  )}
                  <th className="text-left px-4 py-3 text-xs font-bold text-muted-foreground uppercase tracking-wider">
                    書類種別
                  </th>
                  <th className="text-left px-4 py-3 text-xs font-bold text-muted-foreground uppercase tracking-wider">
                    科目
                  </th>
                  <th className="text-center px-4 py-3 text-xs font-bold text-muted-foreground uppercase tracking-wider">
                    ステータス
                  </th>
                  <th className="w-8 px-2 py-3" />
                  <th className="w-8 px-2 py-3" />
                </tr>
              </thead>
              <tbody>
                {filtered.map((receipt) => {
                  const sCfg = statusView(receipt);
                  const pCfg = (receipt.paymentMethod && paymentMethodConfig[receipt.paymentMethod]) || defaultPaymentConfig;
                  const SIcon = sCfg.icon;
                  const PIcon = pCfg.icon;

                  return (
                    <tr
                      key={receipt.id}
                      className="border-b border-border last:border-0 hover:bg-muted/10 transition-colors cursor-pointer"
                      onClick={() => openReceipt(receipt)}
                      title={receipt.journal ? "仕訳帳で開く" : undefined}
                    >
                      <td className="px-2 py-3 text-center" onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" checked={selectedIds.has(receipt.id)} onChange={() => handleToggleSelect(receipt.id)} className="size-4 cursor-pointer" />
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                        {receipt.id}
                      </td>
                      <td className="px-4 py-3 font-medium text-foreground">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate">{receipt.vendor}</span>
                          {sCfg !== statusConfig.reviewed && getReviewReasons(receipt, showInvoiceCheck).length > 0 && (
                            <Badge variant="warning" className="text-[10px] shrink-0">
                              <AlertTriangle className="size-3 mr-1" />
                              要確認
                            </Badge>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground whitespace-nowrap">
                        {dateText(receipt)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono font-bold whitespace-nowrap">
                        <AmountText r={receipt} />
                      </td>
                      <td className="px-4 py-3 text-center">
                        {!receipt.statement && (
                          <Badge variant="muted" className="text-[10px]">
                            <PIcon className="size-3 mr-1" />
                            {pCfg.label}
                          </Badge>
                        )}
                      </td>
                      {showInvoiceCheck && (() => {
                        const ic = checkInvoiceNumber(receipt.invoiceNumber);
                        return (
                          <td className="px-4 py-3 text-center">
                            {ic === "invalid" && !receipt.confirmed ? (
                              <span className="text-xs text-muted-foreground">-</span>
                            ) : (
                              <Badge variant={invoiceCheckConfig[ic].variant} className="text-[10px]">
                                {invoiceCheckConfig[ic].label}
                              </Badge>
                            )}
                          </td>
                        );
                      })()}
                      <td className="px-4 py-3">
                        {receipt.documentType && documentTypeConfig[receipt.documentType] ? (
                          <Badge variant={documentTypeConfig[receipt.documentType].variant} className="text-[10px]">
                            {documentTypeConfig[receipt.documentType].label}
                          </Badge>
                        ) : (
                          <span className="text-xs text-muted-foreground">-</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground text-xs">
                        {receipt.category || "-"}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <Badge variant={sCfg.variant}>
                          <SIcon className="size-3 mr-1" />
                          {sCfg.label}
                        </Badge>
                      </td>
                      <td className="px-2 py-3">
                        <IconButton
                          label="証憑を表示（画像・読み取り結果）"
                          onClick={(e) => { e.stopPropagation(); setSelectedReceipt(receipt.id); }}
                          className="text-muted-foreground hover:text-primary"
                        >
                          <Eye className="size-4" />
                        </IconButton>
                      </td>
                      <td className="px-2 py-3">
                        <IconButton unstyled label="削除する"
                          onClick={(e) => { e.stopPropagation(); handleDelete(receipt.id); }}
                          disabled={deletingId === receipt.id}
                          className="text-muted-foreground hover:text-destructive transition-colors disabled:opacity-50"
                        >
                          {deletingId === receipt.id ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
                        </IconButton>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      ))}

      {/* Summary */}
      {!processingOnly && (
      <div className="mt-4 flex justify-between items-center text-xs text-muted-foreground">
        {lockedDocType === "statement" ? (
          <>
            <span>{filtered.length}枚の明細書を表示</span>
            <span className="font-mono font-bold text-foreground">
              入金 {formatCurrency(filtered.reduce((s, r) => s + (r.statement?.deposit ?? 0), 0))} ／ 出金 {formatCurrency(filtered.reduce((s, r) => s + (r.statement?.withdrawal ?? 0), 0))}
            </span>
          </>
        ) : (
          <>
            <span>{filtered.length}件の領収書を表示</span>
            <span>
              合計金額:{" "}
              <span className="font-mono font-bold text-foreground">
                {formatCurrency(filtered.reduce((s, r) => s + r.amount, 0))}
              </span>
            </span>
          </>
        )}
      </div>
      )}

      </div>

      {/* Detail Panel (slide-over) */}
      {selectedData && (
        <div className="fixed inset-0 z-50 flex justify-end">
          {/* Backdrop */}
          <div
            className="absolute inset-0 bg-black/30"
            onClick={() => setSelectedReceipt(null)}
          />
          {/* Panel（明細書は行テーブルを置くため幅を広げる） */}
          <div className={cn(
            "relative w-full bg-card border-l border-border shadow-xl overflow-y-auto",
            selectedData.documentType === "statement" ? "max-w-3xl" : "max-w-md"
          )}>
            {/* Header */}
            <div className="sticky top-0 bg-card border-b border-border px-6 py-4 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-lg font-bold text-foreground">
                {selectedData.documentType === "statement" ? "明細書詳細" : "領収書詳細"}
              </h3>
              <IconButton unstyled label="閉じる"
                onClick={() => setSelectedReceipt(null)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="size-5" />
              </IconButton>
            </div>

            <div className="px-6 py-6 space-y-6">
              {/* Receipt image */}
              {selectedData.imagePath && !selectedData.imagePath.startsWith("receipts/") && (
                <div className="rounded-lg border border-border overflow-hidden bg-muted/10">
                  {loadingImage ? (
                    <div className="h-48 flex items-center justify-center">
                      <Loader2 className="size-6 animate-spin text-muted-foreground" />
                    </div>
                  ) : detailImageUrl ? (
                    selectedData.mimeType === "application/pdf" || selectedData.imagePath?.endsWith(".pdf") || selectedData.imagePath?.startsWith("raqto://") ? (
                      <iframe
                        src={detailImageUrl}
                        title="領収書PDF"
                        className="w-full h-96 border-0"
                      />
                    ) : (
                      // 1枚の写真に複数のレシートがあるときは、いま見ているレシートを枠で示す（まわりを暗くする）
                      <div className="relative mx-auto w-fit overflow-hidden">
                        <img src={detailImageUrl} alt="領収書画像" className="block max-h-72 max-w-full" />
                        {selectedData.box && photoPosition(selectedData) && (
                          <div
                            aria-label="このレシートの位置"
                            className="pointer-events-none absolute rounded border-[3px] border-primary"
                            style={{
                              top: `${selectedData.box[0] / 10}%`,
                              left: `${selectedData.box[1] / 10}%`,
                              height: `${(selectedData.box[2] - selectedData.box[0]) / 10}%`,
                              width: `${(selectedData.box[3] - selectedData.box[1]) / 10}%`,
                              boxShadow: "0 0 0 9999px rgba(0,0,0,0.45)",
                            }}
                          />
                        )}
                      </div>
                    )
                  ) : (
                    <div className="h-32 flex items-center justify-center">
                      <Receipt className="size-8 text-muted-foreground/30" />
                    </div>
                  )}
                </div>
              )}

              {/* 同じ写真から分けた証憑 */}
              {(() => {
                const pos = photoPosition(selectedData);
                if (!pos) return null;
                return (
                  <div className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 space-y-2">
                    <p className="text-sm font-bold text-foreground">
                      この写真から分けた証憑：{pos.count}件中 {pos.index}件目
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {pos.group.map((g, k) => (
                        <button
                          key={g.id}
                          onClick={() => setSelectedReceipt(g.id)}
                          className={cn(
                            "rounded-md border px-2 py-1 text-xs transition-colors",
                            g.id === selectedData.id ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card hover:border-primary/50"
                          )}
                        >
                          {k + 1}. {g.vendor && g.vendor !== "不明" ? g.vendor : "読み取り前"}
                          {g.amount ? ` ${formatCurrency(g.amount)}` : ""}
                        </button>
                      ))}
                    </div>
                    {!selectedData.box && (
                      <p className="text-[11px] text-muted-foreground">
                        写真の中の位置は、これから読み取る写真から枠で表示します（この写真は位置を記録する前に読み取りました）。
                      </p>
                    )}
                  </div>
                );
              })()}

              {/* Status badge */}
              {(() => {
                const sCfg = statusView(selectedData);
                const SIcon = sCfg.icon;
                return (
                  <div className="flex items-center gap-2 flex-wrap">
                    <Badge variant={sCfg.variant} className="text-sm px-3 py-1">
                      <SIcon className="size-4 mr-1.5" />
                      {sCfg.label}
                    </Badge>
                    {selectedData.documentType && documentTypeConfig[selectedData.documentType] && (
                      <Badge variant={documentTypeConfig[selectedData.documentType].variant} className="text-sm px-3 py-1">
                        {documentTypeConfig[selectedData.documentType].label}
                      </Badge>
                    )}
                  </div>
                );
              })()}

              {/* 要確認: インボイス形式・OCR読取品質などを横断チェック */}
              {(() => {
                const reasons = getReviewReasons(selectedData, selectedData.direction !== "issued");
                if (reasons.length === 0) return null;
                return (
                  <div className="rounded-lg border border-destructive bg-destructive/10 p-3">
                    <div className="flex items-center gap-1.5 mb-1.5">
                      <AlertTriangle className="size-4 text-destructive" />
                      <span className="text-sm font-bold text-destructive">要確認</span>
                    </div>
                    <ul className="space-y-1">
                      {reasons.map((rs) => (
                        <li key={rs} className="text-xs text-destructive flex items-start gap-1.5">
                          <span className="mt-0.5">・</span>
                          <span>{reviewReasonLabels[rs]}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="text-[10px] text-muted-foreground mt-2">
                      ※ 上部の「編集」から原本を確認して修正してください。処理済みの場合は下部の「処理済みを解除」で編集できるようになります。
                    </p>
                  </div>
                );
              })()}

              {/* 明細書: 取引行の抽出・仕訳化 */}
              {selectedData.documentType === "statement" && (
                <StatementLinesSection
                  receiptId={selectedData.id}
                  subtype={selectedData.statementSubtype}
                  hasFile={!!selectedData.imagePath && !selectedData.imagePath.startsWith("receipts/")}
                  onChanged={() => {
                    refetch();
                    setLineToken((n) => n + 1);
                  }}
                />
              )}

              {/* 発行/受領 区分（AI判定・手動修正可。明細書では非表示） */}
              {selectedData.documentType !== "statement" && (
              <div>
                <label className="text-xs text-muted-foreground block mb-1">区分（AI判定・修正可）</label>
                <div className="inline-flex gap-1 bg-muted/20 p-1 rounded-lg">
                  {([["received", "受領"], ["issued", "発行"]] as const).map(([dir, label]) => (
                    <button
                      key={dir}
                      onClick={() => handleDirectionChange(selectedData.id, dir)}
                      disabled={updatingDirection}
                      className={cn(
                        "px-3 py-1.5 rounded-md text-xs font-bold transition-all",
                        selectedData.direction === dir ? "bg-card text-primary shadow-sm" : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              )}

              {/* Details — 表示モード / 編集モード */}
              {editingOcr ? (
                <div className="space-y-3 bg-muted/10 rounded-lg p-4 border border-primary/20" onKeyDown={handleBarKeyNav}>
                  <div className="flex flex-wrap items-center justify-between mb-1 gap-2">
                    <h4 className="text-sm font-bold text-primary flex items-center gap-1"><Pencil className="size-3.5" /> OCR結果を編集</h4>
                    <IconButton unstyled label="編集をやめる" onClick={() => setEditingOcr(false)} className="text-muted-foreground hover:text-foreground"><X className="size-4" /></IconButton>
                  </div>
                  <div>
                    <label className="text-xs text-muted-foreground">取引先</label>
                    <input
                      className="w-full mt-0.5 px-2 py-1.5 text-sm border border-border rounded bg-background"
                      value={editForm.vendor_name}
                      onChange={(e) => setEditForm((f) => ({ ...f, vendor_name: e.target.value }))}
                    />
                  </div>
                  <div>
                    <label className="text-xs text-muted-foreground">日付</label>
                    <DateInput allowEmpty className="w-full mt-0.5 px-2 py-1.5 text-sm border border-border rounded bg-background"
                      value={editForm.date}
                      onChange={(v) => setEditForm((f) => ({ ...f, date: v }))} />
                  </div>
                  <div>
                    <label className="text-xs text-muted-foreground">通貨</label>
                    <select
                      className="w-full mt-0.5 px-2 py-1.5 text-sm border border-border rounded bg-background"
                      value={editForm.currency}
                      onChange={(e) => setEditForm((f) => ({ ...f, currency: e.target.value }))}
                    >
                      <option value="JPY">JPY（日本円）</option>
                      <option value="USD">USD（米ドル）</option>
                      <option value="EUR">EUR（ユーロ）</option>
                      <option value="GBP">GBP（英ポンド）</option>
                      <option value="CNY">CNY（人民元）</option>
                      <option value="KRW">KRW（韓国ウォン）</option>
                      <option value="TWD">TWD（台湾ドル）</option>
                      <option value="AUD">AUD（豪ドル）</option>
                      <option value="CAD">CAD（カナダドル）</option>
                      <option value="SGD">SGD（シンガポールドル）</option>
                      <option value="THB">THB（タイバーツ）</option>
                    </select>
                  </div>
                  {editForm.currency !== "JPY" ? (
                    <>
                      <div>
                        <label className="text-xs text-muted-foreground">原通貨金額</label>
                        <div className="flex items-center gap-1 mt-0.5">
                          <span className="text-xs text-muted-foreground font-mono">{editForm.currency}</span>
                          <AmountInput
                            allowDecimal
                            className="flex-1 px-2 py-1.5 text-sm border border-border rounded bg-background font-mono text-right"
                            value={editForm.original_amount ? String(editForm.original_amount) : ""}
                            onChange={(v) => setEditForm((f) => ({ ...f, original_amount: parseFloat(v) || 0 }))}
                          />
                        </div>
                      </div>
                      <div>
                        <label className="text-xs text-muted-foreground">為替レート（1 {editForm.currency} = ? JPY）</label>
                        <input
                          type="number"
                          step="0.01"
                          className="w-full mt-0.5 px-2 py-1.5 text-sm border border-border rounded bg-background font-mono"
                          value={editForm.exchange_rate || ""}
                          onChange={(e) => setEditForm((f) => ({ ...f, exchange_rate: parseFloat(e.target.value) || 0 }))}
                        />
                      </div>
                      <div className="bg-primary/5 rounded p-2">
                        <span className="text-xs text-muted-foreground">円換算額</span>
                        <p className="text-lg font-bold font-mono text-primary">
                          ¥{editForm.exchange_rate > 0
                            ? Math.round(editForm.original_amount * editForm.exchange_rate).toLocaleString()
                            : "—"}
                        </p>
                      </div>
                    </>
                  ) : (
                    <div>
                      <label className="text-xs text-muted-foreground">合計金額（税込）</label>
                      <AmountInput
                        className="w-full mt-0.5 px-2 py-1.5 text-sm border border-border rounded bg-background font-mono text-right"
                        value={editForm.amount_total ? String(editForm.amount_total) : ""}
                        onChange={(v) => setEditForm((f) => ({ ...f, amount_total: parseInt(v) || 0 }))}
                      />
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-xs text-muted-foreground">税額</label>
                      <AmountInput
                        className="w-full mt-0.5 px-2 py-1.5 text-sm border border-border rounded bg-background font-mono text-right"
                        value={editForm.tax_amount ? String(editForm.tax_amount) : ""}
                        onChange={(v) => setEditForm((f) => ({ ...f, tax_amount: parseInt(v) || 0 }))}
                      />
                    </div>
                    <div>
                      <label className="text-xs text-muted-foreground">税率 (%)</label>
                      <input
                        type="number"
                        step="0.1"
                        className="w-full mt-0.5 px-2 py-1.5 text-sm border border-border rounded bg-background font-mono"
                        value={editForm.tax_rate || ""}
                        onChange={(e) => setEditForm((f) => ({ ...f, tax_rate: parseFloat(e.target.value) || 0 }))}
                      />
                    </div>
                  </div>
                  <div>
                    <label className="text-xs text-muted-foreground">インボイス番号</label>
                    <input
                      className="w-full mt-0.5 px-2 py-1.5 text-sm border border-border rounded bg-background font-mono"
                      placeholder="T1234567890123"
                      value={editForm.invoice_number}
                      onChange={(e) => setEditForm((f) => ({ ...f, invoice_number: e.target.value }))}
                    />
                  </div>
                  <div className="flex gap-2 pt-1">
                    <Button className="flex-1" onClick={handleSaveOcr} disabled={savingOcr}>
                      {savingOcr ? <Loader2 className="size-4 mr-1 animate-spin" /> : <Save className="size-4 mr-1" />}
                      保存
                    </Button>
                    <Button variant="ghost" onClick={() => setEditingOcr(false)}>キャンセル</Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">ID</span>
                    {selectedData.status !== "journalized" && selectedData.ocrRaw?.source !== "raqto" && (
                      <button onClick={startEditOcr} className="text-xs text-primary hover:underline flex items-center gap-0.5">
                        <Pencil className="size-3" /> 編集
                      </button>
                    )}
                  </div>
                  <p className="font-mono text-sm text-foreground -mt-2">{selectedData.id}</p>
                  <div>
                    <span className="text-xs text-muted-foreground">{selectedData.documentType === "statement" ? "明細の種類" : partnerLabel}</span>
                    <p className="text-sm font-medium text-foreground">{selectedData.vendor}</p>
                  </div>
                  <div>
                    <span className="text-xs text-muted-foreground">{selectedData.statement ? "期間" : "日付"}</span>
                    <p className="text-sm text-foreground">{dateText(selectedData)}</p>
                  </div>
                  <div>
                    <span className="text-xs text-muted-foreground">金額</span>
                    <div className="text-xl font-bold font-mono text-foreground">
                      <AmountText r={selectedData} />
                    </div>
                    {/* 外貨の場合、原通貨情報を表示 */}
                    {selectedData.currency && selectedData.currency !== "JPY" && selectedData.originalAmount && (
                      <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Globe className="size-3" />
                        <span className="font-mono">
                          {selectedData.currency} {selectedData.originalAmount.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                        </span>
                        {selectedData.exchangeRate && (
                          <span>@ {selectedData.exchangeRate}</span>
                        )}
                      </div>
                    )}
                  </div>
                  {selectedData.taxAmount != null && selectedData.taxAmount > 0 && (
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <span className="text-xs text-muted-foreground">税額</span>
                        <p className="text-sm font-mono text-foreground">{formatCurrency(selectedData.taxAmount)}</p>
                      </div>
                      {selectedData.taxRate != null && (
                        <div>
                          <span className="text-xs text-muted-foreground">税率</span>
                          <p className="text-sm font-mono text-foreground">{(selectedData.taxRate * 100).toFixed(1)}%</p>
                        </div>
                      )}
                    </div>
                  )}
                  {/* インボイス番号：受領側は仕入税額控除の判定に重要なため、番号がなくても確認結果を明示 */}
                  {showInvoiceCheck ? (
                    (() => {
                      const ic = checkInvoiceNumber(selectedData.invoiceNumber);
                      // 要確認＝赤、番号なし＝アンバー で注意喚起。適格は通常色。
                      const boxClass =
                        ic === "invalid"
                          ? "border-destructive bg-destructive/10"
                          : ic === "none"
                          ? "border-amber-500 bg-amber-500/10"
                          : "border-border bg-muted/10";
                      const noteClass =
                        ic === "invalid"
                          ? "text-destructive font-medium"
                          : ic === "none"
                          ? "text-warning font-medium"
                          : "text-muted-foreground";
                      return (
                        <div className={cn("rounded-lg border p-3", boxClass)}>
                          <div className="flex flex-wrap items-center justify-between mb-1 gap-2">
                            <span className="text-xs text-muted-foreground">インボイス登録番号</span>
                            <Badge variant={invoiceCheckConfig[ic].variant} className="text-[10px]">
                              {invoiceCheckConfig[ic].label}
                            </Badge>
                          </div>
                          {selectedData.invoiceNumber ? (
                            <p className="text-sm font-mono text-foreground">{selectedData.invoiceNumber}</p>
                          ) : (
                            <p className="text-sm text-muted-foreground">未取得</p>
                          )}
                          <p className={cn("text-[10px] mt-1.5", noteClass)}>
                            {ic === "valid"
                              ? "適格請求書発行事業者の登録番号です。仕入税額控除の対象になります。"
                              : ic === "invalid"
                              ? "番号の形式（T＋13桁）が不正です。原本をご確認ください。"
                              : "登録番号がありません。仕入税額控除には経過措置の適用可否をご確認ください。"}
                          </p>
                        </div>
                      );
                    })()
                  ) : (
                    selectedData.invoiceNumber && (
                      <div>
                        <span className="text-xs text-muted-foreground">インボイス番号</span>
                        <p className="text-sm font-mono text-foreground">{selectedData.invoiceNumber}</p>
                      </div>
                    )
                  )}
                  {review?.canWrite && selectedData.documentType !== "statement" ? (
                    <PaymentField key={selectedData.id} clientId={id} receiptId={selectedData.id} label={payLabel} value={selectedData.paymentMethod} onChanged={refetch} />
                  ) : (
                    <div>
                      <span className="text-xs text-muted-foreground">{payLabel}</span>
                      <p className="text-sm text-foreground">
                        {((selectedData.paymentMethod && paymentMethodConfig[selectedData.paymentMethod]) || defaultPaymentConfig).label}
                      </p>
                    </div>
                  )}
                  {selectedData.category && (
                    <div>
                      <span className="text-xs text-muted-foreground">勘定科目</span>
                      <p className="text-sm text-foreground">{selectedData.category}</p>
                    </div>
                  )}
                </div>
              )}

              {/* 電子帳簿保存法: 取り込んだあと画像が書き換えられていないかの印。「検証」で今の画像と指紋を照らし合わせる */}
              <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4 text-sm">
                <span className="font-bold text-foreground">改ざんの確認</span>
                <ReceiptIntegrityBadge
                  receiptId={selectedData.id}
                  fileHash={selectedData.fileHash ?? null}
                  hashVerifiedAt={selectedData.hashVerifiedAt ?? null}
                  showVerifyButton
                />
                <span className="text-xs text-muted-foreground">取り込んだときの画像から変わっていないかを確かめます（電子帳簿保存法）</span>
              </div>

              {/* Document preview (Raqto source info) */}
              {selectedData.ocrRaw?.source === "raqto" && (
                <div className="border-t border-border pt-4">
                  <h4 className="text-sm font-bold text-foreground mb-3">書類情報</h4>
                  <div className="bg-muted/10 rounded-lg p-4 space-y-2">
                    {selectedData.ocrRaw.document_number && (
                      <div className="flex justify-between text-sm">
                        <span className="text-muted-foreground">書類番号</span>
                        <span className="font-mono text-foreground">{selectedData.ocrRaw.document_number}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">ソース</span>
                      <Badge variant="accent" className="text-[10px]">Raqto受発注</Badge>
                    </div>
                    {selectedData.ocrRaw.subtotal != null && (
                      <div className="flex justify-between text-sm">
                        <span className="text-muted-foreground">小計</span>
                        <span className="font-mono text-foreground">{formatCurrency(selectedData.ocrRaw.subtotal)}</span>
                      </div>
                    )}
                    {selectedData.ocrRaw.tax_amount != null && (
                      <div className="flex justify-between text-sm">
                        <span className="text-muted-foreground">消費税</span>
                        <span className="font-mono text-foreground">{formatCurrency(selectedData.ocrRaw.tax_amount)}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-sm border-t border-border pt-2">
                      <span className="text-muted-foreground font-bold">合計</span>
                      <span className="font-mono font-bold text-foreground">{formatCurrency(selectedData.amount)}</span>
                    </div>
                  </div>
                </div>
              )}

              {/* Line items */}
              {selectedData.items.length > 0 && (
                <div className="border-t border-border pt-4">
                  <h4 className="text-sm font-bold text-foreground mb-3">品目明細</h4>
                  {typeof selectedData.items[0] === "string" ? (
                    /* OCR結果の品目リスト（文字列配列） */
                    <div className="space-y-1">
                      {(selectedData.items as string[]).map((item, idx) => (
                        <div key={idx} className="flex items-start gap-2 text-sm">
                          <span className="text-muted-foreground">•</span>
                          <span className="text-foreground">{item}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    /* Raqto連携の品目構造体 */
                    <div className="overflow-x-auto rounded-lg border border-border">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="bg-muted/20 border-b border-border">
                            <th className="text-left px-3 py-2 font-bold text-muted-foreground">品名</th>
                            <th className="text-right px-3 py-2 font-bold text-muted-foreground">数量</th>
                            <th className="text-right px-3 py-2 font-bold text-muted-foreground">単価</th>
                            <th className="text-right px-3 py-2 font-bold text-muted-foreground">小計</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(selectedData.items as ReceiptItem[]).map((item, idx) => (
                            <tr key={idx} className="border-b border-border last:border-0">
                              <td className="px-3 py-2 text-foreground">{item.item_name}</td>
                              <td className="px-3 py-2 text-right font-mono text-muted-foreground">{item.quantity}</td>
                              <td className="px-3 py-2 text-right font-mono text-muted-foreground">{formatCurrency(item.unit_price)}</td>
                              <td className="px-3 py-2 text-right font-mono font-bold">{formatCurrency(item.subtotal)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* OCR actions */}
              {selectedData.imagePath && !selectedData.imagePath.startsWith("receipts/") && !selectedData.imagePath.startsWith("raqto://") && (
                <div className="border-t border-border pt-4">
                  <h4 className="text-sm font-bold text-foreground mb-3">AI OCR</h4>
                  <div className="space-y-2">
                    {(selectedData.status === "uploaded" || selectedData.status === "processing") && (
                      <Button
                        className="w-full justify-start"
                        onClick={() => handleRunOcr(selectedData.id)}
                        disabled={runningOcr}
                      >
                        {runningOcr ? <Loader2 className="size-4 mr-2 animate-spin" /> : <ScanLine className="size-4 mr-2" />}
                        {runningOcr ? "OCR処理中..." : "OCR実行"}
                      </Button>
                    )}
                    {(selectedData.status === "ocr_done" || selectedData.status === "reviewed") && (
                      <Button
                        className="w-full justify-start"
                        variant="ghost"
                        onClick={() => handleRunOcr(selectedData.id)}
                        disabled={runningOcr}
                      >
                        {runningOcr ? <Loader2 className="size-4 mr-2 animate-spin" /> : <ScanLine className="size-4 mr-2" />}
                        再OCR実行
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {/* AI Journal Suggestion（明細書は行ごとに仕訳化するため非表示） */}
              {selectedData.documentType !== "statement" && (selectedData.status === "ocr_done" || selectedData.status === "reviewed" || selectedData.aiSuggestion) && (
                <div className="border-t border-border pt-4">
                  <h4 className="text-sm font-bold text-foreground mb-3">AI仕訳提案</h4>
                  {selectedData.aiSuggestion ? (
                    <div className="space-y-3">
                      {/* 摘要 */}
                      <div className="bg-muted/10 rounded-lg p-3">
                        <p className="text-xs text-muted-foreground mb-1">摘要</p>
                        <p className="text-sm font-medium text-foreground">{selectedData.aiSuggestion.description}</p>
                      </div>

                      {/* 仕訳明細テーブル */}
                      <div className="overflow-x-auto rounded-lg border border-border">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="bg-primary/5 border-b border-border">
                              <th className="text-left px-3 py-2 font-bold text-muted-foreground">勘定科目</th>
                              <th className="text-right px-3 py-2 font-bold text-muted-foreground">借方</th>
                              <th className="text-right px-3 py-2 font-bold text-muted-foreground">貸方</th>
                            </tr>
                          </thead>
                          <tbody>
                            {selectedData.aiSuggestion.lines.map((line, idx) => (
                              <tr key={idx} className="border-b border-border last:border-0">
                                <td className="px-3 py-2 text-foreground">
                                  {line.account_name}
                                  {line.account_code && <span className="text-muted-foreground ml-1">({line.account_code})</span>}
                                </td>
                                <td className="px-3 py-2 text-right font-mono">
                                  {line.debit_amount > 0 ? formatCurrency(line.debit_amount) : ""}
                                </td>
                                <td className="px-3 py-2 text-right font-mono">
                                  {line.credit_amount > 0 ? formatCurrency(line.credit_amount) : ""}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      {/* 信頼度 + 理由 */}
                      <div className="flex items-center gap-2 text-xs">
                        <span className="text-muted-foreground">信頼度:</span>
                        <Badge variant={selectedData.aiSuggestion.confidence >= 0.8 ? "success" : selectedData.aiSuggestion.confidence >= 0.5 ? "warning" : "destructive"}>
                          {Math.round(selectedData.aiSuggestion.confidence * 100)}%
                        </Badge>
                      </div>
                      {selectedData.aiSuggestion.reasoning && (
                        <p className="text-xs text-muted-foreground bg-muted/10 rounded-lg p-2">
                          {selectedData.aiSuggestion.reasoning}
                        </p>
                      )}

                      {/* 承認・再生成ボタン */}
                      {selectedData.status !== "journalized" && (
                        <div className="flex gap-2">
                          <Button
                            className="flex-1"
                            onClick={() => handleApproveSuggestion(selectedData.id)}
                            disabled={approvingSuggestion}
                          >
                            {approvingSuggestion ? <Loader2 className="size-4 mr-1 animate-spin" /> : <BookOpen className="size-4 mr-1" />}
                            仕訳を作成
                          </Button>
                          <IconButton unstyled label="AIで仕訳の案を作り直す" className={buttonVariants({ variant: "ghost" })}
                            onClick={() => handleGenerateSuggestion(selectedData.id)}
                            disabled={generatingSuggestion}
                          >
                            {generatingSuggestion ? <Loader2 className="size-4 animate-spin" /> : <ScanLine className="size-4" />}
                          </IconButton>
                        </div>
                      )}
                    </div>
                  ) : (
                    <Button
                      className="w-full justify-start"
                      variant="ghost"
                      onClick={() => handleGenerateSuggestion(selectedData.id)}
                      disabled={generatingSuggestion}
                    >
                      {generatingSuggestion ? <Loader2 className="size-4 mr-2 animate-spin" /> : <BookOpen className="size-4 mr-2" />}
                      {generatingSuggestion ? "仕訳提案を生成中..." : "仕訳提案を生成"}
                    </Button>
                  )}
                </div>
              )}

              {/* Status change actions */}
              <div className="border-t border-border pt-4">
                <h4 className="text-sm font-bold text-foreground mb-3">ステータス変更</h4>
                <div className="space-y-2">
                  {selectedData.status === "uploaded" && (
                    <Button
                      className="w-full justify-start"
                      variant="ghost"
                      onClick={() => handleStatusChange(selectedData.id, "ocr_done")}
                      disabled={updatingStatus}
                    >
                      {updatingStatus ? <Loader2 className="size-4 mr-2 animate-spin" /> : <ScanLine className="size-4 mr-2" />}
                      OCR完了にする
                    </Button>
                  )}
                  {(selectedData.status === "ocr_done" || selectedData.status === "uploaded") && (
                    <Button
                      className="w-full justify-start"
                      variant="ghost"
                      onClick={() => handleStatusChange(selectedData.id, "reviewed")}
                      disabled={updatingStatus}
                    >
                      {updatingStatus ? <Loader2 className="size-4 mr-2 animate-spin" /> : <FileCheck className="size-4 mr-2" />}
                      要確認に戻す
                    </Button>
                  )}
                  {(selectedData.status === "reviewed" || selectedData.status === "ocr_done") && (
                    <Button
                      className="w-full justify-start"
                      variant="ghost"
                      onClick={() => handleStatusChange(selectedData.id, "journalized")}
                      disabled={updatingStatus}
                    >
                      {updatingStatus ? <Loader2 className="size-4 mr-2 animate-spin" /> : <BookOpen className="size-4 mr-2" />}
                      処理済みにする
                    </Button>
                  )}
                  {selectedData.status === "journalized" && (
                    <>
                      <Button
                        className="w-full justify-start"
                        variant="ghost"
                        onClick={() => handleStatusChange(selectedData.id, "reviewed")}
                        disabled={updatingStatus}
                      >
                        {updatingStatus ? <Loader2 className="size-4 mr-2 animate-spin" /> : <Pencil className="size-4 mr-2" />}
                        処理済みを解除して編集できるようにする
                      </Button>
                      <p className="text-[10px] text-muted-foreground px-1">
                        ※ 解除すると上部に「編集」が表示され、インボイス番号などを修正できます。作成済みの仕訳は削除されません。
                      </p>
                    </>
                  )}
                </div>
              </div>

              {/* この証憑から作った仕訳（仕訳帳・元帳へ移る） */}
              <ReceiptJournalLinks clientId={id} receiptId={selectedData.id} />

              {/* Delete */}
              <div className="border-t border-border pt-4">
                <Button
                  variant="ghost"
                  className="w-full justify-center text-destructive hover:text-destructive hover:bg-destructive/10"
                  onClick={() => handleDelete(selectedData.id)}
                  disabled={deletingId === selectedData.id}
                >
                  {deletingId === selectedData.id ? <Loader2 className="size-4 mr-2 animate-spin" /> : <Trash2 className="size-4 mr-2" />}
                  この領収書を削除
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// 明細書の取引行セクション（取り込んだときに自動で仕訳になる。残った行だけここで確かめる）
// ---------------------------------------------------------------------------

const subtypeConfig: Record<"bank" | "card" | "other", { label: string; fixed: string }> = {
  bank: { label: "銀行明細", fixed: "普通預金" },
  card: { label: "クレジットカード明細", fixed: "未払金" },
  other: { label: "その他明細", fixed: "現金" },
};

const lineStatusConfig: Record<
  StatementLine["status"],
  { label: string; variant: "muted" | "success" | "warning" }
> = {
  pending: { label: "未仕訳", variant: "warning" },
  journalized: { label: "処理済み", variant: "success" },
  ignored: { label: "除外", variant: "muted" },
};
/** 仕訳にしたが、用途をまだ確かめていない行（要確認ボックスで聞いている） */
const lineReviewStatus = { label: "要確認", variant: "warning" } as const;

function StatementLinesSection({
  receiptId,
  subtype,
  hasFile,
  onChanged,
}: {
  receiptId: string;
  subtype?: "bank" | "card" | "other";
  /** 読み取り直せる写真・PDFがあるか（銀行との連携で届いた明細には無い） */
  hasFile: boolean;
  onChanged?: () => void;
}) {
  const [lines, setLines] = useState<StatementLine[] | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [journalizing, setJournalizing] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    getStatementLines(receiptId)
      .then((ls) => setLines(ls))
      .catch(() => setLines([]));
  };

  useEffect(() => {
    setLines(null);
    setSelected(new Set());
    setError(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [receiptId]);

  const handleExtract = async () => {
    setExtracting(true);
    setError(null);
    try {
      const ls = await extractStatementTransactions(receiptId);
      setLines(ls);
      setSelected(new Set());
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "明細の抽出に失敗しました");
    } finally {
      setExtracting(false);
    }
  };

  const pendingLines = (lines ?? []).filter((l) => l.status === "pending");

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    if (selected.size === pendingLines.length) setSelected(new Set());
    else setSelected(new Set(pendingLines.map((l) => l.id)));
  };

  const handleJournalize = async (ids: string[]) => {
    if (ids.length === 0) return;
    setJournalizing(true);
    setError(null);
    try {
      // 選んだ行は50行ずつ処理する
      const total = { confirmed: 0, review: 0, held: 0 };
      for (let i = 0; i < ids.length; i += 50) {
        const res = await processStatementLines(receiptId, ids.slice(i, i + 50));
        total.confirmed += res.confirmed;
        total.review += res.review;
        total.held += res.held;
      }
      if (total.held > 0) {
        setError(`${total.confirmed + total.review}件を仕訳にしました。${total.held}件は仕訳にできませんでした（理由は行の下に出ています）。`);
      }
      setSelected(new Set());
      load();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "仕訳化に失敗しました");
    } finally {
      setJournalizing(false);
    }
  };

  const handleIgnore = async (id: string, ignore: boolean) => {
    try {
      await setStatementLineStatus(id, ignore ? "ignored" : "pending");
      load();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "更新に失敗しました");
    }
  };

  const sc = subtypeConfig[subtype ?? "other"];

  return (
    <div className="border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between mb-3 gap-2">
        <h4 className="text-sm font-bold text-foreground flex items-center gap-1.5">
          <FileSpreadsheet className="size-4 text-primary" />
          明細から取引を抽出・仕訳化
        </h4>
        {hasFile && lines !== null && lines.length > 0 && (
          <button
            onClick={handleExtract}
            disabled={extracting}
            className="text-xs text-primary hover:underline flex items-center gap-0.5 disabled:opacity-50"
          >
            {extracting ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
            再抽出
          </button>
        )}
      </div>

      {/* 種別・固定側の注記 */}
      <div className="text-[11px] text-muted-foreground mb-3 bg-muted/10 rounded-md px-3 py-2">
        種別: <span className="font-bold text-foreground">{sc.label}</span> ／ 相手勘定の固定側:{" "}
        <span className="font-bold text-foreground">{sc.fixed}</span>
        <span className="block mt-0.5">仕訳は自動で作り、処理済みにします。用途の分からない行だけ、要確認ボックスで質問します。</span>
      </div>

      {error && (
        <div className="text-xs text-destructive bg-destructive/10 rounded-md px-3 py-2 mb-3 whitespace-pre-wrap">
          {error}
        </div>
      )}

      {lines === null ? (
        <div className="h-16 flex items-center justify-center">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : lines.length === 0 ? (
        <div className="text-center py-4">
          <p className="text-xs text-muted-foreground mb-3">
            まだ明細を抽出していません。OCRで取引行を読み取ります。
          </p>
          <Button onClick={handleExtract} disabled={extracting} className="justify-center">
            {extracting ? <Loader2 className="size-4 mr-2 animate-spin" /> : <Sparkles className="size-4 mr-2" />}
            {extracting ? "抽出中..." : "明細を抽出"}
          </Button>
        </div>
      ) : (
        <>
          {/* 一括操作バー */}
          {pendingLines.length > 0 && (
            <div className="flex items-center justify-between mb-2 gap-2 flex-wrap">
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
                <input
                  type="checkbox"
                  checked={selected.size === pendingLines.length && pendingLines.length > 0}
                  onChange={toggleAll}
                  className="size-3.5 cursor-pointer"
                />
                {selected.size > 0 ? `${selected.size}件選択中` : "未仕訳を全選択"}
              </label>
              <div className="flex items-center gap-2">
                {selected.size > 0 && (
                  <Button
                    onClick={() => handleJournalize([...selected])}
                    disabled={journalizing}
                    className="h-8 text-xs"
                  >
                    {journalizing ? <Loader2 className="size-3.5 mr-1.5 animate-spin" /> : <Check className="size-3.5 mr-1.5" />}
                    選択を仕訳にする
                  </Button>
                )}
                <Button
                  variant="ghost"
                  onClick={() => handleJournalize(pendingLines.map((l) => l.id))}
                  disabled={journalizing}
                  className="h-8 text-xs"
                >
                  全て仕訳にする
                </Button>
              </div>
            </div>
          )}

          {/* 明細行テーブル */}
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-xs">
              <thead>
                <tr className="bg-muted/20 border-b border-border">
                  <th className="w-8 px-2 py-2"></th>
                  <th className="text-left px-2 py-2 font-bold text-muted-foreground">日付</th>
                  <th className="text-left px-2 py-2 font-bold text-muted-foreground">摘要</th>
                  <th className="text-right px-2 py-2 font-bold text-muted-foreground">入金</th>
                  <th className="text-right px-2 py-2 font-bold text-muted-foreground">出金</th>
                  <th className="text-center px-2 py-2 font-bold text-muted-foreground">状態</th>
                  <th className="w-8 px-2 py-2"></th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => {
                  const isDeposit = l.direction === "deposit";
                  const abs = Math.abs(l.amount);
                  const st = l.status === "journalized" && l.needs_review ? lineReviewStatus : lineStatusConfig[l.status];
                  return (
                    <tr
                      key={l.id}
                      className={cn(
                        "border-b border-border last:border-0",
                        l.status === "ignored" && "opacity-50"
                      )}
                    >
                      <td className="px-2 py-2 text-center">
                        {l.status === "pending" && (
                          <input
                            type="checkbox"
                            checked={selected.has(l.id)}
                            onChange={() => toggle(l.id)}
                            className="size-3.5 cursor-pointer"
                          />
                        )}
                      </td>
                      <td className="px-2 py-2 text-foreground whitespace-nowrap">
                        {l.line_date ?? "—"}
                      </td>
                      <td className="px-2 py-2 text-foreground">
                        <span className="block">{l.description || "—"}</span>
                        {l.counterparty && (
                          <span className="block text-[10px] text-muted-foreground">{l.counterparty}</span>
                        )}
                        {l.note && l.status !== "journalized" && <span className="block text-[11px] text-warning">{l.note}</span>}
                      </td>
                      <td className="px-2 py-2 text-right font-mono text-success">
                        {isDeposit ? formatCurrency(abs) : ""}
                      </td>
                      <td className="px-2 py-2 text-right font-mono text-foreground">
                        {!isDeposit ? formatCurrency(abs) : ""}
                      </td>
                      <td className="px-2 py-2 text-center">
                        <Badge variant={st.variant} className="text-[10px] whitespace-nowrap">{st.label}</Badge>
                      </td>
                      <td className="px-2 py-2 text-center">
                        {l.status === "pending" && (
                          <IconButton unstyled label="除外する"
                            onClick={() => handleIgnore(l.id, true)}
                            className="text-muted-foreground hover:text-destructive"
                          >
                            <Ban className="size-3.5" />
                          </IconButton>
                        )}
                        {l.status === "ignored" && (
                          <IconButton unstyled label="除外を解除する"
                            onClick={() => handleIgnore(l.id, false)}
                            className="text-muted-foreground hover:text-primary"
                          >
                            <RefreshCw className="size-3.5" />
                          </IconButton>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

/** 証憑から作った仕訳の一覧。クリックで仕訳帳を開き、仕訳の詳細から元帳へも移れる */
function ReceiptJournalLinks({ clientId, receiptId }: { clientId: string; receiptId: string }) {
  const [entries, setEntries] = useState<ReceiptJournalRef[] | null>(null);
  useEffect(() => {
    let alive = true;
    setEntries(null);
    getJournalEntriesForReceipt(receiptId)
      .then((e) => alive && setEntries(e))
      .catch(() => alive && setEntries([]));
    return () => {
      alive = false;
    };
  }, [receiptId]);

  if (!entries || entries.length === 0) return null;
  return (
    <div className="border-t border-border pt-4">
      <h4 className="text-sm font-bold text-foreground mb-2">この証憑の仕訳</h4>
      <ul className="space-y-1.5">
        {entries.map((e) => (
          <li key={e.id}>
            <JournalLink
              clientId={clientId}
              entryId={e.id}
              date={e.entryDate}
              className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm hover:bg-primary/5 hover:border-primary/40"
              title="仕訳帳で開く（仕訳の詳細から科目をクリックすると総勘定元帳へ移れます）"
            >
              <BookOpen className="size-4 text-primary shrink-0" />
              <span className="whitespace-nowrap">{formatDate(e.entryDate)}</span>
              <span className="truncate flex-1">{e.description}</span>
              {e.needsReview && <Badge variant="warning">要確認</Badge>}
              <span className="text-xs text-primary whitespace-nowrap">仕訳帳で開く →</span>
            </JournalLink>
          </li>
        ))}
      </ul>
    </div>
  );
}
