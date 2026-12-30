"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ChevronRight, CheckCircle, Loader2, CalendarClock, Wallet, Layers, Receipt, CreditCard, TrendingUp, ListChecks } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { useData } from "@/lib/use-data";
import { getReviewCountsByClient } from "@/actions/receipts";
import { noteReviewCount } from "@/lib/review-count";
import { getPendingWorkByClient, type PendingWork } from "@/actions/dashboard";
import { getTaxCalendar, getClients } from "@/actions/clients";
import { getInvoiceStatusByClient, getPayableStatusByClient } from "@/actions/invoices";
import { getBalanceSummary, type BalanceSummary } from "@/actions/ledgers";
import { getExecutiveSummary, type ExecutiveSummary, type MonthPoint } from "@/actions/executive-summary";
import { cn, formatDate, formatCurrency } from "@/lib/utils";
import { switchCompany, useAuth } from "@/components/providers/auth-provider";
import { selectClient, useSelectedClient } from "@/lib/selected-client";
import { getAssetSuggestions } from "@/actions/asset-suggestions";
import { IncomeSummary } from "@/components/dashboard/income-summary";
import { useDisplayMode } from "@/lib/simple/display-mode";
import { SimpleHome } from "@/components/simple/simple-home";
import { Skeleton } from "@/components/simple/parts";

const EMPTY_BALANCE: BalanceSummary = {
  accountBalances: [],
  cashTotal: 0,
  subAccountBalances: [],
};

// 残高を絶対値で表示し、正常残高と逆向きのときは「貸方残／借方残」タグを添える。
// （マイナス表記は使わない方針）
function BalanceAmount({ balance, debitNormal }: { balance: number; debitNormal: boolean }) {
  // debitNormal科目が負＝貸方残、貸方正科目が負＝借方残
  const reverseLabel = debitNormal ? "貸方残" : "借方残";
  return (
    <span className="text-sm font-medium text-foreground tabular-nums shrink-0">
      {formatCurrency(Math.abs(balance))}
      {balance < 0 && (
        <span className="ml-1 text-[10px] font-normal text-destructive">{reverseLabel}</span>
      )}
    </span>
  );
}

