/**
 * かんたん画面のメニュー。言葉は経理を知らない人に合わせ、開く先はプロ画面と同じ機能を使う。
 * path は顧問先より後ろ（"/journals"）、全体の画面は "~/dashboard"。
 */

export type SimpleMenuKey = "home" | "record" | "evidence" | "statements" | "consult" | "month_end" | "tax_calendar" | "settings" | "display";

export type SimpleMenuItem = {
  key: SimpleMenuKey;
  label: string;
  /** 名前の下に小さく出す補足 */
  note?: string;
  path: string;
  /** 右に出す件数（src/lib/simple/tasks.ts の SimpleWork のどれか。consult は税理士の返事の数） */
  badge?: "reviewJournals" | "receipts" | "statementLines" | "consult";
  /** 「よく使う」に入れられるか */
  pinnable?: boolean;
};

export const SIMPLE_MENU: { label: string; items: SimpleMenuItem[] }[] = [
  {
    label: "毎日すること",
    items: [
      { key: "home", label: "ホーム", path: "~/dashboard" },
      { key: "record", label: "お金の記録", note: "自動で仕訳", path: "/journals", badge: "reviewJournals", pinnable: true },
      { key: "evidence", label: "証拠書類を確かめる", path: "/documents?tab=received", badge: "receipts", pinnable: true },
      { key: "statements", label: "銀行・カード明細", path: "/documents?tab=statements", badge: "statementLines", pinnable: true },
      { key: "consult", label: "AI経理相談", path: "/consult", badge: "consult", pinnable: true },
    ],
  },
  {
    label: "毎月すること",
    items: [
      { key: "month_end", label: "月末のまとめ", path: "/month-end", pinnable: true },
      { key: "tax_calendar", label: "税務カレンダー", path: "/tax-calendar", pinnable: true },
    ],
  },
  {
    label: "設定・その他",
    items: [
      { key: "settings", label: "会社の設定", path: "/settings", pinnable: true },
      { key: "display", label: "画面の切り替え", path: "/settings?tab=display" },
    ],
  },
];

export function simpleHref(path: string, clientId: string): string {
  return path.startsWith("~") ? path.slice(1) : `/clients/${clientId}${path}`;
}

/** いま開いている画面が、どのメニューに当たるか（どれでもなければ null） */
export function activeSimpleMenu(pathname: string, tab: string | null): SimpleMenuKey | null {
  if (pathname === "/dashboard") return "home";
  const page = pathname.match(/^\/clients\/[^/]+\/([^/]+)/)?.[1];
  switch (page) {
    case "journals":
    case "check":
    case "record":
    case "ledgers":
      return "record";
    case "documents":
      return tab === "statements" ? "statements" : tab === "received" ? "evidence" : null;
    case "receipts":
    case "invoices":
      return "evidence";
    case "card-transactions":
      return "statements";
    case "consult":
      return "consult";
    case "month-end":
    case "income":
      return "month_end";
    case "tax-calendar":
      return "tax_calendar";
    case "settings":
      return tab === "display" ? "display" : "settings";
    default:
      return null;
  }
}

/** かんたん画面での画面の名前（メニューの言葉に合わせる）。決めていない画面は null */
export function simplePageTitle(page: string, tab: string | null): string | null {
  switch (page) {
    case "dashboard":
      return "ホーム";
    case "journals":
      return "お金の記録";
    case "documents":
      if (tab === "statements") return "銀行・カード明細";
      if (tab === "received") return "証拠書類";
      return tab === "orders" ? "注文書・見積書など" : "請求書・領収書を出す";
    case "settings":
      return tab === "display" ? "画面の切り替え" : "会社の設定";
    default:
      return null;
  }
}
