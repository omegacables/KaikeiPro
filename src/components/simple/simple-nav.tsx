"use client";

/** かんたん画面の左のメニュー（顧問先の人だけ） */

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { CalendarCheck, CalendarClock, CreditCard, FileCheck, House, MonitorCog, NotebookPen, Settings, Star, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { SIMPLE_MENU, activeSimpleMenu, simpleHref, type SimpleMenuItem, type SimpleMenuKey } from "@/lib/simple/menu";
import { usePinnedMenus } from "@/lib/simple/display-mode";
import { useSimpleWork } from "@/lib/simple/use-simple-work";

const ICONS: Record<SimpleMenuKey, LucideIcon> = {
  home: House,
  record: NotebookPen,
  evidence: FileCheck,
  statements: CreditCard,
  month_end: CalendarCheck,
  tax_calendar: CalendarClock,
  settings: Settings,
  display: MonitorCog,
};

export function SimpleNav({ clientId, userId, onNavigate }: { clientId: string; userId: string; onNavigate: () => void }) {
  const pathname = usePathname();
  const active = activeSimpleMenu(pathname, useSearchParams().get("tab"));
  const { work } = useSimpleWork(clientId);
  const { pins, toggle } = usePinnedMenus(userId);
  const pinned = SIMPLE_MENU.flatMap((g) => g.items).filter((i) => i.pinnable && pins.includes(i.key));

  const row = (item: SimpleMenuItem, inPins: boolean) => {
    const Icon = ICONS[item.key];
    const count = item.badge && work ? work[item.badge] : 0;
    const isPinned = pins.includes(item.key);
    // 「よく使う」と下の一覧の両方に同じ項目があるときは、下の一覧の方を選ばれた状態にする
    const isActive = !inPins && active === item.key;
    return (
      <li key={item.key} className={cn("group flex items-stretch border-l-3", isActive ? "border-sidebar-accent bg-primary-light/20" : "border-transparent hover:bg-slate-purple/50")}>
        <Link
          href={simpleHref(item.path, clientId)}
          onClick={onNavigate}
          aria-current={isActive ? "page" : undefined}
          className={cn("flex min-h-10 min-w-0 flex-1 items-center gap-3 py-1 pl-4 pointer-coarse:min-h-12 text-ui-body focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-cream", isActive ? "font-medium text-cream" : "text-sage group-hover:text-cream", !item.pinnable && "pr-4")}
        >
          <Icon className="size-5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 [word-break:auto-phrase]">
            {item.label}
            {item.note && !inPins && <span className="block text-ui-note font-normal text-sage">{item.note}</span>}
          </span>
          {count > 0 && !inPins && (
            <span className="min-w-6 shrink-0 rounded-full bg-cream px-2 text-center text-ui-note font-medium tabular-nums text-sidebar-bg">
              {count > 999 ? "999+" : count}
              <span className="sr-only">件</span>
            </span>
          )}
        </Link>
        {item.pinnable && (
          <button
            type="button"
            onClick={() => toggle(item.key)}
            aria-pressed={isPinned}
            aria-label={isPinned ? `「${item.label}」をよく使うから外す` : `「${item.label}」をよく使うに入れる`}
            title={isPinned ? "よく使うから外す" : "よく使うに入れる"}
            className="flex w-10 shrink-0 cursor-pointer items-center justify-center text-sage opacity-0 hover:text-cream focus-visible:opacity-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-cream group-hover:opacity-100 pointer-coarse:w-12 pointer-coarse:opacity-100"
          >
            <Star className={cn("size-4", isPinned && "fill-current")} aria-hidden />
          </button>
        )}
      </li>
    );
  };

  return (
    <div className="space-y-4 pt-2">
      {pinned.length > 0 && (
        <MenuGroup label="よく使う" star>
          {pinned.map((i) => row(i, true))}
        </MenuGroup>
      )}
      {SIMPLE_MENU.map((g) => (
        <MenuGroup key={g.label} label={g.label}>
          {g.items.map((i) => row(i, false))}
        </MenuGroup>
      ))}
    </div>
  );
}

function MenuGroup({ label, star, children }: { label: string; star?: boolean; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-1 flex items-center gap-2 px-4 text-ui-note font-medium text-cream">
        {star && <Star className="size-4 fill-current" aria-hidden />}
        {label}
      </p>
      <ul>{children}</ul>
    </div>
  );
}

/** ログインした人が分かるまでの、メニューの形をした枠 */
export function SimpleNavSkeleton() {
  return (
    <div role="status" aria-label="メニューを読み込み中" className="space-y-2 px-4 pt-6">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="h-10 animate-pulse bg-slate-purple/50 motion-reduce:animate-none" />
      ))}
    </div>
  );
}
