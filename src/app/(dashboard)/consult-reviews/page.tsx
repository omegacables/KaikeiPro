"use client";

/** 顧問先からの質問（税理士側）。AIの下書きを見て、税理士が確かめた返事を顧問先に返す */

import { useCallback, useEffect, useState } from "react";
import { Copy, Send } from "lucide-react";
import { answerAdvisorQuestion, listAdvisorQuestions, type AdvisorQuestion } from "@/actions/ai-consult";
import { unwrap } from "@/lib/action-result";
import { noteConsultChanged } from "@/lib/ai-consult/use-unread";
import { Panel, SimplePage, Skeleton, outlineButton, primaryButton } from "@/components/simple/parts";
import { cn, formatDate } from "@/lib/utils";

export default function ConsultReviewsPage() {
  const [rows, setRows] = useState<AdvisorQuestion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    setError(null);
    listAdvisorQuestions()
      .then((r) => setRows(unwrap(r)))
      .catch((e) => setError(e instanceof Error ? e.message : "読み込めませんでした"));
  }, []);
  useEffect(load, [load]);

  const pending = rows?.filter((r) => r.status === "pending") ?? [];
  const answered = rows?.filter((r) => r.status === "answered") ?? [];

  return (
    <SimplePage title="顧問先からの質問" lead="AI経理相談で、個別の税務の判断が要ると分けられた質問です。AIの下書きは、顧問先には見えていません。">
      {error ? (
        <div className="flex flex-wrap items-center gap-4 border-l-3 border-destructive bg-card px-4 py-3">
          <p>{error}</p>
          <button type="button" onClick={load} className={outlineButton}>
            もう一度読み込む
          </button>
        </div>
      ) : !rows ? (
        <Skeleton rows={4} />
      ) : (
        <>
          <section className="space-y-4" aria-labelledby="pending-title">
            <h2 id="pending-title" className="text-ui-h2">
              確認待ち（{pending.length}件）
            </h2>
            {pending.length === 0 ? (
              <Panel>
                <p>確認待ちの質問はありません。</p>
              </Panel>
            ) : (
              pending.map((q, i) => (
                <PendingQuestion
                  key={q.id}
                  q={q}
                  primary={i === 0}
                  onDone={() => {
                    noteConsultChanged();
                    load();
                  }}
                />
              ))
            )}
          </section>
          {answered.length > 0 && (
            <section className="space-y-4" aria-labelledby="answered-title">
              <h2 id="answered-title" className="text-ui-h2">
                返事をした質問
              </h2>
              <ul className="divide-y divide-border border border-border bg-card">
                {answered.map((q) => (
                  <li key={q.id}>
                    <details className="group">
                      <summary className="cursor-pointer px-4 py-3 hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary sm:px-6">
                        <span className="font-medium">{q.clientName}</span>
                        <span className="ml-4 text-ui-note text-muted-foreground">
                          {q.answeredAt && formatDate(q.answeredAt)} {q.answeredBy}
                        </span>
                      </summary>
                      <div className="space-y-4 px-4 pb-4 sm:px-6">
                        <Block label="質問" text={q.question} />
                        <Block label="返事" text={q.answer ?? ""} />
                      </div>
                    </details>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </SimplePage>
  );
}

function Block({ label, text, muted }: { label: string; text: string; muted?: boolean }) {
  return (
    <div>
      <p className="mb-1 font-medium">{label}</p>
      <p className={cn("max-w-[45rem] whitespace-pre-wrap break-words", muted && "border border-border bg-background/40 px-4 py-3")}>{text}</p>
    </div>
  );
}

function PendingQuestion({ q, primary, onDone }: { q: AdvisorQuestion; primary: boolean; onDone: () => void }) {
  const [answer, setAnswer] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setSaving(true);
    setError(null);
    try {
      unwrap(await answerAdvisorQuestion(q.id, answer, confirmed));
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "送れませんでした");
      setSaving(false);
    }
  };
  return (
    <Panel>
      <h3 className="font-medium">{q.clientName}</h3>
      <p className="mb-4 text-ui-note text-muted-foreground">
        {q.askedBy && `${q.askedBy} さん・`}
        {q.sentAt && formatDate(q.sentAt)}
      </p>
      <div className="space-y-6">
        <Block label="質問" text={q.question} />
        <div>
          <Block label="AIの下書き（顧問先には見えていません）" text={q.draft} muted />
          <button type="button" onClick={() => setAnswer(q.draft)} disabled={saving} className={cn(outlineButton, "mt-2")}>
            <Copy className="size-5" aria-hidden />
            下書きを返事に写す
          </button>
        </div>
        <div>
          <label htmlFor={`answer-${q.id}`} className="mb-2 block font-medium">
            顧問先への返事
          </label>
          <textarea
            id={`answer-${q.id}`}
            value={answer}
            rows={6}
            maxLength={5000}
            onChange={(e) => {
              setAnswer(e.target.value);
              // 書き直したら、確かめた印を付け直してもらう
              setConfirmed(false);
            }}
            className="block w-full max-w-[45rem] resize-y border border-muted-foreground bg-card px-4 py-2 text-ui-body text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
          />
        </div>
        <label className="flex min-h-10 cursor-pointer items-center gap-2 pointer-coarse:min-h-12">
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="size-5 shrink-0 accent-primary" />
          税理士が内容を確かめました
        </label>
        {error && (
          <p role="alert" className="border-l-3 border-destructive bg-destructive/10 px-4 py-3">
            {error}
          </p>
        )}
        <button type="button" onClick={() => void send()} disabled={saving || !answer.trim() || !confirmed} className={primary ? primaryButton : outlineButton}>
          <Send className="size-5" aria-hidden />
          {saving ? "送っています" : "返事を送る"}
        </button>
      </div>
    </Panel>
  );
}
