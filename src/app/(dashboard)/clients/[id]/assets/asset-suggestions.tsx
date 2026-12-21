"use client";

/** 固定資産の提案。帳簿の仕訳からAIが見つけたものを、名前・科目・耐用年数を入れた状態で出し、一押しで登録する */

import { useEffect, useState } from "react";
import { Loader2, Plus, Sparkles } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { JournalLink } from "@/components/journal/journal-link";
import {
  dismissAssetSuggestion,
  getAssetSuggestions,
  registerSuggestedAsset,
  type AssetSuggestion,
  type AssetSuggestions as Suggestions,
} from "@/actions/asset-suggestions";
import { unwrap } from "@/lib/action-result";
import type { DepreciationMethod } from "@/lib/depreciation";
import { formatCurrency } from "@/lib/utils";

type Draft = { name: string; accountId: string; life: string; method: DepreciationMethod };
const field = "h-9 rounded-md border border-border bg-card px-2 text-sm text-foreground";

export function AssetSuggestions({ clientId, canWrite, onRegistered }: { clientId: string; canWrite: boolean; onRegistered: () => void }) {
  const [data, setData] = useState<Suggestions | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    getAssetSuggestions(clientId).then((r) => {
      if (alive) setData(r.ok ? r.data : { items: [], accounts: [] });
    });
    return () => {
      alive = false;
    };
  }, [clientId]);

  const draftOf = (s: AssetSuggestion): Draft => drafts[s.lineId] ?? { name: s.name, accountId: s.accountId, life: s.usefulLife ? String(s.usefulLife) : "", method: s.methods[0].method };
  const edit = (s: AssetSuggestion, patch: Partial<Draft>) => setDrafts((prev) => ({ ...prev, [s.lineId]: { ...draftOf(s), ...patch } }));
  const remove = (s: AssetSuggestion) => setData((prev) => prev && { ...prev, items: prev.items.filter((x) => x.lineId !== s.lineId) });

  async function register(s: AssetSuggestion) {
    const d = draftOf(s);
    unwrap(await registerSuggestedAsset(clientId, { entryId: s.entryId, lineId: s.lineId, name: d.name, accountId: d.accountId, usefulLife: Number(d.life), method: d.method }));
    remove(s);
  }

  async function run(key: string, work: () => Promise<string>) {
    setBusy(key);
    setError(null);
    setDone(null);
    try {
      setDone(await work());
    } catch (e) {
      setError(e instanceof Error ? e.message : "登録に失敗しました");
    } finally {
      setBusy(null);
      onRegistered();
    }
  }

  if (data === null) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        帳簿から、固定資産に登録するものを探しています
      </p>
    );
  }
  if (data.items.length === 0 && !error && !done) return null;

  if (data.items.length === 0 && !error) {
    return (
      <p role="status" className="rounded-lg border border-success/40 bg-success/10 p-3 text-sm text-foreground">
        {done}
      </p>
    );
  }

  const ready = data.items.filter((s) => draftOf(s).name.trim() && (draftOf(s).method === "lump_sum" || draftOf(s).life));

  return (
    <Card className="p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-bold text-foreground">
            <Sparkles className="size-5 text-primary" />
            固定資産に登録しませんか（{data.items.length}件）
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">帳簿の10万円以上の買い物から、AIが見つけました。登録すると、仕訳の科目も固定資産に直します。</p>
        </div>
        {canWrite && ready.length > 1 && (
          <Button
            disabled={busy !== null}
            onClick={() =>
              run("all", async () => {
                for (const s of ready) await register(s);
                return `${ready.length}件を固定資産に登録しました。`;
              })
            }
          >
            {busy === "all" ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
            {ready.length}件をまとめて登録
          </Button>
        )}
      </div>

      {error && (
        <p role="alert" className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </p>
      )}
      {done && (
        <p role="status" className="mt-3 rounded-lg border border-success/40 bg-success/10 p-3 text-sm text-foreground">
          {done}
        </p>
      )}

      <ul className="mt-2 divide-y divide-border">
        {data.items.map((s) => {
          const d = draftOf(s);
          const method = s.methods.find((m) => m.method === d.method) ?? s.methods[0];
          const account = data.accounts.find((a) => a.id === d.accountId)?.name ?? "";
          return (
            <li key={s.lineId} className="py-4">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <p className="min-w-0 break-words text-sm text-foreground">
                  <span className="tabular-nums">{s.date.replace(/-/g, "/")}</span>{" "}
                  <JournalLink clientId={clientId} entryId={s.entryId} date={s.date} className="text-primary underline underline-offset-2">
                    {s.description || "摘要なし"}
                  </JournalLink>
                </p>
                <p className="font-mono text-base font-bold tabular-nums text-foreground">{formatCurrency(s.amount)}</p>
              </div>
              <div className="mt-2 flex flex-wrap items-end gap-3">
                <label className="min-w-48 flex-1 text-sm text-foreground">
                  資産名
                  <input value={d.name} disabled={!canWrite} onChange={(e) => edit(s, { name: e.target.value })} className={`${field} mt-1 w-full`} />
                </label>
                <label className="text-sm text-foreground">
                  科目
                  <select value={d.accountId} disabled={!canWrite} onChange={(e) => edit(s, { accountId: e.target.value })} className={`${field} mt-1 block`}>
                    {data.accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-sm text-foreground">
                  経費にする方法
                  <select value={d.method} disabled={!canWrite} onChange={(e) => edit(s, { method: e.target.value as DepreciationMethod })} className={`${field} mt-1 block`}>
                    {s.methods.map((m) => (
                      <option key={m.method} value={m.method}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-sm text-foreground">
                  耐用年数
                  <span className="mt-1 flex items-center gap-1">
                    <input
                      type="number"
                      min={2}
                      max={50}
                      value={d.method === "lump_sum" ? "3" : d.life}
                      disabled={!canWrite || d.method === "lump_sum"}
                      onChange={(e) => edit(s, { life: e.target.value })}
                      className={`${field} w-16 text-right`}
                    />
                    年
                  </span>
                </label>
                {canWrite && (
                  <span className="flex items-center gap-2">
                    <Button size="sm" variant="outline" disabled={busy !== null || !ready.includes(s)} onClick={() => run(s.lineId, () => register(s).then(() => `「${d.name}」を固定資産に登録しました。`))}>
                      {busy === s.lineId ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
                      登録する
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy !== null}
                      onClick={() =>
                        run(`no-${s.lineId}`, async () => {
                          unwrap(await dismissAssetSuggestion(clientId, s.entryId, s.lineId));
                          remove(s);
                          return "固定資産ではないものとして、提案から外しました。";
                        })
                      }
                    >
                      固定資産ではない
                    </Button>
                  </span>
                )}
              </div>
              <p className="mt-2 text-sm text-muted-foreground">
                {s.booked ? `仕訳はもう「${s.currentAccount}」です。台帳に載せます。` : `仕訳の科目を「${s.currentAccount}」から「${account}」に直します。`}
                {` ${method.label}：${method.note}。`}
                {s.usefulLife ? `耐用年数は「${s.kindLabel}」の${s.usefulLife}年です。` : "何を買ったかを確かめて、資産名と耐用年数を入れてください（パソコン・タブレットは4年）。"}
              </p>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
