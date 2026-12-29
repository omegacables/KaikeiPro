import { CircleCheck, Clock, Send } from "lucide-react";
import type { ConsultMessage } from "@/actions/ai-consult";
import { outlineButton } from "@/components/simple/parts";
import { cn } from "@/lib/utils";

/** 相談のやり取りの1つ分。自分の質問は右に、返事は左に出す */
export function ConsultMessageRow({
  message: m,
  waiting,
  firmName,
  sending,
  onSend,
}: {
  message: ConsultMessage;
  waiting?: boolean;
  firmName?: string | null;
  sending?: boolean;
  onSend?: (reviewId: string) => void;
}) {
  const mine = m.role === "user";
  return (
    <div className={cn("flex flex-col", mine ? "items-end" : "items-start")}>
      <p className="mb-1 text-ui-note font-medium text-muted-foreground">
        {mine ? "あなた" : m.role === "advisor" ? `税理士の返事（${m.authorName ?? "顧問の税理士"}）` : "AI"}
      </p>
      <div
        className={cn(
          "max-w-[45rem] px-4 py-3 break-words whitespace-pre-wrap [word-break:auto-phrase]",
          mine ? "bg-primary/10" : m.role === "advisor" ? "border border-primary bg-card" : "border border-border bg-background/40",
          waiting && "text-muted-foreground"
        )}
      >
        {m.content}
      </div>
      {m.review && (
        <div className="mt-2 w-full max-w-[45rem] border-l-3 border-primary bg-primary/10 px-4 py-3">
          {m.review.status === "draft" ? (
            <>
              <p className="font-medium">{firmName ? `${firmName}に、この内容で聞けます` : "この内容で税理士に聞けます"}</p>
              <p className="mt-1 whitespace-pre-wrap break-words">{m.review.question}</p>
              <button type="button" disabled={sending} onClick={() => onSend?.(m.review!.id)} className={cn(outlineButton, "mt-3")}>
                <Send className="size-5" aria-hidden />
                {sending ? "送っています" : "税理士に聞く"}
              </button>
            </>
          ) : m.review.status === "pending" ? (
            <p className="flex items-start gap-2">
              <Clock className="mt-1 size-5 shrink-0" aria-hidden />
              税理士に送りました。返事が来ると、左のメニューに赤い印が出ます。
            </p>
          ) : (
            <p className="flex items-start gap-2">
              <CircleCheck className="mt-1 size-5 shrink-0 text-success" aria-hidden />
              税理士から返事が来ています。
            </p>
          )}
        </div>
      )}
    </div>
  );
}
