"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState, useEffect } from "react";
import {
  LayoutDashboard,
  Calculator,
  FileText,
  Users,
  Receipt,
  Settings,
  Building2,
  BookOpen,
  BarChart3,
  Archive,
  CreditCard,
  Wallet,
  Handshake,
  Banknote,
  Landmark,
  Scale,
  ListChecks,
  ClipboardList,
  ShieldAlert,
  LogOut,
  ChevronDown,
  Loader2,
  ShieldCheck,
  FileCheck,
  Home,
  Sparkles,
  X,
  Percent,
  Package,
  Repeat,
  MessagesSquare,
  Gauge,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useDisplayMode, rememberDisplayHint } from "@/lib/simple/display-mode";
import { SimpleNav, SimpleNavSkeleton } from "@/components/simple/simple-nav";
import { useAuth, switchCompany } from "@/components/providers/auth-provider";
import { scopedGetItem, scopedSetItem } from "@/lib/scoped-storage";
import { loadClients } from "@/lib/client-cache";
import { selectClient, useSelectedClient } from "@/lib/selected-client";
import { useMobileNav } from "@/components/layout/mobile-nav";
import { IconButton } from "@/components/ui/icon-button";
import { CountBadge } from "@/components/ui/count-badge";
import { useReviewCount } from "@/lib/review-count";
import { useAdvisorPending, useConsultUnread } from "@/lib/ai-consult/use-unread";

type ClientOption = { id: string; name: string; entity_type?: "individual" | "corporation" | null };

/** only: 個人事業主だけ／法人だけに出す項目（区分が分からないときは両方出す）。clientOnly: 顧問先の人だけに出す項目 */
type NavItem = { href: string; label: string; icon: typeof Calculator; only?: "individual" | "corporation"; clientOnly?: boolean };
type NavGroup = { key: string; label: string; icon: typeof Calculator; items: NavItem[] };

// 業務メニューはトグル式のグループにまとめる（開くとアコーディオンで項目を表示）
const NAV_GROUPS: NavGroup[] = [
  {
    key: "daily",
    label: "日常業務",
    icon: Calculator,
    items: [
      { href: "/journals", label: "仕訳入力", icon: Calculator },
      { href: "/recurring", label: "定期仕訳", icon: Repeat },
      { href: "/documents", label: "証憑管理", icon: FileCheck },
      { href: "/payments", label: "入金消込", icon: Wallet },
      // 銀行連携は一旦非表示（コードは残す。仕訳入力ページのCSV取込で代替）
      // { href: "/bank-transactions", label: "口座取引", icon: Banknote },
      { href: "/card-transactions", label: "カード取引", icon: CreditCard },
      { href: "/consult", label: "AI経理相談", icon: MessagesSquare, clientOnly: true },
    ],
  },
  {
    key: "books",
    label: "帳簿・レポート",
    icon: BookOpen,
    items: [
      { href: "/ledgers", label: "帳簿閲覧", icon: BookOpen },
      { href: "/statements", label: "試算表・財務諸表", icon: BarChart3 },
      // 帳簿ではなく集計表（税区分ごと・科目別税区分表・消費税集計表）
      { href: "/tax-summary", label: "消費税の集計", icon: Percent },
    ],
  },
  {
    key: "closing",
    label: "決算",
    icon: Archive,
    items: [
      { href: "/closing-checklist", label: "決算前チェック", icon: ListChecks },
      { href: "/closing", label: "決算処理", icon: Archive },
      { href: "/opening-balances", label: "期首残高設定", icon: Scale },
      { href: "/bad-debts", label: "貸倒れ・貸倒引当金", icon: ShieldAlert },
      { href: "/breakdown", label: "勘定科目内訳明細書", icon: ClipboardList },
      { href: "/tax-return", label: "消費税申告書", icon: Calculator },
      { href: "/corporate-tax", label: "法人税申告書", icon: Landmark, only: "corporation" },
      { href: "/blue-return", label: "青色申告決算書", icon: FileText, only: "individual" },
    ],
  },
  {
    key: "records",
    label: "台帳・取引先",
    icon: Handshake,
    items: [
      { href: "/payroll", label: "給与台帳", icon: Banknote },
      { href: "/loans", label: "借入金台帳", icon: Landmark },
      { href: "/assets", label: "固定資産・減価償却", icon: Package },
      { href: "/partners", label: "取引先管理", icon: Handshake },
    ],
  },
  {
    key: "master",
    label: "マスタ・設定",
    icon: Settings,
    items: [
      { href: "/accounts", label: "勘定科目管理", icon: FileText },
      { href: "/learned-rules", label: "仕訳学習", icon: Sparkles },
      { href: "/allocations", label: "私的利用の按分", icon: Home },
      // 消費税計算・会社書類・監査ログ は「設定」ページに集約
      { href: "/settings", label: "設定", icon: Settings },
    ],
  },
];

