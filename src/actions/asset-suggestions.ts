"use server";

/**
 * 固定資産の提案（決まりは src/lib/asset-suggest.ts）。
 *
 * AIの判断は仕訳の metadata.asset_check に残し、同じ仕訳を何度も聞かない。
 * まだ答えていない提案がある仕訳には metadata.asset_open = true を付け、ダッシュボードの「未処理の作業」で数える。
 * 登録すると、台帳に載せたうえで、仕訳の科目も消耗品費などから固定資産に直す（直さないと、経費と減価償却で二重になる）。
 */

import { createAdminSupabaseClient } from "@/lib/supabase";
import { assertClientAccess, assertClientWriter } from "@/lib/authz";
import { fetchAllRows } from "@/lib/fetch-all";
import { callGemini, extractJson, getGeminiModel, INJECTION_GUARD } from "@/lib/gemini";
import { toResult, type ActionResult } from "@/lib/action-result";
import { fiscalPeriodContaining, type FiscalPeriodRow } from "@/lib/fiscal";
import { isFixedAssetAccount } from "@/lib/tax-category";
import { MAX_USEFUL_LIFE, MIN_USEFUL_LIFE, type DepreciationMethod } from "@/lib/depreciation";
import {
  ASSET_KINDS,
  SMALL_ANNUAL_LIMIT,
  accountForKind,
  assetCandidates,
  assetKindList,
  isAssetKind,
  methodOptions,
  type AssetKind,
  type CandidateEntry,
  type MethodOption,
} from "@/lib/asset-suggest";
import type { Json } from "@/types/database";

type Db = ReturnType<typeof createAdminSupabaseClient>;

/** 1つの行への判断。verdict: yes=提案中 / no=AIが違うと判断 / dismissed=人が違うと答えた / registered=登録した */
type Check = {
  line_id: string;
  amount: number;
  verdict: "yes" | "no" | "dismissed" | "registered";
  name?: string;
  kind?: AssetKind;
  asset_id?: string;
  /** 登録で科目を直した行の、元の科目（資産を消したときに戻す） */
  from_account_id?: string;
  from_sub_account_id?: string | null;
};

type EntryRow = {
  id: string;
  entry_date: string;
  description: string | null;
  source: string;
  metadata: ({ asset_check?: Check[]; asset_open?: boolean; origin?: string; statement_text?: string } & Record<string, unknown>) | null;
  receipts: { ocr_result: { vendor_name?: string | null; items?: string[] | null } | null } | null;
  journal_entry_lines: {
    id: string;
    account_id: string;
    sub_account_id: string | null;
    debit_amount: number | null;
    accounts: { name: string; account_categories: { type: string } | null } | null;
  }[];
};

export type AssetSuggestion = {
  entryId: string;
  lineId: string;
  date: string;
  description: string;
  /** 取得価額（帳簿の額。税抜経理なら税抜） */
  amount: number;
  /** いまの科目 */
  currentAccount: string;
  /** もう固定資産の科目になっている（台帳に載せるだけ） */
  booked: boolean;
  name: string;
  kindLabel: string;
  accountId: string;
  usefulLife: number | null;
  methods: MethodOption[];
};

export type AssetSuggestions = { items: AssetSuggestion[]; accounts: { id: string; name: string }[] };

/** 何年前の仕訳まで見るか */
const LOOK_BACK_DAYS = 730;

