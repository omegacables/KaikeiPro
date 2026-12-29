"use client";

/** AI経理相談（顧問先の人だけ）。質問 → AIの返事 → 個別の税金の話は、税理士に送って確かめてもらう */

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { MessageSquarePlus, Send } from "lucide-react";
import { getConsultHome, getConsultThread, sendToAdvisor, type ConsultHome, type ConsultMessage } from "@/actions/ai-consult";
import { unwrap } from "@/lib/action-result";
import { noteConsultChanged } from "@/lib/ai-consult/use-unread";
import type { ConsultEvent } from "@/lib/ai-consult/events";
import { ConsultAvatar, type AvatarState } from "@/components/ai-consult/avatar";
import { ConsultMessageRow } from "@/components/ai-consult/message";
import { UsagePanel } from "@/components/ai-consult/usage-panel";
import { Panel, SimplePage, Skeleton, outlineButton, primaryButton, textLink } from "@/components/simple/parts";
import { cn, formatDate } from "@/lib/utils";

const EXAMPLES = ["取引先との食事代は、どの科目にすればいい？", "領収書をなくしたときは、どうすればいい？", "10万円を超えるパソコンを買ったときの処理は？", "今月、費用が増えているのは何？"];

const STATUS: Record<AvatarState, string> = { idle: "相談をどうぞ", thinking: "考えています", talking: "答えています", nod: "お答えしました" };

