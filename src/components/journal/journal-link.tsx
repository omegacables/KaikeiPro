"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { journalHref } from "@/lib/journal-link";

/** いま開いている画面のパス（クエリ込み）。押したときにだけ読む（表示のときに読むと、サーバーとずれる） */
export function currentPathWithQuery(): string {
  return window.location.pathname + window.location.search;
}

/**
 * 仕訳帳でその仕訳を開くリンク。押すと「元の画面に戻る」ボタン付きで仕訳帳を開く。
 * 新しいタブで開いたとき（中クリックなど）は戻るボタン無しの普通のリンクになる。
 */
export function JournalLink({
  clientId,
  entryId,
  date,
  className,
  title,
  children,
}: {
  clientId: string;
  entryId: string;
  date: string;
  className?: string;
  title?: string;
  children: React.ReactNode;
}) {
  const router = useRouter();
  return (
    <Link
      href={journalHref(clientId, entryId, date)}
      className={className}
      title={title}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        router.push(journalHref(clientId, entryId, date, currentPathWithQuery()));
      }}
    >
      {children}
    </Link>
  );
}
