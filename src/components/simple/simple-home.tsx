"use client";

/** かんたん画面のホーム。今日やることと、したいことの入口だけを出す */

import { useEffect, useState } from "react";
import Link from "next/link";
import { CalendarCheck, ChartColumn, CircleCheck, FileCheck, FileText, NotebookPen, ScanLine, type LucideIcon } from "lucide-react";
import { useAuth } from "@/components/providers/auth-provider";
import { loadClients } from "@/lib/client-cache";
import { scopedGetItem, scopedSetItem } from "@/lib/scoped-storage";
import { getAssetSuggestions } from "@/actions/asset-suggestions";
import { buildTodayTasks } from "@/lib/simple/tasks";
import { simpleHref } from "@/lib/simple/menu";
import { refreshSimpleWork, useSimpleWork } from "@/lib/simple/use-simple-work";
import { LoadFailed, Panel, SimplePage, Skeleton, StepList } from "@/components/simple/parts";

const GOALS: { label: string; icon: LucideIcon; path: string }[] = [
  { label: "お金の記録をつける", icon: NotebookPen, path: "/record" },
  { label: "レシートを取り込む", icon: ScanLine, path: "/journals" },
  { label: "証拠書類を確かめる", icon: FileCheck, path: "/documents?tab=received" },
  { label: "月末のまとめ", icon: CalendarCheck, path: "/month-end" },
  { label: "請求書を出す", icon: FileText, path: "/documents?tab=issued" },
  { label: "今月の収支を見る", icon: ChartColumn, path: "/income" },
];

const SEEN_KEY = "simple_today";

function readSeen(userId: string, today: string, clientId: string): string[] {
  try {
    const v = JSON.parse(scopedGetItem(userId, SEEN_KEY) ?? "null") as { d?: string; c?: string; k?: string[] } | null;
    return v && v.d === today && v.c === clientId && Array.isArray(v.k) ? v.k : [];
  } catch {
    return [];
  }
}

export function SimpleHome() {
  const { user } = useAuth();
  const clientId = user?.clientId ?? null;
  const userId = user?.id ?? null;
  const { work, loading, failed } = useSimpleWork(clientId);
  const [name, setName] = useState("");
  const [now] = useState(() => new Date());
  const today = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;

  useEffect(() => {
    loadClients().then((cs) => setName(cs.find((c) => c.id === clientId)?.name ?? ""));
  }, [clientId]);

  // 固定資産らしい買い物を探し、見つかれば「今日やること」に足す（プロ画面のダッシュボードと同じ）
  useEffect(() => {
    if (!clientId) return;
    let alive = true;
    getAssetSuggestions(clientId)
      .then((r) => {
        if (alive && r.ok && r.data.items.length > 0) refreshSimpleWork(clientId);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [clientId]);

  const seen = userId && clientId ? readSeen(userId, today, clientId) : [];
  const tasks = work ? buildTodayTasks(work, seen) : [];

  // 今日「残っている」として出したものを覚える（0 件になったら「完了」として見せるため）
  const openKeys = tasks.filter((t) => !t.done && t.count > 0).map((t) => t.key).join(",");
  useEffect(() => {
    if (!userId || !clientId || !openKeys) return;
    const k = [...new Set([...readSeen(userId, today, clientId), ...openKeys.split(",")])];
    scopedSetItem(userId, SEEN_KEY, JSON.stringify({ d: today, c: clientId, k }));
  }, [userId, clientId, today, openKeys]);

  if (!clientId) return null;
  return (
    <SimplePage
      title={name ? `ホーム（${name}）` : "ホーム"}
      lead={now.toLocaleDateString("ja-JP", { month: "long", day: "numeric", weekday: "short" })}
    >
      <Panel title="今日やること">
        {failed && <LoadFailed onRetry={() => refreshSimpleWork(clientId)} />}
        {!work && loading ? (
          <Skeleton rows={2} />
        ) : work && tasks.length === 0 ? (
          <p className="flex items-center gap-2">
            <CircleCheck className="size-5 shrink-0 text-success" aria-hidden />
            今日やることはありません。新しいレシートや通帳があれば、下から取り込んでください。
          </p>
        ) : (
          <StepList
            steps={tasks.map((t) => ({
              key: t.key,
              title: t.title,
              note: t.count > 0 ? `${t.note}・${t.count}件` : t.note,
              href: simpleHref(t.path, clientId),
              done: t.done,
            }))}
          />
        )}
      </Panel>

      <section>
        <h2 className="mb-4 text-ui-h2">したいことから選ぶ</h2>
        <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {GOALS.map((g) => (
            <li key={g.label}>
              <Link
                href={simpleHref(g.path, clientId)}
                className="flex h-full min-h-24 flex-col justify-between gap-3 border border-border bg-card p-4 font-medium transition-colors hover:border-primary hover:bg-primary/10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
              >
                <g.icon className="size-6 text-primary" aria-hidden />
                {g.label}
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </SimplePage>
  );
}