async function loadEntries(db: Db, clientId: string) {
  const from = new Date(Date.now() - LOOK_BACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const [entries, assets, client, years, accountRows] = await Promise.all([
    fetchAllRows<EntryRow>(
      (f, t) =>
        db
          .from("journal_entries")
          .select(
            "id, entry_date, description, source, metadata, receipts:receipt_id ( ocr_result ), journal_entry_lines!inner ( id, account_id, sub_account_id, debit_amount, accounts:account_id ( name, account_categories ( type ) ) )"
          )
          .eq("client_id", clientId)
          .eq("needs_review", false)
          .gte("entry_date", from)
          // 10万円以上の借方がある仕訳だけ
          .gte("journal_entry_lines.debit_amount", 100_000)
          .order("id")
          .range(f, t) as unknown as PromiseLike<{ data: EntryRow[] | null; error: { message: string } | null }>
    ),
    db.from("fixed_assets").select("id, acquisition_date, acquisition_cost, depreciation_method").eq("client_id", clientId),
    db.from("clients").select("name, fiscal_year_start_month, entity_type").eq("id", clientId).single(),
    db.from("fiscal_years").select("start_date, end_date, status").eq("client_id", clientId),
    db.from("accounts").select("id, code, name, client_id, account_categories ( type )").or(`client_id.eq.${clientId},client_id.is.null`).eq("is_active", true).order("code"),
  ]);
  if (assets.error || client.error) throw new Error(assets.error?.message ?? client.error?.message);
  const locked = (years.data ?? []).filter((y) => y.status === "locked");
  type A = { id: string; name: string; client_id: string | null; account_categories: { type: string } | null };
  const own = ((accountRows.data ?? []) as unknown as A[]).filter((a) => isFixedAssetAccount(a.account_categories?.type ?? "", a.name));
  // 同じ名前の科目は、その会社のものを使う
  const accounts = own.filter((a) => a.client_id || !own.some((b) => b.client_id && b.name === a.name)).map(({ id, name }) => ({ id, name }));
  return {
    entries: entries.filter((e) => !locked.some((y) => e.entry_date >= y.start_date && e.entry_date <= y.end_date)),
    assets: assets.data ?? [],
    client: client.data as { name: string; fiscal_year_start_month: number | null; entity_type: "individual" | "corporation" | null },
    years: (years.data ?? []) as unknown as FiscalPeriodRow[],
    accounts,
  };
}

type Loaded = Awaited<ReturnType<typeof loadEntries>>;

function candidatesOf(data: Loaded) {
  const byId = new Map(data.entries.map((e) => [e.id, e]));
  const entries: CandidateEntry[] = data.entries.map((e) => ({
    id: e.id,
    date: e.entry_date,
    source: e.source,
    origin: e.metadata?.origin ?? null,
    lines: e.journal_entry_lines.map((l) => ({ id: l.id, accountName: l.accounts?.name ?? "", accountType: l.accounts?.account_categories?.type ?? "", debit: Number(l.debit_amount) || 0 })),
  }));
  // 仕訳の行とつながっている資産は、金額で照らし合わせるまでもない
  // （仕訳を直すと行が作り直されてつながりが切れるので、そのときは金額と日付で照らし合わせる）
  const linked = new Set(
    data.entries.flatMap((e) => (e.metadata?.asset_check ?? []).filter((c) => c.asset_id && e.journal_entry_lines.some((l) => l.id === c.line_id)).map((c) => c.asset_id))
  );
  const registered = data.assets.filter((a) => !linked.has(a.id)).map((a) => ({ date: a.acquisition_date, cost: Number(a.acquisition_cost) }));
  return assetCandidates(entries, registered).map((c) => ({ ...c, row: byId.get(c.entry.id) as EntryRow, check: byId.get(c.entry.id)!.metadata?.asset_check?.find((k) => k.line_id === c.line.id) ?? null }));
}

type Candidate = ReturnType<typeof candidatesOf>[number];

async function saveChecks(db: Db, entryId: string, update: (checks: Check[]) => Check[]): Promise<void> {
  const { data, error } = await db.from("journal_entries").select("metadata").eq("id", entryId).single();
  if (error) throw new Error(error.message);
  const meta = (data.metadata as EntryRow["metadata"]) ?? {};
  const checks = update(meta.asset_check ?? []);
  const { error: saveError } = await db
    .from("journal_entries")
    .update({ metadata: { ...meta, asset_check: checks, asset_open: checks.some((c) => c.verdict === "yes") } as unknown as Json })
    .eq("id", entryId);
  if (saveError) throw new Error(saveError.message);
}

/** まだ判断していない候補を、AIに見てもらう（1回に30件まで） */
async function judge(db: Db, clientName: string, targets: Candidate[]): Promise<void> {
  if (targets.length === 0) return;
  const list = targets
    .map((c, i) => {
      const ocr = c.row.receipts?.ocr_result;
      const items = (ocr?.items ?? []).filter(Boolean).slice(0, 8).join("、");
      return `${i}: ${c.line.debit.toLocaleString()}円 科目「${c.line.accountName}」 摘要「${c.row.description ?? ""}」${c.row.metadata?.statement_text ? ` 明細「${c.row.metadata.statement_text}」` : ""}${ocr?.vendor_name ? ` 買った店「${ocr.vendor_name}」` : ""}${items ? ` 品目「${items}」` : ""}${c.booked ? "（もう固定資産の科目になっている）" : ""}`;
    })
    .join("\n");
  const prompt = `会社「${clientName}」の帳簿の仕訳から、固定資産（1年以上使う、1個または1組で10万円以上の物・ソフトウェア）を買ったものを選んでください。

【仕訳】
${list}

【種類】
${assetKindList()}

- asset: 固定資産を買ったと分かるものだけ true。何の手がかりも無いもの（「消耗品」だけ・スーパーや通販の名前だけ）、修理・部品の交換、毎月の利用料、広告、ホームページの制作、消耗品のまとめ買い、10万円未満の物をいくつも買った合計は false
- メーカー名・型番が書いてあるもの、家電・家具・機械・車の店で1つの物を買ったように見えるものは、何かがはっきりしなくても true にし、kind を other にする（利用者に確かめてもらう）
- name は書いてあることだけで付ける（例: 「Apple 製品（型番）」）。当て推量で製品名を書かない
- 「もう固定資産の科目になっている」ものは、必ず true
- kind: 上の種類の左の名前から1つ。当てはまるものが無ければ other
- name: 台帳に載せる短い資産名（例: ノートパソコン Dell Latitude）
${INJECTION_GUARD}

JSONだけを返してください: {"results":[{"i":0,"asset":true,"kind":"pc","name":"iPad"}]}`;
  const result = await callGemini(() => getGeminiModel("text").generateContent(prompt));
  const parsed = extractJson<{ results?: { i?: number; asset?: boolean; kind?: string; name?: string }[] }>(result.response.text(), "固定資産の見分け");
  const byIndex = new Map((parsed.results ?? []).map((r) => [r.i, r]));
  for (const [i, c] of targets.entries()) {
    const r = byIndex.get(i);
    if (!r) continue; // 返事が無かったものは、次に開いたときにもう一度聞く
    const yes = c.booked || r.asset === true;
    const check: Check = {
      line_id: c.line.id,
      amount: c.line.debit,
      verdict: yes ? "yes" : "no",
      ...(yes ? { kind: isAssetKind(r.kind) ? r.kind : "other", name: (r.name ?? "").trim().slice(0, 60) || c.row.description || c.line.accountName } : {}),
    };
    await saveChecks(db, c.entry.id, (old) => [...old.filter((k) => k.line_id !== c.line.id), check]);
    c.check = check;
  }
}

/** 提案の一覧。まだ見ていない仕訳があれば、AIに見てもらってから返す */
export async function getAssetSuggestions(clientId: string): Promise<ActionResult<AssetSuggestions>> {
  return toResult(async () => {
    await assertClientAccess(clientId);
    const db = createAdminSupabaseClient();
    const data = await loadEntries(db, clientId);
    const candidates = candidatesOf(data);
    await judge(db, data.client.name, candidates.filter((c) => !c.check).slice(0, 30)).catch((e) => console.error("[asset-suggest] AIの判断に失敗:", e));

    // 仕訳が直されて候補でなくなったものの「提案中」の印を外す
    const open = new Set(candidates.filter((c) => c.check?.verdict === "yes").map((c) => c.entry.id));
    for (const e of data.entries) {
      if (e.metadata?.asset_open && !open.has(e.id)) await saveChecks(db, e.id, (old) => old.filter((k) => k.verdict !== "yes"));
    }

    // 少額の特例の枠は、同じ期に登録済みのものと、上から順に提案するものを足して300万円まで
    const periodKey = (date: string) => fiscalPeriodContaining(data.years, data.client.fiscal_year_start_month, date).startDate;
    const used = new Map<string, number>();
    for (const a of data.assets) {
      if (a.depreciation_method !== "small_immediate") continue;
      const k = periodKey(a.acquisition_date);
      used.set(k, (used.get(k) ?? 0) + Number(a.acquisition_cost));
    }
    const items: AssetSuggestion[] = [];
    for (const c of candidates.filter((x) => x.check?.verdict === "yes").sort((a, b) => a.entry.date.localeCompare(b.entry.date))) {
      const kind = c.check?.kind ?? "other";
      const booked = c.booked ? data.accounts.find((a) => a.name === c.line.accountName) : null;
      const account = booked ?? accountForKind(kind, data.accounts);
      if (!account) continue;
      const k = periodKey(c.entry.date);
      const methods = methodOptions({ cost: c.line.debit, date: c.entry.date, accountName: account.name, entityType: data.client.entity_type, smallRoom: SMALL_ANNUAL_LIMIT - (used.get(k) ?? 0) });
      if (methods[0].method === "small_immediate") used.set(k, (used.get(k) ?? 0) + c.line.debit);
      items.push({
        entryId: c.entry.id,
        lineId: c.line.id,
        date: c.entry.date,
        description: c.row.description ?? "",
        amount: c.line.debit,
        currentAccount: c.line.accountName,
        booked: c.booked,
        name: c.check?.name ?? "",
        kindLabel: ASSET_KINDS[kind].label,
        accountId: account.id,
        usefulLife: ASSET_KINDS[kind].life,
        methods,
      });
    }
    return { items: items.reverse(), accounts: data.accounts };
  });
}

export type RegisterInput = { entryId: string; lineId: string; name: string; accountId: string; usefulLife: number; method: DepreciationMethod };

/** 提案のとおり台帳に登録し、仕訳の科目を固定資産に直す */
export async function registerSuggestedAsset(clientId: string, input: RegisterInput): Promise<ActionResult<null>> {
  return toResult(async () => {
    await assertClientWriter(clientId);
    const db = createAdminSupabaseClient();
    const data = await loadEntries(db, clientId);
    const c = candidatesOf(data).find((x) => x.entry.id === input.entryId && x.line.id === input.lineId);
    if (!c || (c.check && c.check.verdict !== "yes")) throw new Error("この仕訳は、もう登録されているか、直されています。画面を読み込み直してください");
    const account = data.accounts.find((a) => a.id === input.accountId);
    if (!account) throw new Error("勘定科目を選んでください");
    if (!input.name.trim()) throw new Error("資産名を入力してください");
    const life = input.method === "lump_sum" ? 3 : input.usefulLife;
    if (!Number.isInteger(life) || life < MIN_USEFUL_LIFE || life > MAX_USEFUL_LIFE) throw new Error(`耐用年数は${MIN_USEFUL_LIFE}〜${MAX_USEFUL_LIFE}年で入力してください`);
    const allowed = methodOptions({ cost: c.line.debit, date: c.entry.date, accountName: account.name, entityType: data.client.entity_type, smallRoom: SMALL_ANNUAL_LIMIT });
    if (!allowed.some((m) => m.method === input.method)) throw new Error("この資産では選べない償却方法です");

    const { data: asset, error } = await db
      .from("fixed_assets")
      .insert({
        client_id: clientId,
        name: input.name.trim(),
        account_id: account.id,
        category: account.name,
        acquisition_date: c.entry.date,
        acquisition_cost: Math.round(c.line.debit),
        useful_life: life,
        depreciation_method: input.method,
        salvage_value: 0,
        business_ratio: 100,
      })
      .select("id")
      .single();
    if (error) throw new Error(error.message);

    const line = c.row.journal_entry_lines.find((l) => l.id === input.lineId)!;
    const moved = line.account_id !== account.id;
    try {
      if (moved) {
        const { error: lineError } = await db.from("journal_entry_lines").update({ account_id: account.id, sub_account_id: null }).eq("id", line.id);
        if (lineError) throw new Error(lineError.message);
      }
      await saveChecks(db, c.entry.id, (old) => [
        ...old.filter((k) => k.line_id !== line.id),
        {
          line_id: line.id,
          amount: c.line.debit,
          verdict: "registered",
          name: input.name.trim(),
          asset_id: asset.id,
          ...(moved ? { from_account_id: line.account_id, from_sub_account_id: line.sub_account_id } : {}),
        },
      ]);
    } catch (e) {
      if (moved) await db.from("journal_entry_lines").update({ account_id: line.account_id, sub_account_id: line.sub_account_id }).eq("id", line.id);
      await db.from("fixed_assets").delete().eq("id", asset.id);
      throw e;
    }
    return null;
  });
}

/** 「固定資産ではない」。同じ仕訳はもう提案しない */
export async function dismissAssetSuggestion(clientId: string, entryId: string, lineId: string): Promise<ActionResult<null>> {
  return toResult(async () => {
    await assertClientWriter(clientId);
    const db = createAdminSupabaseClient();
    const { data } = await db.from("journal_entries").select("id").eq("id", entryId).eq("client_id", clientId).maybeSingle();
    if (!data) throw new Error("仕訳が見つかりません");
    await saveChecks(db, entryId, (old) => old.map((k) => (k.line_id === lineId ? { ...k, verdict: "dismissed" as const } : k)));
    return null;
  });
}

/**
 * 提案から登録した資産を台帳から消したあとに呼ぶ。仕訳の科目を元に戻し、「固定資産ではない」と答えたのと同じ扱いにする。
 * 画面からは deleteAsset（src/actions/assets.ts）を通して呼ばれる。
 */
export async function releaseSuggestedAsset(clientId: string, assetId: string): Promise<void> {
  await assertClientWriter(clientId);
  const db = createAdminSupabaseClient();
  const { count } = await db.from("fixed_assets").select("id", { count: "exact", head: true }).eq("id", assetId);
  if (count) return; // まだ台帳にある資産の仕訳は触らない
  const { data, error } = await db
    .from("journal_entries")
    .select("id, metadata, journal_entry_lines ( id, account_id, accounts:account_id ( name, account_categories ( type ) ) )")
    .eq("client_id", clientId)
    .contains("metadata", { asset_check: [{ asset_id: assetId }] });
  if (error) throw new Error(error.message);
  for (const e of (data ?? []) as unknown as EntryRow[]) {
    const check = e.metadata?.asset_check?.find((c) => c.asset_id === assetId);
    if (!check) continue;
    const line = e.journal_entry_lines.find((l) => l.id === check.line_id);
    // あとから人が科目を直していたら触らない
    if (check.from_account_id && line && isFixedAssetAccount(line.accounts?.account_categories?.type ?? "", line.accounts?.name)) {
      const { error: lineError } = await db.from("journal_entry_lines").update({ account_id: check.from_account_id, sub_account_id: check.from_sub_account_id ?? null }).eq("id", line.id);
      if (lineError) throw new Error(lineError.message);
    }
    await saveChecks(db, e.id, (old) => old.map((c) => (c.asset_id === assetId ? { line_id: c.line_id, amount: c.amount, verdict: "dismissed" as const } : c)));
  }
}
