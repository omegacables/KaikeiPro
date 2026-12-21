/**
 * 通帳・カードの明細から作った仕訳と、定期仕訳・給与から作った仕訳の二重を見つける。
 *
 * 通帳の取り込みは「同じ日・同じ金額の仕訳が先にあるか」を見て止める（bank-reference.ts の findSameMoneyEntry）。
 * 通帳を先に入れて、あとから定期仕訳・給与の仕訳を作ったときは、この逆の向きで確かめて知らせる。
 * 別の支払いかもしれないので、作るのは止めない。
 */

import { findSameMoneyEntry, type PastEntry } from "@/lib/bank-reference";
import { fetchAllRows } from "@/lib/fetch-all";
import type { createServerSupabaseClient } from "@/lib/supabase";

type Db = Awaited<ReturnType<typeof createServerSupabaseClient>>;

export type StatementDuplicate = {
  /** 明細から作った仕訳 */
  entryId: string;
  date: string;
  description: string;
  amount: number;
  /** いま作った側の仕訳の摘要（給与は「○○ ほか2件（合計が同じ）」になることがある） */
  sameAs: string;
};

export type EntryForDuplicate = PastEntry & { id: string; source: string };

/** 明細から作った仕訳か。カードの月次引き落とし（card・未払金を減らす）は、下の金額の向きで外れる */
const fromStatement = (e: EntryForDuplicate) => e.source === "bank" || e.source === "card";

/** made（いま作った仕訳）と、同じ日・同じ向き・同じ金額の明細の仕訳を探す（純粋関数） */
export function findStatementDuplicates(entries: EntryForDuplicate[], made: ReadonlySet<string>): StatementDuplicate[] {
  const candidates = entries.filter((e) => made.has(e.id));
  const out: StatementDuplicate[] = [];
  for (const e of entries) {
    if (made.has(e.id) || !fromStatement(e)) continue;
    const isMoney = (name: string) => (e.source === "card" ? name === "未払金" : /預金/.test(name));
    const money = e.lines.filter((l) => isMoney(l.accountName));
    if (money.length !== 1) continue;
    const direction = money[0].debit > 0 ? "in" : "out";
    // カードの明細は利用（未払金が増える）だけを見る。返金・引き落としは定期仕訳・給与と重ならない
    if (e.source === "card" && direction === "in") continue;
    const amount = direction === "in" ? money[0].debit : money[0].credit;
    const codes = new Set(entries.flatMap((x) => x.lines).filter((l) => isMoney(l.accountName)).map((l) => l.accountCode));
    const hit = findSameMoneyEntry(candidates, e.date, amount, direction, (code) => codes.has(code));
    if (hit) out.push({ entryId: e.id, date: e.date, description: e.description, amount, sameAs: hit.description });
  }
  return out;
}

/**
 * いま作った仕訳（entryIds）の二重を、データベースから探す。
 * payroll: 給与は1人1本で、通帳は全員分の1行のことがある。先に作ってある同じ日の給与の仕訳も合わせて数える
 */
export async function loadStatementDuplicates(db: Db, clientId: string, entryIds: string[], opts: { payroll?: boolean } = {}): Promise<StatementDuplicate[]> {
  if (entryIds.length === 0) return [];
  const { data: made, error } = await db.from("journal_entries").select("id, entry_date").eq("client_id", clientId).in("id", entryIds);
  if (error) throw new Error(error.message);
  const dates = [...new Set((made ?? []).map((e) => e.entry_date as string))];
  if (dates.length === 0) return [];
  type Row = {
    id: string;
    entry_date: string;
    description: string | null;
    source: string;
    metadata: { origin?: string } | null;
    journal_entry_lines: { debit_amount: number | null; credit_amount: number | null; accounts: { code: string; name: string } | null }[] | null;
  };
  const rows = await fetchAllRows<Row>((from, to) =>
    db
      .from("journal_entries")
      .select("id, entry_date, description, source, metadata, journal_entry_lines ( debit_amount, credit_amount, accounts:account_id ( code, name ) )")
      .eq("client_id", clientId)
      .in("entry_date", dates)
      .order("id")
      .range(from, to) as unknown as PromiseLike<{ data: Row[] | null; error: { message: string } | null }>
  );
  const ids = new Set((made ?? []).map((e) => e.id as string));
  if (opts.payroll) for (const r of rows) if (r.metadata?.origin === "payroll") ids.add(r.id);
  return findStatementDuplicates(
    rows.map((r) => ({
      id: r.id,
      date: r.entry_date,
      description: r.description ?? "",
      source: r.source,
      lines: (r.journal_entry_lines ?? []).map((l) => ({
        accountCode: l.accounts?.code ?? "",
        accountName: l.accounts?.name ?? "",
        debit: Number(l.debit_amount) || 0,
        credit: Number(l.credit_amount) || 0,
        taxCategory: null,
        subAccount: null,
      })),
    })),
    ids
  );
}