export default function ConsultPage() {
  const { id: clientId } = useParams<{ id: string }>();
  const [home, setHome] = useState<ConsultHome | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ConsultMessage[]>([]);
  const [opening, setOpening] = useState(false);

  const [question, setQuestion] = useState("");
  const [shareBooks, setShareBooks] = useState(true);
  const [asked, setAsked] = useState<string | null>(null);
  const [partial, setPartial] = useState("");
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<AvatarState>("idle");
  const [sending, setSending] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const busy = asked !== null;

  const loadHome = useCallback(() => {
    setLoadError(null);
    getConsultHome(clientId)
      .then((r) => setHome(unwrap(r)))
      .catch((e) => setLoadError(e instanceof Error ? e.message : "読み込めませんでした"));
  }, [clientId]);
  useEffect(loadHome, [loadHome]);

  // うなずき終わったら、待っている姿に戻す
  useEffect(() => {
    if (state !== "nod") return;
    const t = setTimeout(() => setState("idle"), 1600);
    return () => clearTimeout(t);
  }, [state]);

  const scrollToEnd = () => requestAnimationFrame(() => endRef.current?.scrollIntoView({ block: "end" }));

  const openThread = async (id: string) => {
    if (busy) return;
    setOpening(true);
    setError(null);
    try {
      setMessages(unwrap(await getConsultThread(clientId, id)));
      setThreadId(id);
      setHome((h) => h && { ...h, threads: h.threads.map((t) => (t.id === id ? { ...t, unread: false } : t)) });
      noteConsultChanged();
      scrollToEnd();
    } catch (e) {
      setError(e instanceof Error ? e.message : "相談を開けませんでした");
    } finally {
      setOpening(false);
    }
  };

  const startNew = () => {
    if (busy) return;
    setThreadId(null);
    setMessages([]);
    setError(null);
    inputRef.current?.focus();
  };

  const ask = async () => {
    const q = question.trim();
    if (!q || busy) return;
    setAsked(q);
    setQuestion("");
    setPartial("");
    setSearching(false);
    setError(null);
    setState("thinking");
    scrollToEnd();
    let finished = false;
    const onEvent = (e: ConsultEvent) => {
      if (e.t === "text") {
        setPartial((p) => p + e.d);
        setSearching(false);
        setState("talking");
      } else if (e.t === "search") {
        setSearching(true);
        setState("thinking");
      } else if (e.t === "error") {
        throw new Error(e.message);
      } else {
        finished = true;
        const now = new Date().toISOString();
        setMessages((m) => [
          ...m,
          { id: `${e.messageId}-q`, role: "user", content: q, authorName: null, createdAt: now, review: null },
          { id: e.messageId, role: "assistant", content: e.text, authorName: null, createdAt: now, review: e.review && { ...e.review, status: "draft" } },
        ]);
        setThreadId(e.threadId);
        setHome((h) => {
          if (!h) return h;
          const old = h.threads.find((t) => t.id === e.threadId);
          const title = old?.title ?? (q.replace(/\s+/g, " ").length > 30 ? `${q.replace(/\s+/g, " ").slice(0, 30)}…` : q);
          return { ...h, usage: e.usage, threads: [{ id: e.threadId, title, updatedAt: now, unread: false }, ...h.threads.filter((t) => t.id !== e.threadId)] };
        });
      }
    };
    try {
      const res = await fetch(`/api/clients/${clientId}/consult`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: q, threadId, shareBooks }),
      });
      if (!res.headers.get("content-type")?.includes("ndjson") || !res.body) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(body?.message ?? "送れませんでした。画面を読み込み直してから、もう一度送ってください。");
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let rest = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        rest += value;
        const lines = rest.split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) if (line) onEvent(JSON.parse(line) as ConsultEvent);
      }
      if (!finished) throw new Error("返事が途中で切れました。もう一度送ってください。");
      setState("nod");
      scrollToEnd();
    } catch (e) {
      setError(e instanceof TypeError ? "通信が切れました。もう一度送ってください。" : e instanceof Error ? e.message : "送れませんでした");
      // 書いた文が消えないように、入力欄に戻す
      setQuestion(q);
      setState("idle");
      loadHome();
    } finally {
      setAsked(null);
      setPartial("");
      setSearching(false);
    }
  };

  const send = async (reviewId: string) => {
    setSending(reviewId);
    setError(null);
    try {
      unwrap(await sendToAdvisor(clientId, reviewId));
      setMessages((ms) => ms.map((m) => (m.review?.id === reviewId ? { ...m, review: { ...m.review, status: "pending" } } : m)));
    } catch (e) {
      setError(e instanceof Error ? e.message : "送れませんでした");
    } finally {
      setSending(null);
    }
  };

  const usable = !!home?.configured && !home.usage.overLimit;
  const empty = !messages.length && !busy && !opening;

  return (
    <SimplePage title="AI経理相談" lead="経費の科目、必要な書類、帳簿の数字の見方などを、AIに相談できます。">
      {loadError ? (
        <div className="flex flex-wrap items-center gap-4 border-l-3 border-destructive bg-card px-4 py-3">
          <p>{loadError}</p>
          <button type="button" onClick={loadHome} className={outlineButton}>
            もう一度読み込む
          </button>
        </div>
      ) : !home ? (
        <Skeleton rows={5} />
      ) : (
        <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_18rem]">
          <section aria-label="相談" className="min-w-0 border border-border bg-card">
            <div className="flex items-center gap-4 border-b border-border p-4 sm:px-6">
              <ConsultAvatar state={state} className="size-20" />
              <div className="min-w-0 flex-1">
                <p className="font-medium">AIの相談係</p>
                <p role="status" className="text-ui-note text-muted-foreground">
                  {searching ? "帳簿を調べています" : STATUS[state]}
                </p>
              </div>
              {messages.length > 0 && (
                <button type="button" onClick={startNew} disabled={busy} className={outlineButton}>
                  <MessageSquarePlus className="size-5" aria-hidden />
                  <span className="max-sm:sr-only">新しい相談</span>
                </button>
              )}
            </div>

            <div className="space-y-6 p-4 sm:p-6">
              {opening && <Skeleton rows={3} />}
              {empty && (
                <div className="space-y-4">
                  <p>たとえば、こんなことを聞けます。</p>
                  <ul className="grid gap-2 sm:grid-cols-2">
                    {EXAMPLES.map((x) => (
                      <li key={x}>
                        <button
                          type="button"
                          disabled={!usable}
                          onClick={() => {
                            setQuestion(x);
                            inputRef.current?.focus();
                          }}
                          className="h-full min-h-12 w-full cursor-pointer border border-border px-4 py-2 text-left [word-break:auto-phrase] hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {x}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {!opening && messages.map((m) => <ConsultMessageRow key={m.id} message={m} firmName={home.firmName} sending={sending === m.review?.id} onSend={send} />)}
              {busy && (
                <>
                  <ConsultMessageRow message={{ id: "asked", role: "user", content: asked, authorName: null, createdAt: "", review: null }} />
                  <ConsultMessageRow message={{ id: "partial", role: "assistant", content: partial || (searching ? "帳簿を調べています…" : "考えています…"), authorName: null, createdAt: "", review: null }} waiting={!partial} />
                </>
              )}
              {error && (
                <p role="alert" className="border-l-3 border-destructive bg-destructive/10 px-4 py-3">
                  {error}
                </p>
              )}
              <div ref={endRef} />
            </div>

            <form
              className="border-t border-border p-4 sm:p-6"
              onSubmit={(e) => {
                e.preventDefault();
                void ask();
              }}
            >
              {!home.configured ? (
                <p>AI経理相談は準備中です。使えるようになるまで、しばらくお待ちください。</p>
              ) : home.usage.overLimit ? (
                <p>今月の利用枠を使い切りました。来月1日にまた使えます。急ぐときは、管理者に枠を増やすよう頼んでください。</p>
              ) : (
                <>
                  <label htmlFor="consult-question" className="mb-2 block font-medium">
                    相談の内容
                  </label>
                  <textarea
                    id="consult-question"
                    ref={inputRef}
                    value={question}
                    maxLength={2000}
                    rows={3}
                    onChange={(e) => setQuestion(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void ask();
                      }
                    }}
                    aria-describedby="consult-question-note"
                    className="block w-full resize-y border border-muted-foreground bg-card px-4 py-2 text-ui-body text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
                  />
                  <p id="consult-question-note" className="mt-1 text-ui-note text-muted-foreground">
                    マイナンバーや口座番号は書かないでください。
                  </p>
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
                    <label className="inline-flex min-h-10 cursor-pointer items-center gap-2 pointer-coarse:min-h-12">
                      <input type="checkbox" checked={shareBooks} onChange={(e) => setShareBooks(e.target.checked)} className="size-5 accent-primary" />
                      帳簿の数字を見せる
                    </label>
                    <button type="submit" disabled={busy || !question.trim()} className={primaryButton}>
                      <Send className="size-5" aria-hidden />
                      相談する
                    </button>
                  </div>
                </>
              )}
            </form>
          </section>

          <div className="space-y-8">
            <UsagePanel usage={home.usage} />
            <Panel title="これまでの相談">
              {home.threads.length === 0 ? (
                <p className="text-muted-foreground">まだありません。</p>
              ) : (
                <ul className="-mx-4 max-h-96 overflow-y-auto sm:-mx-6">
                  {home.threads.map((t) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        onClick={() => void openThread(t.id)}
                        disabled={busy}
                        aria-current={t.id === threadId ? "true" : undefined}
                        className={cn(
                          "w-full cursor-pointer border-l-3 px-4 py-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary sm:px-6",
                          t.id === threadId ? "border-primary bg-primary/10" : "border-transparent hover:bg-muted/40"
                        )}
                      >
                        <span className="block [word-break:auto-phrase]">{t.title}</span>
                        <span className="block text-ui-note text-muted-foreground">{formatDate(t.updatedAt)}</span>
                        {t.unread && <span className="mt-1 inline-block bg-notice px-2 py-1 text-ui-note font-medium text-notice-foreground">税理士の返事</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
            <Panel title="ご利用の前に">
              <ul className="list-disc space-y-2 pl-5 text-ui-note [word-break:auto-phrase]">
                <li>答えているのはAIで、税理士ではありません。間違えることもあります。</li>
                <li>{home.firmName ? `税額や申告の判断は、${home.firmName}が確かめてからお返しします。` : "税額や申告の判断は、税理士か税務署に確かめてください。"}</li>
                <li>相談の文と帳簿の数字は、AI（米国 Anthropic 社の Claude）に送られます。</li>
                <li>相談は、同じ会社のほかの人の画面には出ません。{home.firmName && "税理士には、送ると決めた質問だけが届きます。"}</li>
                <li>
                  税金の決まりは、
                  <a href="https://www.nta.go.jp/taxes/shiraberu/taxanswer/index2.htm" target="_blank" rel="noopener noreferrer" className={textLink}>
                    国税庁のタックスアンサー
                  </a>
                  でも調べられます。
                </li>
              </ul>
            </Panel>
          </div>
        </div>
      )}
    </SimplePage>
  );
}
