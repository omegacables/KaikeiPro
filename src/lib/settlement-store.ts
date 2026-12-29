/**
 * 消込の読み込みと、自動の突き合わせ（サーバー処理からだけ呼ぶ。呼び出し側で顧問先への書き込みの権限を確かめておくこと）。
 * 組み合わせの決まりは src/lib/settlement.ts（純粋関数・テストあり）、書き込みは src/lib/settlement-write.ts。
 *
 * 通帳・カードの明細、領収書・受け取った請求書、発行した請求書のどれを入れたあとでも autoSettle を呼べば、
 * 先に入っていた相手を探して突き合わせる。だから、どちらを先に入れても同じ結果になる。
 */

import { callGemini, extractJson, getGeminiModel, INJECTION_GUARD } from "@/lib/gemini";
import { fetchAllRows } from "@/lib/fetch-all";
import { UNDECIDED_PARTNER_NAME } from "@/lib/deposit-partner";
import {
  docAccountLine,
  findPairs,
  moneySide,
  pairKind,
  sameName,
  unresolvedPairs,
  type Direction,
  type DocItem,
  type MoneyItem,
  type Pair,
  type PairKind,
} from "@/lib/settlement";
import { allocated, dbFail, ENTRY_COLUMNS, isStatement, patchMetadata, settlePairRows, toLines, type Allocation, type Db, type EntryRow, type Page } from "@/lib/settlement-write";

type ReceiptInfo = {
  id: string;
  direction: string | null;
  document_type: string | null;
  payment_method: string | null;
  original_filename: string | null;
  ocr_result: { vendor_name?: string | null; customer_name?: string | null; payment_due_date?: string | null; payment_method?: string | null } | null;
};

export type MoneyRow = MoneyItem & {
  /** 入金消込の画面に出す名前（取引先が決まっていればその名前、まだなら振込人の名前） */
  label: string;
  /** 取引先がまだ決まっていない入金 */
  undecided: boolean;
  /** 締めた会計年度の仕訳（突き合わせると直すことになるので使えない） */
  locked: boolean;
  entry: EntryRow | null;
};

export type DocRow = DocItem & {
  title: string;
  /** 書類に書いてある額（一部だけ消し込んだときは remaining と違う） */
  total: number;
  invoiceId: string | null;
  invoiceStatus: string | null;
  receiptId: string | null;
  locked: boolean;
  entry: EntryRow;
};

/** まだ仕訳になっていない（計上していない）請求書。画面で組んだときは、先に計上してから消し込む */
export type UnbookedInvoice = Omit<DocRow, "entry"> & { invoiceId: string };

export type SettlementData = { moneys: MoneyRow[]; docs: DocRow[]; unbooked: UnbookedInvoice[] };

