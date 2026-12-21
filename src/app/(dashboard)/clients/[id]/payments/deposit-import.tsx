"use client";

/**
 * 入金明細のファイル（CSV・Excel・PDF・写真）を置いて、入金をまとめて登録する。
 * 取引先が分からない行も、そのまま「取引先未定」で登録できる（請求書を入れたときに突き合わせる）。
 */

import { useEffect, useRef, useState } from "react";
import { FileSpreadsheet, Loader2, Plus, Upload, X } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { DateInput } from "@/components/ui/date-input";
import { IconButton } from "@/components/ui/icon-button";
import { BankSelectModal } from "@/components/bank-select-modal";
import { analyzeDepositsPdf, analyzeDepositsRows, type DepositAnalysis, type DepositSuggestion } from "@/actions/deposit-csv-ai";
import { createBankAccount, getBankAccounts } from "@/actions/bank";
import { createPartner } from "@/actions/partners";
import { reconcileDeposits } from "@/actions/payments";
import { unwrap } from "@/lib/action-result";
import { normalizeName } from "@/lib/counterparty-match";
import type { JapanBank } from "@/lib/japan-banks";
import { handleBarKeyNav } from "@/lib/key-nav";
import { parseTabularFile } from "@/lib/parse-tabular";
import { cn, formatCurrency } from "@/lib/utils";

export type PartnerOption = { id: string; name: string };

type Row = DepositSuggestion & { key: number; selected: boolean; partnerId: string };
type BankAccountOption = { id: string; bank_name: string; branch_name: string | null };

/** AIに1回で渡す行数。多すぎると途中で時間切れになる */
const CHUNK = 50;
/** 選択肢の「新しい取引先に登録」 */
export const NEW_PARTNER = "__new__";
const ACCEPT = ".csv,.xlsx,.xlsm,application/pdf,image/jpeg,image/png";

// 大きなファイルでもスタックを溢れさせずに ArrayBuffer を base64 化する。
function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

async function analyzeFile(clientId: string, file: File, onProgress: (text: string) => void): Promise<DepositAnalysis> {
  const ext = file.name.split(".").pop()?.toLowerCase();
  if (ext === "pdf" || file.type.startsWith("image/")) {
    onProgress(`${file.name} をAIが読んでいます（10〜30秒）`);
    const mime = ext === "pdf" ? "application/pdf" : file.type === "image/png" ? "image/png" : "image/jpeg";
    return analyzeDepositsPdf(clientId, toBase64(await file.arrayBuffer()), mime);
  }
  const { header, rows } = await parseTabularFile(file);
  if (rows.length === 0) throw new Error("データの行が見つかりません");
  const out: DepositAnalysis = { suggestions: [], warnings: [] };
  for (let i = 0; i < rows.length; i += CHUNK) {
    onProgress(`${file.name} をAIが読んでいます（${i + 1}〜${Math.min(i + CHUNK, rows.length)}行目／全${rows.length}行）`);
    const part = await analyzeDepositsRows(clientId, header, rows.slice(i, i + CHUNK));
    out.suggestions.push(...part.suggestions);
    out.warnings.push(...part.warnings);
  }
  return out;
}

