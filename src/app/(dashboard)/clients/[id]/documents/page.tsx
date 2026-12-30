"use client";

import { AiInbox } from "@/components/ai-inbox/ai-inbox";
import { BankLinkPanel } from "@/components/bank-link/bank-link-panel";
import { pushInboxHandoff } from "@/lib/inbox-handoff";
import { useClientRole } from "@/lib/use-client-role";
import { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { useDisplayMode } from "@/lib/simple/display-mode";
import { simplePageTitle } from "@/lib/simple/menu";
import {
  FileCheck,
  Receipt,
  FileText,
  FileSpreadsheet,
  ClipboardList,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ReceiptsPageContent, type ReceiptData } from "../receipts/content";
import { useAuth } from "@/components/providers/auth-provider";
import { noteReviewCount } from "@/lib/review-count";
import { noteSimpleReceipts, noteSimpleStatementLines } from "@/lib/simple/use-simple-work";
import { InvoicesPageContent } from "../invoices/content";
import { runFullRaqtoSync, type RaqtoSyncResult } from "@/actions/raqto-sync";
import { Button } from "@/components/ui/button";
import { RefreshCw } from "lucide-react";

type DocumentTab = "issued" | "received" | "orders" | "statements";

const tabs: { key: DocumentTab; label: string; icon: typeof Receipt }[] = [
  { key: "issued", label: "領収書・請求書（発行）", icon: FileText },
  { key: "received", label: "領収書・請求書（受領）", icon: Receipt },
  { key: "orders", label: "受発注書類", icon: ClipboardList },
  { key: "statements", label: "明細書", icon: FileSpreadsheet },
];

// 受発注まわりの書類種別（発注書・受領書・見積書・納品書・契約書）は専用タブに集約する
const ORDER_DOC_TYPES = [
  "purchase_order",
  "goods_receipt",
  "estimate",
  "delivery_note",
  "contract",
] as const;

function SectionHeading({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="text-base font-bold text-foreground border-l-4 border-primary pl-3 mb-4 mt-2">
      {children}
    </h2>
  );
}

/**
 * 証憑ドラッグ&ドロップアップロードゾーン。
 * アップロード後はAI-OCRが自動で書類種別（領収書/請求書/受領書/発注書等）と
 * 発行/受領を判定し、該当タブに振り分けられる。
 */
export default function DocumentsPage() {
  const { id } = useParams<{ id: string }>();
  const clientRole = useClientRole(id);
  const [activeTab, setActiveTab] = useState<DocumentTab>("issued");
  const { simple } = useDisplayMode();
  // 「機能を探す」などから ?tab=received のように直接開けるようにする（この画面を開いたまま、左のメニューで別のタブへ移るときも）
  const tabParam = useSearchParams().get("tab");
  useEffect(() => {
    setActiveTab(tabs.find((t) => t.key === tabParam)?.key ?? "issued");
  }, [tabParam]);
  // アップロード完了時にインクリメントし、タブ内容を再マウントして一覧を再取得させる
  const [refreshKey, setRefreshKey] = useState(0);

  // 顧問先の人には、いちばん上に「確かめる書類」をまとめて出す（左のメニューの赤い数字と同じもの）。
  // 「明細書」のタブには「確かめる明細」も出す。かんたん画面の「銀行・カード明細」は別の作業なので、明細だけにする
  const { user } = useAuth();
  const [reviewSlot, setReviewSlot] = useState<HTMLDivElement | null>(null);
  const receiptsCache = useRef<{ clientId: string; rows: ReceiptData[] } | null>(null);
  const onCount = useCallback(
    (n: number) => {
      noteReviewCount(id, n);
      noteSimpleReceipts(id, n);
    },
    [id]
  );
  const onLineCount = useCallback((n: number) => noteSimpleStatementLines(id, n), [id]);
  const review =
    user?.role === "client"
      ? { slot: reviewSlot, canWrite: clientRole?.canWrite ?? false, showEmpty: simple, onCount, statements: { only: simple, simple, onCount: onLineCount } }
      : undefined;

  // Raqto受発注からの証憑取込
  const [raqtoSyncing, setRaqtoSyncing] = useState(false);
  const [raqtoResult, setRaqtoResult] = useState<RaqtoSyncResult | null>(null);

  const handleRaqtoSync = async () => {
    setRaqtoSyncing(true);
    setRaqtoResult(null);
    try {
      const result = await runFullRaqtoSync(id);
      setRaqtoResult(result);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      setRaqtoResult({
        success: false,
        syncedAt: new Date().toISOString(),
        counts: { partners: 0, salesOrders: 0, purchaseOrders: 0, payments: 0, receipts: 0, documents: 0, statusUpdates: 0 },
        errors: [e instanceof Error ? e.message : "Raqto取込に失敗しました"],
      });
    } finally {
      setRaqtoSyncing(false);
    }
  };

  return (
    <>
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between mb-6 gap-4">
        <div>
          <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
            <FileCheck className="size-6 text-primary" />
            {simple ? simplePageTitle("documents", activeTab) : "証憑管理"}
          </h1>
          <p className="text-muted-foreground text-sm mt-1">
            {simple && activeTab === "statements"
              ? "銀行やカードの明細を取り込み、帳簿に入っているかを確かめます。"
              : "領収書・請求書を「発行（自社）／受領（取引先）」に分けて管理。発行タブから請求書を新規作成・発行できます。"}
          </p>
        </div>
        <Button variant="outline" onClick={handleRaqtoSync} disabled={raqtoSyncing} className="shrink-0">
          <RefreshCw className={cn("size-4 mr-1.5", raqtoSyncing && "animate-spin")} />
          {raqtoSyncing ? "取込中..." : "Raqtoから取込"}
        </Button>
      </div>

      {/* Raqto取込結果 */}
      {raqtoResult && (
        <div
          className={cn(
            "mb-4 rounded-lg border px-4 py-2.5 text-xs",
            raqtoResult.success
              ? "border-border bg-muted/10 text-muted-foreground"
              : "border-destructive/30 bg-destructive/5 text-destructive"
          )}
        >
          {raqtoResult.success && (
            <span>
              Raqto受発注から取込みました — 請求書(受注): {raqtoResult.counts.salesOrders}件 / 領収書: {raqtoResult.counts.receipts}件 / 証憑（発注書・納品書・契約書）: {raqtoResult.counts.documents}件 / ステータス更新: {raqtoResult.counts.statusUpdates}件
            </span>
          )}
          {raqtoResult.errors.map((err, i) => (
            <p key={i}>{err}</p>
          ))}
        </div>
      )}

      <div ref={setReviewSlot} />

      {/* 仕訳入力と同じ「AIで取り込む」の箱。何を入れても、AIが種類を見分けて処理する。
          通帳・カード明細・表の仕訳の候補は、仕訳入力の画面に預けてそこで確かめる */}
      <div className="mb-6">
        <AiInbox
          clientId={id}
          canWrite={clientRole?.canWrite ?? true}
          candidatesHref={`/clients/${id}/journals`}
          onTable={(kind, file, table) => {
            pushInboxHandoff(id, { type: "table", kind, fileName: file.name, table });
          }}
          onProcessed={() => setRefreshKey((k) => k + 1)}
        />
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 mb-6 overflow-x-auto border-b border-border pb-px">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            onClick={() => {
              setActiveTab(tab.key);
              // 開いているタブをURLにも残す（仕訳帳へ移って「証憑に戻る」で戻ったとき、同じタブを開くため）
              const u = new URL(window.location.href);
              u.searchParams.set("tab", tab.key);
              // 1つ目は null にする（Next の状態をそのまま渡すと、見出しと左のメニューにタブの変更が伝わらない）
              window.history.replaceState(null, "", u.toString());
            }}
            className={cn(
              "flex items-center gap-1.5 px-4 py-2 text-sm font-bold transition-colors whitespace-nowrap border-b-2 -mb-px cursor-pointer",
              activeTab === tab.key
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            <tab.icon className="size-4" />
            {tab.label}
          </button>
        ))}
      </div>

      {/* ===== 発行（自社）: 請求書 + 領収書 ===== */}
      {activeTab === "issued" && (
        <div className="space-y-10">
          <section>
            <SectionHeading>請求書（発行）</SectionHeading>
            <InvoicesPageContent hideHeader lockedDirection="sales" />
          </section>
          <section>
            <SectionHeading>領収書（発行）</SectionHeading>
            {/* 処理中（発行/受領 未確定）の証憑はどちらのタブでも確認できるよう表示する */}
            <ReceiptsPageContent
              hideHeader
              lockedDirection="issued"
              excludeDocTypes={["statement", ...ORDER_DOC_TYPES]}
              refreshToken={refreshKey}
              review={review}
              cache={receiptsCache}
            />
          </section>
        </div>
      )}

      {/* ===== 受領（取引先）: 請求書 + 領収書 ===== */}
      {activeTab === "received" && (
        <div className="space-y-10">
          <section>
            <SectionHeading>請求書（受領）</SectionHeading>
            <InvoicesPageContent hideHeader lockedDirection="purchase" />
          </section>
          <section>
            <SectionHeading>領収書（受領）</SectionHeading>
            <ReceiptsPageContent
              hideHeader
              lockedDirection="received"
              excludeDocTypes={["statement", ...ORDER_DOC_TYPES]}
              refreshToken={refreshKey}
              review={review}
              cache={receiptsCache}
            />
          </section>
        </div>
      )}

      {/* ===== 受発注書類: 発注書・受領書・見積書・納品書・契約書 ===== */}
      {activeTab === "orders" && (
        <ReceiptsPageContent
          hideHeader
          onlyDocTypes={[...ORDER_DOC_TYPES]}
          refreshToken={refreshKey}
          review={review}
          cache={receiptsCache}
        />
      )}

      {/* ===== 明細書 ===== */}
      {activeTab === "statements" && <BankLinkPanel clientId={id} canWrite={clientRole?.canWrite ?? false} onChanged={() => setRefreshKey((k) => k + 1)} />}
      {activeTab === "statements" && (
        <ReceiptsPageContent
          hideHeader
          lockedDocType="statement"
          hideProcessingSection
          refreshToken={refreshKey}
          review={review}
          cache={receiptsCache}
        />
      )}
    </>
  );
}