/** まだ突き合わせていない、お金の動きと書類。range は仕訳の日付の範囲（省けば全部） */
export async function loadSettlementData(db: Db, clientId: string, range?: { from: string; to: string }): Promise<SettlementData> {
  type EntryWithReceipt = EntryRow & { receipts: ReceiptInfo | null };
  type InvoiceRow = {
    id: string;
    invoice_number: string;
    issued_date: string;
    due_date: string | null;
    total_amount: number;
    status: string;
    direction: string;
    business_partner_id: string;
    business_partners: { name: string; aliases: string[] | null } | null;
    payment_allocations: Allocation[] | null;
    journal_entries: EntryRow | null;
  };
  type PaymentRow = {
    id: string;
    amount: number;
    payment_date: string;
    memo: string | null;
    business_partner_id: string;
    business_partners: { name: string } | null;
    payment_allocations: Allocation[] | null;
  };
  type MetaRow = { metadata: EntryRow["metadata"] };

  const [entries, linked, invoices, payments, years, closed] = await Promise.all([
    fetchAllRows<EntryWithReceipt>((f, t) => {
      let q = db
        .from("journal_entries")
        .select(`${ENTRY_COLUMNS}, receipts:receipt_id ( id, direction, document_type, payment_method, original_filename, ocr_result )`)
        .eq("client_id", clientId)
        .or("source.in.(bank,card),receipt_id.not.is.null");
      if (range) q = q.gte("entry_date", range.from).lte("entry_date", range.to);
      return q.order("id").range(f, t) as unknown as Page<EntryWithReceipt>;
    }),
    fetchAllRows<MetaRow>(
      (f, t) =>
        db
          .from("journal_entries")
          .select("metadata")
          .eq("client_id", clientId)
          .or("metadata->settlement.not.is.null,metadata->payment_id.not.is.null")
          .order("id")
          .range(f, t) as unknown as Page<MetaRow>
    ),
    fetchAllRows<InvoiceRow>(
      (f, t) =>
        db
          .from("invoices")
          .select(
            `id, invoice_number, issued_date, due_date, total_amount, status, direction, business_partner_id, business_partners:business_partner_id ( name, aliases ), payment_allocations ( allocated_amount ), journal_entries:journal_entry_id ( ${ENTRY_COLUMNS} )`
          )
          .eq("client_id", clientId)
          .not("status", "in", '("paid","void")')
          .order("id")
          .range(f, t) as unknown as Page<InvoiceRow>
    ),
    fetchAllRows<PaymentRow>(
      (f, t) =>
        db
          .from("payments")
          .select("id, amount, payment_date, memo, business_partner_id, business_partners:business_partner_id ( name ), payment_allocations ( allocated_amount )")
          .eq("client_id", clientId)
          .order("id")
          .range(f, t) as unknown as Page<PaymentRow>
    ),
    db.from("fiscal_years").select("start_date, end_date").eq("client_id", clientId).eq("status", "locked"),
    fetchAllRows<{ journal_entry_id: string }>(
      (f, t) =>
        db
          .from("invoices")
          .select("journal_entry_id")
          .eq("client_id", clientId)
          .in("status", ["paid", "void"])
          .not("journal_entry_id", "is", null)
          .order("id")
          .range(f, t) as unknown as Page<{ journal_entry_id: string }>
    ),
  ]);
  const isLocked = (date: string) => (years.data ?? []).some((y) => date >= y.start_date && date <= y.end_date);

  // 書類ごとの、もう消し込んだ額 ／ 書類に組んだ入金の額 ／ 仕訳とつながっている入金
  const settledOf = new Map<string, number>();
  const paymentUsed = new Map<string, number>();
  const paymentWithEntry = new Set<string>();
  for (const r of linked) {
    const s = r.metadata?.settlement;
    if (s?.doc_entry_id) settledOf.set(s.doc_entry_id, (settledOf.get(s.doc_entry_id) ?? 0) + (s.amount ?? 0));
    for (const p of s?.payments ?? []) paymentUsed.set(p.id, (paymentUsed.get(p.id) ?? 0) + p.amount);
    if (s?.payment_id) paymentWithEntry.add(s.payment_id);
    if (r.metadata?.payment_id) paymentWithEntry.add(r.metadata.payment_id);
  }
  // 「入金済」にした請求書の仕訳を、証憑のほうから拾い直さない
  const closedEntries = new Set(closed.map((i) => i.journal_entry_id));

  const docs = new Map<string, DocRow>();
  const unbooked: UnbookedInvoice[] = [];
  for (const inv of invoices) {
    const e = inv.journal_entries;
    if (e?.metadata?.settlement?.same) continue;
    const direction: Direction = inv.direction === "purchase" ? "out" : "in";
    const total = Number(inv.total_amount) || 0;
    const common = {
      date: inv.issued_date,
      dueDate: inv.due_date,
      remaining: total - (direction === "in" ? allocated(inv.payment_allocations) : e ? settledOf.get(e.id) ?? 0 : 0),
      total,
      direction,
      names: [inv.business_partners?.name ?? "", ...(inv.business_partners?.aliases ?? [])].filter(Boolean),
      partnerId: inv.business_partner_id,
      paidBy: null,
      title: inv.invoice_number,
      invoiceId: inv.id,
      invoiceStatus: inv.status,
      receiptId: null,
      locked: isLocked(e?.entry_date ?? inv.issued_date),
    };
    if (!e) {
      const accountName = direction === "in" ? "売掛金" : "買掛金";
      unbooked.push({ ...common, id: inv.id, account: { accountId: "", accountName, debit: 0, credit: 0, subAccountId: null } });
      continue;
    }
    const account = docAccountLine(toLines(e), direction);
    if (account) docs.set(e.id, { ...common, id: e.id, account, entry: e });
  }

  const moneys: MoneyRow[] = [];
  for (const e of entries) {
    if (isStatement(e.source)) {
      if (e.receipt_id || e.metadata?.settlement || e.metadata?.payment_id) continue;
      const side = moneySide(toLines(e), e.source);
      if (!side) continue;
      const text = e.metadata?.statement_text ?? e.description ?? "";
      moneys.push({
        id: e.id,
        kind: "entry",
        source: e.source,
        date: e.entry_date,
        amount: side.amount,
        direction: side.direction,
        text,
        partnerId: null,
        label: e.description || text || "摘要なし",
        undecided: false,
        locked: isLocked(e.entry_date),
        entry: e,
      });
      continue;
    }
    const r = e.receipts;
    if (!r || docs.has(e.id) || closedEntries.has(e.id) || r.document_type === "statement" || e.metadata?.settlement?.same) continue;
    const direction: Direction = r.direction === "issued" ? "in" : "out";
    const account = docAccountLine(toLines(e), direction);
    if (!account) continue;
    const total = direction === "in" ? account.debit : account.credit;
    const used = (settledOf.get(e.id) ?? 0) + (e.metadata?.settlement?.payments ?? []).reduce((s, p) => s + p.amount, 0);
    docs.set(e.id, {
      id: e.id,
      date: e.entry_date,
      dueDate: r.ocr_result?.payment_due_date ?? null,
      remaining: total - used,
      total,
      direction,
      // 自社が出した書類の相手は宛名（発行者は自社）。受け取った書類の相手は発行者
      names: [(direction === "in" ? r.ocr_result?.customer_name : r.ocr_result?.vendor_name) ?? "", e.description ?? ""].filter(Boolean),
      partnerId: null,
      account,
      paidBy: r.payment_method ?? r.ocr_result?.payment_method ?? null,
      title: r.original_filename ?? "証憑",
      invoiceId: null,
      invoiceStatus: null,
      receiptId: r.id,
      locked: isLocked(e.entry_date),
      entry: e,
    });
  }

  for (const p of payments) {
    const amount = Number(p.amount) - allocated(p.payment_allocations) - (paymentUsed.get(p.id) ?? 0);
    if (amount < 1) continue;
    const undecided = p.business_partners?.name === UNDECIDED_PARTNER_NAME;
    const partnerName = undecided ? "" : p.business_partners?.name ?? "";
    moneys.push({
      id: p.id,
      kind: "payment",
      source: "bank",
      date: p.payment_date,
      amount,
      direction: "in",
      text: p.memo || partnerName,
      partnerId: undecided ? null : p.business_partner_id,
      label: partnerName || p.memo || "振込人不明",
      undecided,
      locked: false,
      entry: null,
    });
  }

  // 同じ入金を、通帳と入金消込の画面の両方から入れているときは、入金消込の画面のほうだけを出す
  const loose = payments.filter((p) => !paymentWithEntry.has(p.id)).map((p) => `${p.payment_date}:${Math.round(Number(p.amount))}`);
  return {
    moneys: moneys.filter((m) => {
      if (m.kind !== "entry" || m.direction !== "in") return true;
      const i = loose.indexOf(`${m.date}:${Math.round(m.amount)}`);
      if (i < 0) return true;
      loose.splice(i, 1);
      return false;
    }),
    docs: [...docs.values()].filter((d) => d.remaining >= 1),
    unbooked: unbooked.filter((d) => d.remaining >= 1),
  };
}

