"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { listInboxAutoTargets } from "@/actions/ai-inbox";
import type { AutoTargets } from "@/actions/statement-lines";
import { friendlyActionError } from "@/lib/inbox";
import { runStatement, runStuckDocument } from "./auto-run";
import { unwrap } from "./unwrap";

/**
 * まだ仕訳になっていない明細書・途中で止まっている証憑を、まとめて自動処理する。
 * 前に取り込んで「要確認」のまま残っている明細書も、入れ直さずにここから処理できる。
 */
export function AutoBacklog({ clientId, version, onProcessed }: { clientId: string; version: number; onProcessed?: () => void }) {
  const [targets, setTargets] = useState<AutoTargets | null>(null);
  const [progress, setProgress] = useState<{ at: number; total: number; text: string } | null>(null);
  const [result, setResult] = useState<{ text: string; errors: string[] } | null>(null);
  const stopRef = useRef(false);

  const load = useCallback(async () => {
    const r = await listInboxAutoTargets(clientId).catch(() => null);
    if (r?.ok) setTargets(r.data);
  }, [clientId]);
  useEffect(() => {
    load();
  }, [load, version]);
  useEffect(() => {
    // 画面を離れたら、次の書類へは進まない
    stopRef.current = false;
    return () => {
      stopRef.current = true;
    };
  }, []);

  const run = async () => {
    setResult(null);
    // 押した時点の対象を読み直す（ほかの人が先に処理しているかもしれない）
    let t: AutoTargets;
    try {
      t = unwrap(await listInboxAutoTargets(clientId));
    } catch (e) {
      setResult({ text: friendlyActionError(e), errors: [] });
      return;
    }
    const total = t.statements.length + t.receipts.length;
    const sum = { confirmed: 0, review: 0, duplicates: 0, held: 0, waiting: 0, other: 0 };
    const errors: string[] = [];
    let at = 0;
    const jobs = [
      ...t.statements.map((s) => async (say: (x?: string) => void) => {
        const r = await runStatement(s.id, !s.hasLines, (_, x) => say(x));
        sum.confirmed += r.confirmed;
        sum.review += r.review;
        sum.duplicates += r.duplicates;
        sum.held += r.held;
      }),
      ...t.receipts.map((s) => async (say: (x?: string) => void) => {
        const r = await runStuckDocument(s.id, s.name, (_, x) => say(x));
        sum.confirmed += r.confirmed;
        sum.review += r.review;
        sum.waiting += r.waiting;
        sum.other += r.other;
      }),
    ];
    const names = [...t.statements, ...t.receipts].map((x) => x.name);
    for (const [i, job] of jobs.entries()) {
      if (stopRef.current) break;
      at = i + 1;
      const say = (x?: string) => setProgress({ at, total, text: `${names[i]}${x ? `：${x}` : ""}` });
      say();
      try {
        await job(say);
      } catch (e) {
        errors.push(`${names[i]}：${friendlyActionError(e)}`);
        // 続けて3つ失敗したら、AIの利用枠切れなどとみて止める
        if (errors.length >= 3 && errors.length === at) break;
      }
      onProcessed?.();
    }
    setProgress(null);
    setResult({
      text:
        [
          `${sum.confirmed}件を処理済みにしました`,
          sum.review ? `${sum.review}件は要確認ボックスで教えてください` : null,
          sum.duplicates ? `${sum.duplicates}件は重なっていた取引なので除きました` : null,
          sum.held ? `${sum.held}件は仕訳にしていません（証憑管理の明細書で理由を確かめてください）` : null,
          sum.waiting ? `${sum.waiting}件は支払方法が書かれていないので、通帳・カードの明細を待ちます` : null,
          sum.other ? `${sum.other}件は取引の書類ではないため、証憑として保存しました` : null,
        ]
          .filter(Boolean)
          .join("。") + "。",
      errors,
    });
    await load();
  };

  const count = targets ? targets.statements.length + targets.receipts.length : 0;
  if (!progress && !result && count === 0) return null;
  return (
    <div className="mb-3 rounded-lg border border-primary/30 bg-primary/5 p-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          {progress ? (
            <p className="flex items-center gap-2 text-sm font-bold text-foreground">
              <Loader2 className="size-4 shrink-0 animate-spin text-primary" />
              <span className="min-w-0">
                自動処理しています（{progress.at}/{progress.total}）
                <span className="block truncate text-sm font-normal text-muted-foreground">{progress.text}</span>
              </span>
            </p>
          ) : result ? (
            <p className="text-sm font-bold text-foreground">{result.text}</p>
          ) : (
            <p className="text-sm font-bold text-foreground">
              まだ処理していない
              {targets && targets.statements.length > 0 && `明細書が${targets.statements.length}枚`}
              {targets && targets.statements.length > 0 && targets.receipts.length > 0 && "、"}
              {targets && targets.receipts.length > 0 && `証憑が${targets.receipts.length}件`}あります
            </p>
          )}
          {progress && <p className="mt-1 text-xs text-muted-foreground">終わるまで、この画面を開いたままにしてください。</p>}
          {result?.errors.map((e, i) => (
            <p key={i} className="mt-1 text-xs text-destructive">
              {e}
            </p>
          ))}
        </div>
        {!progress && count > 0 && (
          <Button size="sm" onClick={run}>
            <Sparkles className="size-4" />
            まとめて自動処理する（{count}件）
          </Button>
        )}
      </div>
    </div>
  );
}