/**
 * メニュー項目が現在のページに当たるか。
 * 内訳書のように下の階層（/breakdown/2025/11）を持つページでも選択状態にする。
 * 前方一致だけにすると /closing が /closing-checklist にも当たるので、区切りの「/」まで見る。
 */
function isNavActive(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/**
 * 業務メニュー（アコーディオン）。
 * 開くのは1つのグループだけ。現在ページを含むグループを開き、開閉状態はユーザーごとに保存する。
 */
function ClientNavAccordion({
  basePath,
  userId,
  entityType,
  badges = {},
  forClient = false,
}: {
  /** 項目（href）ごとの残っている件数。赤い印で出す */
  badges?: Record<string, number>;
  /** 顧問先の人のメニューか（税理士側には出さない項目がある） */
  forClient?: boolean;
  basePath: string;
  userId: string | null;
  entityType?: "individual" | "corporation" | null;
}) {
  const pathname = usePathname();
  // 個人事業主には法人税申告書を、法人には青色申告決算書を出さない
  const navGroups = NAV_GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => (forClient || !i.clientOnly) && (!i.only || !entityType || i.only === entityType)) }));

  // 現在ページが属するグループ
  const activeGroupKey = navGroups.find((g) =>
    g.items.some((item) => isNavActive(pathname, `${basePath}${item.href}`))
  )?.key;

  // 開いておくメニューのまとまりは1つだけ（別のを開くと前のは閉じる）
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => {
    if (activeGroupKey) return new Set([activeGroupKey]);
    const saved = typeof window !== "undefined" ? scopedGetItem(userId, "sidebar_open_groups") : null;
    const first = saved ? (JSON.parse(saved) as string[])[0] : "daily";
    return new Set(first ? [first] : []);
  });

  // ページ遷移で別グループに移動したら、そのグループだけを開く
  useEffect(() => {
    if (activeGroupKey && !openGroups.has(activeGroupKey)) {
      setOpenGroups(new Set([activeGroupKey]));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeGroupKey]);

  const toggleGroup = (key: string) => {
    setOpenGroups((prev) => {
      const next = prev.has(key) ? new Set<string>() : new Set([key]);
      scopedSetItem(userId, "sidebar_open_groups", JSON.stringify([...next]));
      return next;
    });
  };

  return (
    <div className="flex flex-col gap-0.5">
      {navGroups.map((group) => {
        const isOpen = openGroups.has(group.key);
        return (
          <div key={group.key}>
            {/* グループトグル */}
            <button
              onClick={() => toggleGroup(group.key)}
              className="w-full flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-sm cursor-pointer text-white font-bold hover:bg-slate-purple/50"
            >
              <group.icon className="size-4 shrink-0" />
              <span className="flex-1 text-left [word-break:auto-phrase]">{group.label}</span>
              {/* 閉じているときも、中に残っている件数が分かるように */}
              {!isOpen && <CountBadge count={group.items.reduce((n, i) => n + (badges[i.href] ?? 0), 0)} />}
              <ChevronDown
                className={cn("size-4 shrink-0 transition-transform", isOpen && "rotate-180")}
              />
            </button>

            {/* アコーディオン項目 */}
            {isOpen && (
              <div className="ml-2.5 pl-2 border-l border-slate-purple/40 flex flex-col gap-0.5 py-0.5">
                {group.items.map((item) => {
                  const fullHref = `${basePath}${item.href}`;
                  const isActive = isNavActive(pathname, fullHref);
                  return (
                    <Link
                      key={item.href}
                      href={fullHref}
                      className={cn(
                        "flex items-center gap-2 px-2.5 py-1.5 rounded-lg transition-colors text-sm",
                        isActive
                          ? "bg-primary-light/20 text-cream font-semibold"
                          : "text-sage hover:bg-slate-purple/50 hover:text-cream"
                      )}
                    >
                      <item.icon className="size-4 shrink-0" />
                      {/* 折り返すときは語の切れ目で（「勘定科目内訳／明細書」のように途中で切らない） */}
                      <span className="[word-break:auto-phrase]">{item.label}</span>
                      <CountBadge count={badges[item.href] ?? 0} className="ml-auto" />
                    </Link>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function Sidebar() {
  const pathname = usePathname();
  const router = useRouter();
  const { user, signOut } = useAuth();
  const { open: mobileOpen, closeNav } = useMobileNav();
  const isSuperAdmin = user?.role === "super_admin";
  const isClient = user?.role === "client";
  const { simple, pending } = useDisplayMode();
  const reviewCount = useReviewCount(isClient && !simple && !pending ? user.clientId : null);
  const consultAnswers = useConsultUnread(isClient && !simple && !pending ? user.clientId : null);
  const isAdvisor = user?.role === "admin" || user?.role === "staff";
  const advisorPending = useAdvisorPending(isAdvisor);
  useEffect(() => {
    if (user) rememberDisplayHint(simple);
  }, [user, simple]);

  // モバイルではページ遷移時にドロワーを閉じる
  useEffect(() => {
    closeNav();
  }, [pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  const [clients, setClients] = useState<ClientOption[]>([]);
  const [loadingClients, setLoadingClients] = useState(true);
  const [dropdownOpen, setDropdownOpen] = useState(false);

  // Detect clientId from URL
  const clientIdMatch = pathname.match(/^\/clients\/([^/]+)/);
  const urlClientId = clientIdMatch ? clientIdMatch[1] : null;

  // 選択中の顧問先: 開いている画面の会社 → 覚えてある会社（ダッシュボードと共通）→ 一覧の1番目
  const savedClientId = useSelectedClient(user?.id ?? null);

  useEffect(() => {
    // ヘッダーと同じキャッシュを使う（同じ一覧を2回取りに行かない）
    loadClients()
      .then((data) => {
        const opts = data.map((c) => ({ id: c.id, name: c.name, entity_type: c.entity_type }));
        setClients(opts);
      })
      .catch(() => {
        // DB not available
      })
      .finally(() => setLoadingClients(false));
    // ログインした人が分かったら読み直す（最初の読み込みが空で終わっていても、「選択中の会社」が出るように）。
    // 読めていればキャッシュから返るので、サーバーへの往復は増えない
  }, [user?.id]);

  // 開いた会社を覚えておく。マイアカウントなど会社を選ばない画面へ行って戻っても、別の会社に切り替わらないように
  useEffect(() => {
    if (urlClientId) selectClient(user?.id ?? null, urlClientId);
  }, [urlClientId, user?.id]);

  const activeClientId = urlClientId ?? (clients.some((c) => c.id === savedClientId) ? savedClientId : clients[0]?.id ?? null);
  const selectedClient = clients.find((c) => c.id === activeClientId);

  function handleSelectClient(clientId: string) {
    setDropdownOpen(false);
    selectClient(user?.id ?? null, clientId);
    // ダッシュボードを見ているときは、その場で中身だけを切り替える。ほかの画面では、その会社の画面を開く
    if (pathname !== "/dashboard") router.push(`/clients/${clientId}`);
  }

  async function handleLogout() {
    await signOut();
    router.push("/auth/login");
    router.refresh();
  }

  return (
    <>
      {/* モバイル用バックドロップ（ドロワーが開いている時のみ） */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/50 lg:hidden"
          onClick={closeNav}
          aria-hidden="true"
        />
      )}

      <aside
        className={cn(
          simple || pending ? "w-72" : "w-64",
          "border-r border-border bg-sidebar-bg flex flex-col shrink-0",
          // モバイル: 画面外に固定配置し、開いた時だけスライドイン
          "fixed inset-y-0 left-0 z-50 transition-transform duration-200 ease-in-out",
          mobileOpen ? "translate-x-0" : "-translate-x-full",
          // デスクトップ: 通常のフロー内に固定表示
          "lg:static lg:translate-x-0 lg:z-auto"
        )}
      >
        <div className="p-6 flex flex-col gap-6 h-full">
          {/* Logo + モバイル用閉じるボタン */}
          <div className="flex gap-3 items-center">
            <div className="bg-primary-light/20 rounded-full size-10 flex items-center justify-center text-cream">
              <Building2 className="size-5" />
            </div>
            <div className="flex flex-col">
              <h1 className="text-cream text-base font-bold leading-tight">
                Raqto会計
              </h1>
              <p className="text-sage text-xs font-normal">
                AIバージョン
              </p>
            </div>
            <IconButton unstyled label="メニューを閉じる"
              onClick={closeNav}
              className="ml-auto p-1.5 rounded-lg text-sage hover:bg-slate-purple/50 hover:text-cream transition-colors lg:hidden"
            >
              <X className="size-5" />
            </IconButton>
          </div>

        {/* Main Navigation */}
        <nav className={cn("flex flex-col gap-1 grow overflow-y-auto", (simple || pending) && "-mx-6")}>
          {pending && <SimpleNavSkeleton />}
          {/* Dashboard link（かんたん画面では「ホーム」としてメニューの中に出す） */}
          {!simple && !pending && <Link
            href="/dashboard"
            className={cn(
              "flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors text-sm",
              pathname === "/dashboard"
                ? "bg-primary-light/20 text-cream font-semibold"
                : "text-sage hover:bg-slate-purple/50 hover:text-cream"
            )}
          >
            <LayoutDashboard className="size-5 shrink-0" />
            <span>ダッシュボード</span>
          </Link>}

          {pending ? null : isSuperAdmin ? (
            /* Super Admin: show admin-only menu */
            <>
              <div className="mt-4 mb-2 px-3">
                <p className="text-white text-[10px] font-bold uppercase tracking-widest">
                  管理
                </p>
              </div>
              <Link
                href="/firms"
                className={cn(
                  "flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors text-sm",
                  pathname === "/firms"
                    ? "bg-primary-light/20 text-cream font-semibold"
                    : "text-sage hover:bg-slate-purple/50 hover:text-cream"
                )}
              >
                <Building2 className="size-5 shrink-0" />
                <span>税理士事務所管理</span>
              </Link>
              <Link
                href="/clients"
                className={cn(
                  "flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors text-sm",
                  pathname === "/clients"
                    ? "bg-primary-light/20 text-cream font-semibold"
                    : "text-sage hover:bg-slate-purple/50 hover:text-cream"
                )}
              >
                <Users className="size-5 shrink-0" />
                <span>顧問先管理</span>
              </Link>
              <Link
                href="/ai-usage"
                className={cn(
                  "flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors text-sm",
                  pathname === "/ai-usage"
                    ? "bg-primary-light/20 text-cream font-semibold"
                    : "text-sage hover:bg-slate-purple/50 hover:text-cream"
                )}
              >
                <Gauge className="size-5 shrink-0" />
                <span>AIの利用状況</span>
              </Link>
            </>
          ) : isClient && user.clientId ? (
            /* Client user: show business menu directly.
               2社以上に入っている人だけ、会社の切り替えを出す */
            <>
              {clients.length > 1 && (
                <div className={cn("relative px-1 mt-4", simple && "mx-4")}>
                  <button
                    onClick={() => setDropdownOpen(!dropdownOpen)}
                    title="会社を切り替える"
                    className="w-full flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-purple/30 border border-primary-light/40 text-cream text-sm hover:bg-slate-purple/50 transition-colors cursor-pointer"
                  >
                    <Building2 className="size-4 shrink-0 text-primary-light" />
                    <span className="flex-1 min-w-0 text-left">
                      <span className="block text-[10px] text-sage leading-tight">
                        選択中の会社
                      </span>
                      <span className="block font-semibold break-words leading-snug [word-break:auto-phrase]">
                        {clients.find((c) => c.id === user.clientId)?.name ?? "会社を選択"}
                      </span>
                    </span>
                    <ChevronDown className={cn("size-4 shrink-0 transition-transform", dropdownOpen && "rotate-180")} />
                  </button>

                  {dropdownOpen && (
                    <div className="absolute left-1 right-1 top-full mt-1 z-50 bg-sidebar-bg border border-slate-purple/50 rounded-lg shadow-lg max-h-56 overflow-y-auto">
                      <p className="px-3 py-2 text-[10px] font-bold text-sage border-b border-slate-purple/40">
                        会社を切り替える
                      </p>
                      {clients.map((c) => (
                        <button
                          key={c.id}
                          onClick={() => {
                            setDropdownOpen(false);
                            if (c.id !== user.clientId) switchCompany(user.id, c.id);
                          }}
                          className={cn(
                            "w-full text-left px-3 py-2 text-sm transition-colors cursor-pointer",
                            c.id === user.clientId
                              ? "bg-primary-light/20 text-cream font-semibold"
                              : "text-sage hover:bg-slate-purple/50 hover:text-cream"
                          )}
                        >
                          {c.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {simple ? (
                <SimpleNav clientId={user.clientId} userId={user.id} onNavigate={closeNav} />
              ) : (
                <>
                  <div className="mt-4 mb-2 px-3">
                    <p className="text-white text-[10px] font-bold uppercase tracking-widest">
                      業務メニュー
                    </p>
                  </div>
                  <ClientNavAccordion forClient badges={{ "/documents": reviewCount, "/consult": consultAnswers }} basePath={`/clients/${user.clientId}`} userId={user?.id ?? null} entityType={clients.find((c) => c.id === user.clientId)?.entity_type} />
                </>
              )}
            </>
          ) : (
            /* Regular users: show client selector and sub-nav */
            <>
              {isAdvisor && (
                <Link
                  href="/consult-reviews"
                  className={cn(
                    "flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors text-sm",
                    pathname === "/consult-reviews"
                      ? "bg-primary-light/20 text-cream font-semibold"
                      : "text-sage hover:bg-slate-purple/50 hover:text-cream"
                  )}
                >
                  <MessagesSquare className="size-5 shrink-0" />
                  <span>顧問先からの質問</span>
                  <CountBadge count={advisorPending} className="ml-auto" />
                </Link>
              )}
              {/* Client Selector */}
              <div className="mt-4 mb-2 px-3 flex flex-wrap items-center justify-between gap-2">
                <p className="text-white text-[10px] font-bold uppercase tracking-widest">
                  顧問先
                </p>
                <Link
                  href="/clients"
                  className="text-sage/60 text-[10px] hover:text-cream transition-colors"
                >
                  一覧
                </Link>
              </div>

              {loadingClients ? (
                <div className="flex items-center gap-2 px-3 py-2 text-sage text-sm">
                  <Loader2 className="size-4 animate-spin" />
                  <span>読み込み中...</span>
                </div>
              ) : clients.length === 0 ? (
                <Link
                  href="/clients"
                  className="flex items-center gap-3 px-3 py-2 rounded-lg text-sage hover:bg-slate-purple/50 hover:text-cream transition-colors text-sm"
                >
                  <Users className="size-4 shrink-0" />
                  <span>顧問先を登録</span>
                </Link>
              ) : (
                <>
                  {/* Client dropdown */}
                  <div className="relative px-1">
                    {/* 選択中の顧問先。押すと切り替えられることが分かるよう、
                        名前だけでなく枠と説明を付ける */}
                    <button
                      onClick={() => setDropdownOpen(!dropdownOpen)}
                      title="顧問先を切り替える"
                      className="w-full flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-purple/30 border border-primary-light/40 text-cream text-sm hover:bg-slate-purple/50 transition-colors cursor-pointer"
                    >
                      <Users className="size-4 shrink-0 text-primary-light" />
                      <span className="flex-1 min-w-0 text-left">
                        <span className="block text-[10px] text-sage leading-tight">
                          選択中の顧問先
                        </span>
                        <span className="block font-semibold break-words leading-snug [word-break:auto-phrase]">
                          {selectedClient?.name ?? "顧問先を選択"}
                        </span>
                      </span>
                      <ChevronDown className={cn("size-4 shrink-0 transition-transform", dropdownOpen && "rotate-180")} />
                    </button>

                    {dropdownOpen && (
                      <div className="absolute left-1 right-1 top-full mt-1 z-50 bg-sidebar-bg border border-slate-purple/50 rounded-lg shadow-lg max-h-56 overflow-y-auto">
                        <p className="px-3 py-2 text-[10px] font-bold text-sage border-b border-slate-purple/40">
                          顧問先を切り替える
                        </p>
                        {clients.map((c) => (
                          <button
                            key={c.id}
                            onClick={() => handleSelectClient(c.id)}
                            className={cn(
                              "w-full text-left px-3 py-2 text-sm transition-colors cursor-pointer",
                              c.id === activeClientId
                                ? "bg-primary-light/20 text-cream font-semibold"
                                : "text-sage hover:bg-slate-purple/50 hover:text-cream"
                            )}
                          >
                            {c.name}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Client sub-navigation - always visible when a client is selected */}
                  {activeClientId && (
                    <div className="mt-2">
                      <ClientNavAccordion basePath={`/clients/${activeClientId}`} userId={user?.id ?? null} entityType={selectedClient?.entity_type} />
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </nav>

        {/* Logout（マイアカウントはヘッダー右上のアイコンから） */}
        <div className="pt-4 border-t border-slate-purple/30 flex flex-col gap-1">
          <button
            onClick={handleLogout}
            className="flex items-center gap-3 px-3 py-2 text-sage hover:text-destructive transition-colors w-full text-left"
          >
            <LogOut className="size-5" />
            <p className="text-sm font-medium">ログアウト</p>
          </button>
        </div>
      </div>
    </aside>
    </>
  );
}