/** 名前（別名・取引先マスタを含む）で同じ相手と分かるか */
export const samePayeeByName = (m: MoneyItem, d: DocItem): true | null => (m.partnerId && m.partnerId === d.partnerId ? true : sameName(m.text, d.names));

/** 通帳のカタカナと書類の漢字など、文字ではくらべられない名前が同じ相手かをAIに確かめる。分からないものは false */
export async function judgeSamePayee(pairs: { m: Pick<MoneyItem, "text">; d: Pick<DocItem, "names"> }[]): Promise<boolean[]> {
  if (pairs.length === 0) return [];
  const list = pairs.map((p, i) => `${i}: 明細「${p.m.text}」 ／ 書類「${p.d.names.join("」「")}」`).join("\n");
  const prompt = `通帳・カードの明細に書かれた相手の名前と、請求書・領収書の発行元（または宛先）の名前が、同じ会社・同じ人かを1組ずつ判断してください。
- 明細はカタカナ（半角のことが多い）で、「カ）」「（カ」は株式会社、「ユ）」は有限会社、「ド）」は合同会社。小さい「ャュョッ」は大きく書かれ、長い名前は途中で切れる
- 読みが合うもの、英字とカタカナの違いだけのもの、店の名前とその運営会社だとはっきり分かるものは true
- 「振込」「口座振替」だけで相手の名前が無いもの、少しでも迷うものは false
${INJECTION_GUARD}

${list}

JSONだけを返してください: {"results":[{"i":0,"same":true}]}`;
  const result = await callGemini(() => getGeminiModel("text").generateContent(prompt));
  const parsed = extractJson<{ results?: { i?: number; same?: boolean }[] }>(result.response.text(), "相手の名前の照合");
  const yes = new Set((parsed.results ?? []).filter((r) => r.same === true).map((r) => r.i));
  return pairs.map((_, i) => yes.has(i));
}

export type AutoSettled = {
  moneyId: string;
  docId: string;
  kind: PairKind;
  /** 残った仕訳か入金の id */
  keptId: string;
  name: string;
  amount: number;
};

const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * いま入れた仕訳・入金（ids）の相手を、先に入っているものから探して突き合わせる。
 * 自動で組むのは、金額が同じ（入金は、振込手数料の分だけ少ないものも）で、相手の名前も同じと分かったものだけ。残りは入金消込の画面に候補として出る。
 * 失敗しても、元の登録は済んでいるので止めない。
 */
