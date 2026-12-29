import type { ConsultUsage } from "./service";

/** 相談の返事として、サーバーから少しずつ届くもの */
export type ConsultEvent =
  | { t: "text"; d: string }
  | { t: "search" }
  | { t: "done"; threadId: string; messageId: string; review: { id: string; question: string } | null; text: string; usage: ConsultUsage }
  | { t: "error"; message: string };