export function DepositImport({
  clientId,
  partners,
  onPartnersChanged,
  onDone,
}: {
  clientId: string;
  partners: PartnerOption[];
  onPartnersChanged: () => Promise<void>;
  onDone: (message: string) => void;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [fileNames, setFileNames] = useState<string[]>([]);
  const [progress, setProgress] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [messages, setMessages] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const nextKey = useRef(0);
  const busy = progress !== null || saving;

  // 取込口座（どの口座の明細かを入金に記録する）
  const [accounts, setAccounts] = useState<BankAccountOption[]>([]);
  const [accountId, setAccountId] = useState("");
  const [showBankModal, setShowBankModal] = useState(false);
  const [bankSaving, setBankSaving] = useState(false);
  const accountName = (a: BankAccountOption) => `${a.bank_name}${a.branch_name ? ` ${a.branch_name}` : ""}`;

  useEffect(() => {
    getBankAccounts(clientId)
      .then((list) => setAccounts(list.filter((r) => r.is_active !== false).map((r) => ({ id: r.id, bank_name: r.bank_name, branch_name: r.branch_name }))))
      .catch(() => {});
  }, [clientId]);

  // 置く場所を少し外しても、ブラウザがファイルを開いて画面が変わってしまわないようにする
  useEffect(() => {
    const stop = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    window.addEventListener("dragover", stop);
    window.addEventListener("drop", stop);
    return () => {
      window.removeEventListener("dragover", stop);
      window.removeEventListener("drop", stop);
    };
  }, []);

  async function addFiles(files: File[]) {
    if (busy || files.length === 0) return;
    setMessages([]);
    for (const file of files) {
      try {
        const res = await analyzeFile(clientId, file, setProgress);
        setFileNames((prev) => [...prev, file.name]);
        setRows((prev) => [...prev, ...res.suggestions.map((s) => ({ ...s, key: nextKey.current++, selected: true, partnerId: s.suggestedPartnerId ?? "" }))]);
        const notes = [...res.warnings];
        if (res.suggestions.length === 0 && notes.length === 0) notes.push("入金の行が見つかりませんでした。出金だけの明細は、「支払い」のタブの案内から取り込めます。");
        if (notes.length) setMessages((prev) => [...prev, ...notes.map((w) => `${file.name}：${w}`)]);
      } catch (e) {
        setMessages((prev) => [...prev, `${file.name}：${e instanceof Error ? e.message : "読み取れませんでした"}`]);
      }
    }
    setProgress(null);
  }

  function clear() {
    setRows([]);
    setFileNames([]);
    setMessages([]);
  }

  const samePayer = (a: Row, b: Row) => a.key === b.key || (normalizeName(a.payer) !== "" && normalizeName(a.payer) === normalizeName(b.payer));

  /** 1行で選んだら、同じ振込人の行にもまとめて付ける */
  function choosePartner(row: Row, partnerId: string) {
    setRows((prev) => prev.map((x) => (samePayer(x, row) ? { ...x, partnerId } : x)));
  }

  async function registerPartner(row: Row) {
    setSaving(true);
    try {
      const created = await createPartner({ client_id: clientId, name: row.payer, type: "customer" });
      await onPartnersChanged();
      choosePartner(row, created.id);
    } catch (e) {
      setMessages([e instanceof Error ? e.message : "取引先を登録できませんでした"]);
    } finally {
      setSaving(false);
    }
  }

  async function save() {
    const selected = rows.filter((r) => r.selected);
    if (selected.length === 0) return;
    setSaving(true);
    setMessages([]);
    try {
      const account = accounts.find((a) => a.id === accountId);
      const total = { created: 0, matched: 0, waiting: 0, skipped: 0 };
      const errors: string[] = [];
      for (let i = 0; i < selected.length; i += CHUNK) {
        const res = unwrap(
          await reconcileDeposits(
            clientId,
            selected.slice(i, i + CHUNK).map((r) => ({ payment_date: r.date, amount: r.amount, business_partner_id: r.partnerId || null, memo: r.payer || r.memo || null })),
            { bankAccount: account ? accountName(account) : null }
          )
        );
        total.created += res.created;
        total.matched += res.matched;
        total.waiting += res.waiting;
        total.skipped += res.skipped;
        errors.push(...res.errors);
      }
      clear();
      if (errors.length) setMessages(errors);
      onDone(
        [
          `${total.created}件の入金を登録しました。`,
          total.matched ? `${total.matched}件は請求書と自動で消し込みました。` : "",
          total.waiting ? `${total.waiting}件は取引先が未定です。請求書を入れると突き合わせます（それまで仕訳にはなりません）。` : "",
          total.skipped ? `${total.skipped}件は前に取り込んだものと同じなので、登録しませんでした。` : "",
        ].join("")
      );
    } catch (e) {
      setMessages([e instanceof Error ? e.message : "登録に失敗しました"]);
    } finally {
      setSaving(false);
    }
  }

  async function handleCreateBankAccount(bank: JapanBank, managementName: string) {
    setBankSaving(true);
    try {
      const created = await createBankAccount({
        client_id: clientId,
        bank_name: bank.n,
        branch_name: managementName || null,
        account_number: "",
        provider: "manual",
        settings: { source: "deposit_upload", zengin_code: bank.c },
      });
      setAccounts((prev) => [...prev, { id: created.id, bank_name: created.bank_name, branch_name: created.branch_name }]);
      setAccountId(created.id);
      setShowBankModal(false);
    } catch (e) {
      setMessages([e instanceof Error ? e.message : "口座の作成に失敗しました"]);
    } finally {
      setBankSaving(false);
    }
  }

  const selectedCount = rows.filter((r) => r.selected).length;
  const undecided = rows.filter((r) => r.selected && !r.partnerId).length;

  return (
    <Card className="mb-6 p-4 sm:p-5">
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={ACCEPT}
        className="hidden"
        onChange={(e) => {
          addFiles([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
      <div
        role="button"
        tabIndex={0}
        aria-label="入金明細のファイルを置く場所"
        aria-disabled={busy}
        onClick={() => !busy && inputRef.current?.click()}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && !busy && inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          addFiles([...e.dataTransfer.files]);
        }}
        className={cn(
          "flex flex-wrap items-center justify-center gap-4 rounded-xl border-2 border-dashed p-5 transition-colors",
          busy ? "cursor-progress" : "cursor-pointer",
          dragOver ? "border-primary bg-primary/10" : "border-muted-foreground/40 bg-muted/20 hover:border-primary/60"
        )}
      >
        <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
          {progress ? <Loader2 className="size-5 animate-spin" /> : <Upload className="size-5" />}
        </div>
        <div className="min-w-0">
          <p className="text-base font-bold text-foreground">{progress ?? "入金明細のファイルをここに置く（クリックでも選べます・複数可）"}</p>
          <p className="mt-0.5 text-sm text-muted-foreground">銀行のCSV・Excel・PDF・写真。入金の行だけを読み取り、請求書と突き合わせます。</p>
        </div>
      </div>

      {messages.length > 0 && (
        <ul role="alert" className="mt-3 space-y-0.5 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
          {messages.map((m, i) => (
            <li key={i}>{m}</li>
          ))}
        </ul>
      )}

      {rows.length > 0 && (
        <>
          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
            <span className="flex min-w-0 items-center gap-2 text-foreground">
              <FileSpreadsheet className="size-4 shrink-0 text-primary" />
              <span className="truncate">{fileNames.join("、")}</span>
              <span className="shrink-0 font-bold">入金 {rows.length}件</span>
            </span>
            <label className="flex flex-wrap items-center gap-2 text-foreground">
              口座
              <select value={accountId} onChange={(e) => setAccountId(e.target.value)} className="h-9 rounded-md border border-border bg-card px-2 text-sm">
                <option value="">指定しない</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {accountName(a)}
                  </option>
                ))}
              </select>
            </label>
            <Button size="sm" variant="ghost" onClick={() => setShowBankModal(true)}>
              <Plus className="size-4" />
              口座を追加
            </Button>
            <IconButton unstyled label="読み取った入金を取り消す" onClick={clear} disabled={saving} className="ml-auto text-muted-foreground hover:text-foreground">
              <X className="size-5" />
            </IconButton>
          </div>

          <div className="mt-3 overflow-x-auto rounded-lg border border-border">
            <table className="w-full min-w-[720px] text-sm" onKeyDown={handleBarKeyNav}>
              <thead className="bg-muted/30 text-left text-foreground">
                <tr>
                  <th className="w-10 px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label="すべて選ぶ"
                      checked={rows.every((d) => d.selected)}
                      onChange={(e) => setRows((prev) => prev.map((d) => ({ ...d, selected: e.target.checked })))}
                    />
                  </th>
                  <th className="px-3 py-2 font-bold">入金日</th>
                  <th className="px-3 py-2 text-right font-bold">金額</th>
                  <th className="px-3 py-2 font-bold">振込人</th>
                  <th className="px-3 py-2 font-bold">取引先（未定のままでも登録できます）</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((d) => (
                  <tr key={d.key} className={cn("border-t border-border", !d.selected && "opacity-50")}>
                    <td className="px-3 py-1.5">
                      <input
                        type="checkbox"
                        aria-label={`${d.payer || "振込人不明"} を選ぶ`}
                        checked={d.selected}
                        onChange={(e) => setRows((prev) => prev.map((x) => (x.key === d.key ? { ...x, selected: e.target.checked } : x)))}
                      />
                    </td>
                    <td className="px-3 py-1.5">
                      <DateInput
                        allowEmpty
                        value={d.date}
                        onChange={(v) => setRows((prev) => prev.map((x) => (x.key === d.key ? { ...x, date: v } : x)))}
                        className="w-32 border-0 bg-transparent text-sm"
                      />
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums">{formatCurrency(d.amount)}</td>
                    <td className="px-3 py-1.5">{d.payer || "（名前なし）"}</td>
                    <td className="px-3 py-1.5">
                      <select
                        aria-label={`${d.payer || "振込人不明"} の取引先`}
                        value={d.partnerId}
                        disabled={saving}
                        onChange={(e) => (e.target.value === NEW_PARTNER ? registerPartner(d) : choosePartner(d, e.target.value))}
                        className={cn("h-9 w-full rounded-md border border-border bg-card px-2 text-sm", !d.partnerId && "text-muted-foreground")}
                      >
                        <option value="">未定（請求書を入れたら突き合わせる）</option>
                        {d.payer && !d.partnerId && <option value={NEW_PARTNER}>「{d.payer}」を新しい取引先に登録</option>}
                        {partners.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground">{undecided > 0 ? `${undecided}件は取引先が未定のまま登録します。` : "すべて取引先が決まっています。"}</p>
            <Button onClick={save} disabled={busy || selectedCount === 0}>
              {saving ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
              {saving ? "登録しています" : `${selectedCount}件を登録する`}
            </Button>
          </div>
        </>
      )}

      <BankSelectModal open={showBankModal} saving={bankSaving} onClose={() => setShowBankModal(false)} onSave={handleCreateBankAccount} />
    </Card>
  );
}