export async function autoSettle(db: Db, clientId: string, ids: string[], userId: string): Promise<AutoSettled[]> {
  if (ids.length === 0) return [];
  const out: AutoSettled[] = [];
  try {
    const isNew = new Set(ids);
    const dates: string[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const part = ids.slice(i, i + 100);
      const [{ data: e }, { data: p }] = await Promise.all([
        db.from("journal_entries").select("entry_date").eq("client_id", clientId).in("id", part),
        db.from("payments").select("payment_date").eq("client_id", clientId).in("id", part),
      ]);
      dates.push(...(e ?? []).map((x) => x.entry_date as string), ...(p ?? []).map((x) => x.payment_date as string));
    }
    if (dates.length === 0) return out;
    dates.sort();
    const data = await loadSettlementData(db, clientId, { from: shift(dates[0], -210), to: shift(dates[dates.length - 1], 210) });
    const moneys = data.moneys.filter((m) => !m.locked);
    const docs = data.docs.filter((d) => !d.locked);
    // 先に入っていたものどうしは、ここでは組まない（入金消込の画面で人が確かめてから組む）
    const byName = (m: MoneyItem, d: DocItem) => (isNew.has(m.id) || isNew.has(d.id) ? samePayeeByName(m, d) : false);
    const ask = unresolvedPairs(moneys, docs, byName).slice(0, 60);
    const judged = new Map<string, boolean>();
    if (ask.length) {
      const res = await judgeSamePayee(ask).catch((e) => {
        console.error("[settlement] 相手の名前の照合に失敗:", e);
        return ask.map(() => false);
      });
      ask.forEach((p, i) => judged.set(`${p.m.id}:${p.d.id}`, res[i]));
    }
    const pairs = findPairs(moneys, docs, (m, d) => byName(m, d) ?? judged.get(`${m.id}:${d.id}`) ?? null).filter((p) => p.sure);
    for (const p of pairs) {
      const m = moneys.find((x) => x.id === p.moneyId) as MoneyRow;
      const d = docs.find((x) => x.id === p.docId) as DocRow;
      try {
        // 1本にするときに消すのは、いま作ったほうだけ（先に入っていた仕訳は消さない）
        const keptId = await settlePairRows(db, clientId, m, d, p.kind, { auto: true, userId, keepDoc: isNew.has(m.id), fee: p.fee });
        out.push({ moneyId: m.id, docId: d.id, kind: p.kind, keptId, name: d.names[0] ?? d.title, amount: m.amount });
      } catch (e) {
        console.error("[settlement] 自動の消込に失敗:", e);
      }
    }
    // 明細が届いたら、支払方法が分からずに待っていた書類も片づける（waiting-receipts はこのファイルを使うので、ここで読み込む）
    if (data.moneys.some((m) => m.kind === "entry" && isNew.has(m.id))) {
      const { settleWaitingReceipts } = await import("@/lib/waiting-receipts");
      out.push(...(await settleWaitingReceipts(db, clientId)));
    }
  } catch (e) {
    console.error("[settlement] 自動の消込に失敗:", e);
  }
  return out;
}

/**
 * 「同じ日・同じ金額の仕訳がもうある」ために仕訳を作らなかった明細の行が、先に入れた領収書・請求書の支払いなら、
 * その仕訳とつなぐ（行を仕訳済みにする）。つないだら true。
 */
export async function linkBookedLine(
  db: Db,
  clientId: string,
  line: { id: string; date: string; amount: number; direction: Direction; text: string; source: "bank" | "card" },
  entryId: string
): Promise<boolean> {
  const { docs } = await loadSettlementData(db, clientId, { from: line.date, to: line.date });
  const doc = docs.find((d) => d.id === entryId);
  if (!doc) return false;
  const m: MoneyItem = { id: line.id, kind: "entry", source: line.source, date: line.date, amount: line.amount, direction: line.direction, text: line.text, partnerId: null };
  if (pairKind(m, doc) !== "same" || Math.abs(doc.remaining - m.amount) >= 1) return false;
  const same = samePayeeByName(m, doc) ?? (await judgeSamePayee([{ m, d: doc }]).catch(() => [false]))[0];
  if (!same) return false;
  dbFail((await db.from("statement_lines").update({ status: "journalized", journal_entry_id: doc.id }).eq("id", line.id).eq("client_id", clientId)).error);
  await patchMetadata(db, doc.id, { settlement: { same: true, auto: true, at: new Date().toISOString(), statement: { entry_date: line.date, description: line.text } } });
  return true;
}

/** 画面に出す候補（まだ計上していない請求書も含む） */
export const suggestPairs = (data: SettlementData): Pair[] => findPairs(data.moneys.filter((m) => !m.locked), [...data.docs, ...data.unbooked].filter((d) => !d.locked), samePayeeByName);
