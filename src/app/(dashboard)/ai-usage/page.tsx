"use client";

/** AIの利用状況（システム管理者）。会社ごとの今月の使用量と、月の枠の変更 */

import { useCallback, useEffect, useState } from "react";
import { getAiUsageAll, setAiLimit, type CompanyUsage } from "@/actions/ai-consult";
import { unwrap } from "@/lib/action-result";
import { UsageBar } from "@/components/ai-consult/usage-panel";
import { Panel, SimplePage, Skeleton, outlineButton } from "@/components/simple/parts";

const usd = (n: number) => `$${n.toFixed(2)}`;

export default function AiUsagePage() {
  const [data, setData] = useState<{ configured: boolean; rows: CompanyUsage[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    setError(null);
    getAiUsageAll()
      .then((r) => setData(unwrap(r)))
      .catch((e) => setError(e instanceof Error ? e.message : "読み込めませんでした"));
  }, []);
  useEffect(load, [load]);

  const total = data?.rows.reduce((s, r) => s + r.usedUsd, 0) ?? 0;
  const cap = data?.rows.reduce((s, r) => s + r.limitUsd, 0) ?? 0;

  return (
    <SimplePage title="AIの利用状況" lead="AI経理相談の、会社ごとの今月の使用量です。領収書の読み取りなど、ほかのAIの分は入っていません。">
      {error ? (
        <div className="flex flex-wrap items-center gap-4 border-l-3 border-destructive bg-card px-4 py-3">
          <p>{error}</p>
          <button type="button" onClick={load} className={outlineButton}>
            もう一度読み込む
          </button>
        </div>
      ) : !data ? (
        <Skeleton rows={5} />
      ) : (
        <>
          {!data.configured && (
            <p className="border-l-3 border-warning bg-card px-4 py-3">
              Claude の鍵（ANTHROPIC_API_KEY）がまだ登録されていません。登録するまで、顧問先の画面には「準備中」と出ます。
            </p>
          )}
          <Panel title="今月の合計">
            <p className="text-ui-metric tabular-nums">{usd(total)}</p>
            <p className="text-ui-note text-muted-foreground">全社が枠を使い切ると {usd(cap)} です。毎月1日（日本時間）に0に戻ります。</p>
          </Panel>
          <div className="overflow-x-auto border border-border bg-card">
            <table className="w-full min-w-[60rem] text-left">
              <thead className="bg-muted/60 text-ui-note font-medium whitespace-nowrap">
                <tr>
                  <th scope="col" className="px-4 py-2 font-medium">会社</th>
                  <th scope="col" className="w-48 px-4 py-2 font-medium">利用率</th>
                  <th scope="col" className="px-4 py-2 text-right font-medium">使った額</th>
                  <th scope="col" className="px-4 py-2 text-right font-medium">相談</th>
                  <th scope="col" className="px-4 py-2 text-right font-medium">トークン（読んだ／書いた）</th>
                  <th scope="col" className="px-4 py-2 font-medium">月の枠（ドル）</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {data.rows.map((r) => (
                  <Row key={r.clientId} row={r} onSaved={load} />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </SimplePage>
  );
}

function Row({ row: r, onSaved }: { row: CompanyUsage; onSaved: () => void }) {
  const [limit, setLimit] = useState(String(r.limitUsd));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = limit.trim() !== "" && Number(limit) !== r.limitUsd;
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      unwrap(await setAiLimit(r.clientId, Number(limit)));
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存できませんでした");
    } finally {
      setSaving(false);
    }
  };
  return (
    <tr className="hover:bg-muted/40">
      <th scope="row" className="px-4 py-1 font-normal [word-break:auto-phrase]">{r.name}</th>
      <td className="px-4 py-1">
        <div className="flex items-center gap-2">
          <UsageBar percent={r.percent} label={`${r.name}の利用率`} />
          <span className="w-12 shrink-0 text-right tabular-nums">{r.percent}%</span>
        </div>
      </td>
      <td className="px-4 py-1 text-right whitespace-nowrap tabular-nums">{usd(r.usedUsd)}</td>
      <td className="px-4 py-1 text-right whitespace-nowrap tabular-nums">{r.questions}回</td>
      <td className="px-4 py-1 text-right whitespace-nowrap tabular-nums">
        {r.inputTokens.toLocaleString("ja-JP")}／{r.outputTokens.toLocaleString("ja-JP")}
      </td>
      <td className="px-4 py-1">
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <input
            type="number"
            min={0}
            max={1000}
            step="any"
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
            aria-label={`${r.name}の月の枠（ドル）`}
            className="h-10 w-24 border border-muted-foreground bg-card px-4 text-right text-ui-body tabular-nums focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary pointer-coarse:h-12"
          />
          <button type="submit" disabled={!changed || saving} className={outlineButton}>
            {saving ? "保存中" : "保存"}
          </button>
        </form>
        {error && <p role="alert" className="mt-1 text-ui-note text-destructive">{error}</p>}
      </td>
    </tr>
  );
}