// 月次推移の簡易ラインチャート（売上・利益）。ホバーで各月の金額を表示。
function MonthlyTrendChart({ months }: { months: MonthPoint[] }) {
  const W = 560;
  const H = 170;
  const PAD_L = 10;
  const PAD_R = 10;
  const PAD_T = 12;
  const PAD_B = 20;

  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const values = months.flatMap((m) => [m.sales, m.profit]);
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const range = max - min || 1;

  const x = (i: number) => PAD_L + (i * (W - PAD_L - PAD_R)) / Math.max(months.length - 1, 1);
  const y = (v: number) => PAD_T + (H - PAD_T - PAD_B) * (1 - (v - min) / range);
  const points = (key: "sales" | "profit") => months.map((m, i) => `${x(i)},${y(m[key])}`).join(" ");

  // マウス位置から最寄りの月を求める（viewBox座標に変換）
  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const xView = ((e.clientX - rect.left) / rect.width) * W;
    const step = (W - PAD_L - PAD_R) / Math.max(months.length - 1, 1);
    const idx = Math.round((xView - PAD_L) / step);
    setHoverIdx(idx >= 0 && idx < months.length ? idx : null);
  };

  const hovered = hoverIdx !== null ? months[hoverIdx] : null;
  // ツールチップが左右にはみ出さないよう位置を調整
  const tooltipLeftPct = hoverIdx !== null ? (x(hoverIdx) / W) * 100 : 0;
  const tooltipAlign =
    tooltipLeftPct < 18 ? "translateX(0)" : tooltipLeftPct > 82 ? "translateX(-100%)" : "translateX(-50%)";

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        role="img"
        aria-label="売上・利益の月次推移"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverIdx(null)}
      >
        {/* ゼロライン */}
        <line x1={PAD_L} y1={y(0)} x2={W - PAD_R} y2={y(0)} stroke="var(--color-border)" strokeWidth="1" />
        {/* ホバー中の月のガイドライン */}
        {hoverIdx !== null && (
          <line
            x1={x(hoverIdx)}
            y1={PAD_T}
            x2={x(hoverIdx)}
            y2={H - PAD_B}
            stroke="var(--color-muted-foreground)"
            strokeWidth="1"
            strokeDasharray="3 3"
          />
        )}
        {/* 売上 */}
        <polyline points={points("sales")} fill="none" stroke="var(--color-primary)" strokeWidth="2.5" strokeLinejoin="round" />
        {/* 利益 */}
        <polyline points={points("profit")} fill="none" stroke="var(--color-warning)" strokeWidth="2" strokeLinejoin="round" strokeDasharray="1 0" />
        {months.map((m, i) => (
          <g key={m.month}>
            <circle cx={x(i)} cy={y(m.sales)} r={hoverIdx === i ? 4.5 : 3} fill="var(--color-primary)" />
            <circle cx={x(i)} cy={y(m.profit)} r={hoverIdx === i ? 4 : 2.5} fill="var(--color-warning)" />
            <text
              x={x(i)}
              y={H - 6}
              textAnchor="middle"
              fontSize="9"
              fontWeight={hoverIdx === i ? "bold" : "normal"}
              fill={hoverIdx === i ? "var(--color-foreground)" : "var(--color-muted-foreground)"}
            >
              {m.label}
            </text>
          </g>
        ))}
      </svg>

      {/* ホバーツールチップ（金額表示） */}
      {hovered && (
        <div
          className="pointer-events-none absolute top-0 z-10 rounded-lg border border-border bg-card px-3 py-2 text-xs shadow-lg whitespace-nowrap"
          style={{ left: `${tooltipLeftPct}%`, transform: tooltipAlign }}
        >
          <p className="font-bold text-foreground mb-1">{hovered.label}</p>
          <p className="flex items-center gap-1.5 text-muted-foreground tabular-nums">
            <span className="inline-block size-2 rounded-full bg-primary" />
            売上 <span className="font-bold text-foreground">{formatCurrency(hovered.sales)}</span>
          </p>
          <p className="flex items-center gap-1.5 text-muted-foreground tabular-nums">
            <span className="inline-block size-2 rounded-full bg-warning" />
            利益 <span className="font-bold text-foreground">{formatCurrency(hovered.profit)}</span>
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * 「未処理の作業」に出す種類。
 * どれも処理すれば数が減って消えるものだけを載せる。
 * why はなぜ放置してはいけないかを一言で示す（数字だけでは動機が伝わらない）。
 */
const PENDING_KINDS: {
  key: string;
  label: string;
  why: string;
  count: (w: PendingWork) => number;
  href: (clientId: string, isFirm: boolean) => string;
}[] = [
  {
    key: "journals",
    label: "要確認の仕訳",
    why: "決算書の集計に入りません",
    count: (w) => w.needsReviewJournals,
    // 要確認の仕訳の一覧は仕訳帳にある（仕訳入力の画面には、AIの質問の箱しか無い）
    href: (id) => `/clients/${id}/ledgers?tab=journal&filter=review`,
  },
  {
    key: "statement",
    label: "未仕訳の銀行・カード明細",
    why: "取り込んだまま仕訳になっていません",
    count: (w) => w.pendingStatementLines,
    // 顧問先の人には、証憑管理の明細書のいちばん上に、確かめる明細の一覧がある
    href: (id, isFirm) => (isFirm ? `/clients/${id}/receipts` : `/clients/${id}/documents?tab=statements`),
  },
  {
    key: "assets",
    label: "固定資産に登録するもの",
    why: "10万円以上の買い物をAIが見つけました",
    count: (w) => w.assetSuggestions,
    href: (id) => `/clients/${id}/assets`,
  },
];

/** 顧問先の人が「かんたん画面」を選んでいるときだけ、かんたんなホームを出す */
export default function DashboardPage() {
  const { simple, pending } = useDisplayMode();
  if (pending) return <Skeleton rows={4} />;
  return simple ? <SimpleHome /> : <ProDashboard />;
}

function ProDashboard() {
  const { data: allReviewCounts, loading: loadingReview } = useData(getReviewCountsByClient, []);
  const { data: allPendingWork, loading: loadingPending, refetch: refetchPending } = useData(getPendingWorkByClient, []);
  const { data: allTaxItems, loading: loadingTax } = useData(getTaxCalendar, []);
  const { data: allInvoiceStatus, loading: loadingInvoice } = useData(getInvoiceStatusByClient, []);
  const { data: allPayableStatus, loading: loadingPayable } = useData(getPayableStatusByClient, []);

  // 見ている会社
  const { data: clients, loading: clientsLoading } = useData(getClients, []);
  const { user, loading: authLoading } = useAuth();
  // 顧問先のユーザーはログイン中の会社、事務所の人は左のメニューの「選択中の顧問先」と同じ会社を出す
  const savedClient = useSelectedClient(user?.id ?? null);
  const wanted = user?.role === "client" ? user.clientId : savedClient;
  const selectedClient = authLoading ? "" : clients.find((c) => c.id === wanted)?.id ?? clients[0]?.id ?? "";

  // 作業のカードに出す会社。顧問先のユーザーは、いつも選んでいる会社だけ。
  // 税理士事務所は、顧問先全体を見渡すのが仕事なので「すべて」から始め、会社を選んだらその会社だけにする
  const isFirm = !authLoading && !!user && user.role !== "client";
  const [showAll, setShowAll] = useState(true);
  // 左のメニューで顧問先を選び直したときも、その会社だけにする（最初に決まったときは「すべて」のまま）
  const [shownClient, setShownClient] = useState("");
  if (selectedClient && selectedClient !== shownClient) {
    setShownClient(selectedClient);
    if (shownClient) setShowAll(false);
  }
  const only = isFirm && showAll ? null : selectedClient;
  // どの会社を出すか決まるまでは、読み込み中にする（別の会社の件数を一瞬でも出さない）
  const waiting = authLoading || (only === "" && (clientsLoading || clients.length > 0));
  const isShown = (r: { client_id?: string | null }) => only === null || !r.client_id || r.client_id === only;

  function changeCompany(id: string) {
    // 顧問先のユーザーは、左のメニューの「選択中の会社」も一緒に切り替える
    if (user?.role === "client") {
      if (id !== user.clientId) switchCompany(user.id, id, "/dashboard");
      return;
    }
    selectClient(user?.id ?? null, id);
    setShowAll(false);
  }

  // 見ている会社の仕訳から固定資産らしいものを探し、見つかれば「未処理の作業」に出す（読み込みは待たせない）
  useEffect(() => {
    if (!selectedClient) return;
    let alive = true;
    getAssetSuggestions(selectedClient).then((r) => {
      if (alive && r.ok && r.data.items.length > 0) refetchPending();
    });
    return () => {
      alive = false;
    };
  }, [selectedClient, refetchPending]);

  const reviewCounts = allReviewCounts.filter(isShown);
  // 残っている件数の印は、顧問先の人の画面だけ赤にする（税理士事務所の画面は、これまでの色のまま）
  const noticeVariant = user?.role === "client" ? "notice" : "warning";
  const myReviewCount = user?.role === "client" ? allReviewCounts.find((c) => c.client_id === user.clientId)?.count : undefined;
  useEffect(() => {
    if (user?.clientId && myReviewCount !== undefined) noteReviewCount(user.clientId, myReviewCount);
  }, [user?.clientId, myReviewCount]);
  const pendingWork = allPendingWork.filter(isShown);
  const taxItems = allTaxItems.filter(isShown);
  const invoiceStatus = allInvoiceStatus.filter(isShown);
  const payableStatus = allPayableStatus.filter(isShown);
  const reviewLoading = loadingReview || waiting;
  const pendingLoading = loadingPending || waiting;
  const taxLoading = loadingTax || waiting;
  const invoiceLoading = loadingInvoice || waiting;
  const payableLoading = loadingPayable || waiting;
  const pendingTotal = pendingWork.reduce((n, w) => n + PENDING_KINDS.reduce((s, k) => s + k.count(w), 0), 0);
  // 1社だけのときは「社」ではなく請求書の件数を出す
  const unpaidLabel = (rows: { unpaidCount: number }[]) => (only === null ? `${rows.length}社` : `${rows.reduce((n, r) => n + r.unpaidCount, 0)}件`);

  const {
    data: balance,
    loading: balanceLoading,
    refetch: refetchBalance,
  } = useData<BalanceSummary>(
    () => (selectedClient ? getBalanceSummary(selectedClient) : Promise.resolve(EMPTY_BALANCE)),
    EMPTY_BALANCE
  );
  useEffect(() => {
    if (selectedClient) refetchBalance();
  }, [selectedClient, refetchBalance]);

  // 月次推移（売上・利益）
  const {
    data: summary,
    loading: trendLoading,
    refetch: refetchTrend,
  } = useData<ExecutiveSummary | null>(
    () => (selectedClient ? getExecutiveSummary(selectedClient) : Promise.resolve(null)),
    null
  );
  useEffect(() => {
    if (selectedClient) refetchTrend();
  }, [selectedClient, refetchTrend]);

  const trendMonths = summary?.performance.months ?? [];

  const clientsWithReview = reviewCounts
    .filter((c) => c.count > 0)
    .sort((a, b) => b.count - a.count);
  const total = reviewCounts.reduce((sum, c) => sum + c.count, 0);

  const totalOverdueAmount = invoiceStatus.reduce((s, c) => s + c.overdueAmount, 0);
  const totalUnpaidAmount = invoiceStatus.reduce((s, c) => s + c.unpaidAmount, 0);

  const totalPayableOverdue = payableStatus.reduce((s, c) => s + c.overdueAmount, 0);
  const totalPayableAmount = payableStatus.reduce((s, c) => s + c.unpaidAmount, 0);

  return (
    <div className="space-y-6">
      {/* Page header */}
      <div>
        <h1 className="text-2xl font-bold text-foreground">ダッシュボード</h1>
        <p className="text-muted-foreground text-sm mt-1">
          今月の収支と、対応が必要な証憑・決算をまとめて確認できます。
        </p>
      </div>

      {/* 今月の収支。会社の様子がひと目で分かるよう、いちばん上に出す */}
      {clients.length > 0 && <IncomeSummary clientId={selectedClient} clients={clients} onSelectClient={changeCompany} />}

      {isFirm && clients.length > 1 && (
        <div role="group" aria-label="下のカードに出す会社" className="flex w-fit max-w-full flex-wrap rounded-md border border-border bg-card p-0.5">
          {[
            { all: true, label: "すべての顧問先" },
            { all: false, label: `${clients.find((c) => c.id === selectedClient)?.name ?? "選んだ会社"}だけ` },
          ].map((o) => (
            <button
              key={String(o.all)}
              type="button"
              aria-pressed={showAll === o.all}
              onClick={() => setShowAll(o.all)}
              className={cn("h-8 max-w-full truncate rounded px-3 text-sm", showAll === o.all ? "bg-muted font-bold text-foreground" : "text-muted-foreground hover:text-foreground")}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-3 max-w-6xl items-stretch">
        {/* 未処理の作業。
            どれも「処理すれば数が減って消える」もの。
            要確認の仕訳は決算書の集計から外れているため、放置すると
            決算書が不完全なまま進む。最初に出す */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between mb-3 gap-2">
            <div className="flex items-center gap-1.5">
              <ListChecks className="size-5 text-warning" />
              <h2 className="text-lg font-bold text-foreground">未処理の作業</h2>
            </div>
            {!pendingLoading && (
              <Badge variant={pendingTotal > 0 ? noticeVariant : "muted"} className="text-xs">
                全{pendingTotal}件
              </Badge>
            )}
          </div>

          {pendingLoading ? (
            <div className="flex items-center justify-center py-6">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : pendingTotal === 0 ? (
            <div className="flex items-center gap-2 py-6">
              <CheckCircle className="size-4 text-success" />
              <p className="text-xs text-muted-foreground">未処理の作業はありません</p>
            </div>
          ) : (
            <div className="space-y-3">
              {PENDING_KINDS.map((kind) => {
                const rows = pendingWork.filter((w) => kind.count(w) > 0);
                if (rows.length === 0) return null;
                const sum = rows.reduce((n, w) => n + kind.count(w), 0);
                return (
                  <div key={kind.key}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-bold text-foreground">{kind.label}</p>
                      <span className="text-xs font-bold tabular-nums text-warning">{sum}件</span>
                    </div>
                    <p className="text-[11px] text-muted-foreground mt-0.5">{kind.why}</p>
                    <div className="mt-1 space-y-0.5">
                      {rows
                        .sort((a, b) => kind.count(b) - kind.count(a))
                        .map((w) => (
                          <Link
                            key={w.client_id}
                            href={kind.href(w.client_id, isFirm)}
                            className="flex flex-wrap items-center justify-between gap-2 px-2 py-1 rounded hover:bg-muted/30 transition-colors"
                          >
                            <span className="text-xs text-foreground truncate">{w.client_name}</span>
                            <span className="flex items-center gap-0.5 shrink-0 text-xs tabular-nums text-muted-foreground">
                              {kind.count(w)}件
                              <ChevronRight className="size-3" />
                            </span>
                          </Link>
                        ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        {/* 要確認の証憑 */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between mb-3 gap-2">
            <div className="flex items-center gap-1.5">
              <AlertTriangle className="size-5 text-warning" />
              <h2 className="text-lg font-bold text-foreground">要確認の証憑</h2>
            </div>
            {!reviewLoading && (
              <Badge variant={total > 0 ? noticeVariant : "muted"} className="text-xs">
                全{total}件
              </Badge>
            )}
          </div>

          {reviewLoading ? (
            <div className="flex items-center justify-center py-6">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : total === 0 ? (
            <div className="flex items-center justify-center gap-1.5 py-4 text-center">
              <CheckCircle className="size-4 text-success" />
              <p className="text-xs text-muted-foreground">要確認の証憑はありません</p>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {clientsWithReview.map((c) => (
                <Link
                  key={c.client_id}
                  href={`/clients/${c.client_id}/documents`}
                  className="flex flex-wrap items-center justify-between py-2 px-1 -mx-1 rounded-md hover:bg-muted/40 transition-colors gap-2"
                >
                  <span className="text-sm font-medium text-foreground truncate">{c.client_name}</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Badge variant={noticeVariant} className="text-xs">
                      {c.count}件
                    </Badge>
                    <ChevronRight className="size-4 text-muted-foreground" />
                  </div>
                </Link>
              ))}
            </div>
          )}
        </Card>

        {/* 税務カレンダー */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between mb-3 gap-2">
            <div className="flex items-center gap-1.5">
              <CalendarClock className="size-5 text-warning" />
              <h2 className="text-lg font-bold text-foreground">税務カレンダー</h2>
            </div>
            {!taxLoading && (
              <Badge variant={taxItems.length > 0 ? "warning" : "muted"} className="text-xs">
                {taxItems.length}件
              </Badge>
            )}
          </div>

          {taxLoading ? (
            <div className="flex items-center justify-center py-6">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : taxItems.length === 0 ? (
            <div className="flex items-center justify-center gap-1.5 py-4 text-center">
              <CheckCircle className="size-4 text-success" />
              <p className="text-xs text-muted-foreground">
                期日が近い税務イベントはありません
              </p>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {taxItems.map((item) => {
                const label = item.client_name && only === null
                  ? `${item.client_name}：${item.title}`
                  : item.title;
                const sub = [formatDate(item.date), item.note].filter(Boolean).join("・");
                const badge = (
                  <Badge
                    variant={item.days_until <= 14 ? "destructive" : "warning"}
                    className="text-xs"
                  >
                    あと{item.days_until}日
                  </Badge>
                );
                const inner = (
                  <>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{label}</p>
                      <p className="text-[10px] text-muted-foreground">{sub}</p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {badge}
                      {item.client_id && <ChevronRight className="size-4 text-muted-foreground" />}
                    </div>
                  </>
                );
                return item.client_id ? (
                  <Link
                    key={item.id}
                    href={`/clients/${item.client_id}/closing`}
                    className="flex flex-wrap items-center justify-between py-2 px-1 -mx-1 rounded-md hover:bg-muted/40 transition-colors gap-2"
                  >
                    {inner}
                  </Link>
                ) : (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between py-2 px-1 gap-2"
                  >
                    {inner}
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        {/* 請求書状況（未入金・期限超過） */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between mb-3 gap-2">
            <div className="flex items-center gap-1.5">
              <Receipt className="size-5 text-warning" />
              <h2 className="text-lg font-bold text-foreground">請求書状況</h2>
            </div>
            {!invoiceLoading && (
              <Badge variant={totalOverdueAmount > 0 ? "destructive" : invoiceStatus.length > 0 ? "warning" : "muted"} className="text-xs">
                未入金{unpaidLabel(invoiceStatus)}
              </Badge>
            )}
          </div>

          {invoiceLoading ? (
            <div className="flex items-center justify-center py-6">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : invoiceStatus.length === 0 ? (
            <div className="flex items-center justify-center gap-1.5 py-4 text-center">
              <CheckCircle className="size-4 text-success" />
              <p className="text-xs text-muted-foreground">未入金の請求書はありません</p>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between mb-2 text-xs gap-2">
                <span className="text-muted-foreground">
                  未入金 <span className="font-bold text-foreground tabular-nums">{formatCurrency(totalUnpaidAmount)}</span>
                </span>
                {totalOverdueAmount > 0 && (
                  <span className="text-destructive">
                    期限超過 <span className="font-bold tabular-nums">{formatCurrency(totalOverdueAmount)}</span>
                  </span>
                )}
              </div>
              <div className="divide-y divide-border">
                {invoiceStatus.map((c) => (
                  <Link
                    key={c.client_id}
                    href={`/clients/${c.client_id}/invoices`}
                    className="flex flex-wrap items-center justify-between py-2 px-1 -mx-1 rounded-md hover:bg-muted/40 transition-colors gap-2"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{c.client_name}</p>
                      <p className="text-[10px] text-muted-foreground tabular-nums">
                        未入金 {formatCurrency(c.unpaidAmount)}（{c.unpaidCount}件）
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {c.overdueCount > 0 ? (
                        <Badge variant="destructive" className="text-xs">
                          超過{c.overdueCount}件・{c.maxDaysOverdue}日
                        </Badge>
                      ) : (
                        <Badge variant="warning" className="text-xs">
                          {c.unpaidCount}件
                        </Badge>
                      )}
                      <ChevronRight className="size-4 text-muted-foreground" />
                    </div>
                  </Link>
                ))}
              </div>
            </>
          )}
        </Card>

        {/* 支払状況（未払・期限超過） */}
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between mb-3 gap-2">
            <div className="flex items-center gap-1.5">
              <CreditCard className="size-5 text-warning" />
              <h2 className="text-lg font-bold text-foreground">支払状況</h2>
            </div>
            {!payableLoading && (
              <Badge variant={totalPayableOverdue > 0 ? "destructive" : payableStatus.length > 0 ? "warning" : "muted"} className="text-xs">
                未払{unpaidLabel(payableStatus)}
              </Badge>
            )}
          </div>

          {payableLoading ? (
            <div className="flex items-center justify-center py-6">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : payableStatus.length === 0 ? (
            <div className="flex items-center justify-center gap-1.5 py-4 text-center">
              <CheckCircle className="size-4 text-success" />
              <p className="text-xs text-muted-foreground">未払の請求書はありません</p>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between mb-2 text-xs gap-2">
                <span className="text-muted-foreground">
                  未払 <span className="font-bold text-foreground tabular-nums">{formatCurrency(totalPayableAmount)}</span>
                </span>
                {totalPayableOverdue > 0 && (
                  <span className="text-destructive">
                    期限超過 <span className="font-bold tabular-nums">{formatCurrency(totalPayableOverdue)}</span>
                  </span>
                )}
              </div>
              <div className="divide-y divide-border">
                {payableStatus.map((c) => (
                  <Link
                    key={c.client_id}
                    href={`/clients/${c.client_id}/invoices`}
                    className="flex flex-wrap items-center justify-between py-2 px-1 -mx-1 rounded-md hover:bg-muted/40 transition-colors gap-2"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{c.client_name}</p>
                      <p className="text-[10px] text-muted-foreground tabular-nums">
                        未払 {formatCurrency(c.unpaidAmount)}（{c.unpaidCount}件）
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {c.overdueCount > 0 ? (
                        <Badge variant="destructive" className="text-xs">
                          超過{c.overdueCount}件・{c.maxDaysOverdue}日
                        </Badge>
                      ) : (
                        <Badge variant="warning" className="text-xs">
                          {c.unpaidCount}件
                        </Badge>
                      )}
                      <ChevronRight className="size-4 text-muted-foreground" />
                    </div>
                  </Link>
                ))}
              </div>
            </>
          )}
        </Card>

        {/* 月次推移（クリックで月次推移表へ） */}
        <Card className="p-4 lg:col-span-2">
          <div className="mb-3">
            <div className="flex items-center gap-1.5">
              <TrendingUp className="size-5 text-primary shrink-0" />
              <h2 className="text-lg font-bold text-foreground whitespace-nowrap">月次推移</h2>
            </div>
            {/* 会社名（顧問先）の切替は見出しの下に配置 */}
            <select
              value={selectedClient}
              onChange={(e) => changeCompany(e.target.value)}
              className="mt-2 h-7 w-full max-w-xs truncate rounded-md border border-border bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            >
              {clients.length === 0 && <option value="">顧問先がありません</option>}
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>

          {trendLoading ? (
            <div className="flex items-center justify-center py-10">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : trendMonths.length === 0 ? (
            <p className="py-10 text-center text-xs text-muted-foreground">
              表示できる月次データがありません
            </p>
          ) : (
            <Link
              href={selectedClient ? `/clients/${selectedClient}/statements?tab=monthly_trend` : "#"}
              className="block rounded-lg -mx-1 px-1 hover:bg-muted/20 transition-colors"
              title="クリックで月次推移表を開く"
            >
              <div className="flex flex-wrap items-center justify-between mb-1 text-xs gap-2">
                <div className="flex items-center gap-3">
                  <span className="flex items-center gap-1 text-muted-foreground">
                    <span className="inline-block size-2 rounded-full bg-primary" />
                    売上
                  </span>
                  <span className="flex items-center gap-1 text-muted-foreground">
                    <span className="inline-block size-2 rounded-full bg-warning" />
                    利益
                  </span>
                </div>
                <span className="flex items-center gap-0.5 text-muted-foreground">
                  月次推移表を開く
                  <ChevronRight className="size-3.5" />
                </span>
              </div>
              <MonthlyTrendChart months={trendMonths} />
              <div className="mt-1 flex items-center justify-end gap-4 text-xs text-muted-foreground tabular-nums">
                <span>
                  当期売上 <span className="font-bold text-foreground">{formatCurrency(summary?.performance.sales ?? 0)}</span>
                </span>
                <span>
                  当期利益 <span className="font-bold text-foreground">{formatCurrency(summary?.performance.netIncome ?? 0)}</span>
                </span>
              </div>
            </Link>
          )}
        </Card>

        {/* 残高サマリー（クライアント選択式） */}
        <Card className="p-4">
          <div className="mb-3">
            <div className="flex items-center gap-1.5">
              <Wallet className="size-5 text-primary shrink-0" />
              <h2 className="text-lg font-bold text-foreground whitespace-nowrap">残高サマリー</h2>
            </div>
            {/* 会社名（顧問先）の切替は見出しの下に配置 */}
            <select
              value={selectedClient}
              onChange={(e) => changeCompany(e.target.value)}
              className="mt-2 h-7 w-full truncate rounded-md border border-border bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            >
              {clients.length === 0 && <option value="">顧問先がありません</option>}
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>

          {balanceLoading ? (
            <div className="flex items-center justify-center py-6">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <div className="space-y-4">
              {/* 口座残高 */}
              <div>
                <div className="flex flex-wrap items-center justify-between mb-1 gap-2">
                  <span className="text-xs font-bold text-muted-foreground">口座残高</span>
                  <span className="text-sm font-bold text-foreground tabular-nums">
                    {formatCurrency(Math.abs(balance.cashTotal))}
                    {balance.cashTotal < 0 && (
                      <span className="ml-1 text-[10px] font-normal text-destructive">貸方残</span>
                    )}
                  </span>
                </div>
                {balance.accountBalances.length === 0 ? (
                  <p className="py-2 text-center text-xs text-muted-foreground">
                    現金・預金の勘定科目がありません
                  </p>
                ) : (
                  <div className="divide-y divide-border">
                    {balance.accountBalances.map((a) => (
                      <div key={a.account_id} className="flex flex-wrap items-center justify-between py-1.5 gap-2">
                        <span className="text-sm text-foreground truncate">{a.name}</span>
                        <BalanceAmount balance={a.balance} debitNormal={a.debitNormal} />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 補助科目別残高 */}
              <div>
                <div className="flex flex-wrap items-center justify-between mb-1 gap-2">
                  <span className="flex items-center gap-1 text-xs font-bold text-muted-foreground">
                    <Layers className="size-3" />
                    補助科目別残高
                  </span>
                  <Badge variant="muted" className="text-xs">
                    {balance.subAccountBalances.length}件
                  </Badge>
                </div>
                {balance.subAccountBalances.length === 0 ? (
                  <p className="py-2 text-center text-xs text-muted-foreground">
                    補助科目の残高はありません
                  </p>
                ) : (
                  <div className="max-h-56 overflow-y-auto divide-y divide-border">
                    {balance.subAccountBalances.map((s) => (
                      <div key={s.sub_account_id} className="flex flex-wrap items-center justify-between py-1.5 gap-2">
                        <div className="min-w-0">
                          <p className="text-sm text-foreground truncate">{s.sub_name}</p>
                          <p className="text-[10px] text-muted-foreground truncate">{s.account_name}</p>
                        </div>
                        <BalanceAmount balance={s.balance} debitNormal={s.debitNormal} />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
