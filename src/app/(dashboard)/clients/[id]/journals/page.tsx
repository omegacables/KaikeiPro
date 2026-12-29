"use client";

import { takeInboxHandoffs } from "@/lib/inbox-handoff";
import { getCardAccounts } from "@/actions/cards";
import { useState, useEffect, useRef, useCallback } from "react";
import { useParams, useSearchParams } from "next/navigation";
import {
  Calculator,
  Plus,
  Loader2,
  X,
  Trash2,
  Check,
  FileSpreadsheet,
  Download,
  AlertTriangle,
  Banknote,
  Sparkles,
  Pencil,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { AccountLookup } from "@/components/ui/account-lookup";
import { cn, formatCurrency } from "@/lib/utils";
import {
  createJournalEntry,
  importJournalEntries,
  type JournalImportVoucher,
  type JournalImportResult,
} from "@/actions/journals";
import { type BankCsvSuggestion } from "@/actions/bank-csv-ai";
import { settleImported } from "@/actions/settlement";
import { type JournalCsvSuggestion } from "@/actions/journal-csv-ai";
import { getAccounts } from "@/actions/accounts";
import { AiInbox, type InboxTable } from "@/components/ai-inbox/ai-inbox";
import { analyzeInboxJournalTable, analyzeInboxBankTable } from "@/actions/ai-inbox";
import { useAuth } from "@/components/providers/auth-provider";
import Link from "next/link";
import { DateInput } from "@/components/ui/date-input";
import { AmountInput } from "@/components/ui/amount-input";
import { SubAccountInput, TaxCategorySelect, EMPTY_SUB, usesSubAccount, type LineSub } from "@/components/journal/line-fields";
import { getSubAccounts, ensureSubAccounts, type SubAccount } from "@/actions/sub-accounts";
import { getJournalPatterns } from "@/actions/journal-patterns";
import { associateAccountIds, suggestEntries, type JournalPattern, type EntrySuggestion, type LineFill } from "@/lib/journal-association";
import { PartnerInput } from "@/components/ui/partner-input";
import { defaultTaxCategory, taxCategoryAllowed, taxCategoryInfo, taxCategoryOnAccountChange } from "@/lib/tax-category";
import { checkStatementVoucher } from "@/lib/bank-reference";
import { decideStatementRow } from "@/lib/auto-approve";
import { useClientRole } from "@/lib/use-client-role";
import { handleBarKeyNav } from "@/lib/key-nav";
import { withholdingOnFee, FEE_ACCOUNT, pickWithholdingAccount, planWithholdingDeduction } from "@/lib/withholding";
import { IconButton } from "@/components/ui/icon-button";
import { useDisplayMode } from "@/lib/simple/display-mode";
import { outlineButton } from "@/components/simple/parts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AccountOption {
  id: string;
  code: string;
  name: string;
  categoryType: string;
  categoryName: string;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function JournalsPage() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const { user } = useAuth();
  const { simple } = useDisplayMode();
  const showManual = !simple || searchParams.get("manual") === "1";

  // 連想の元になる過去の仕訳の組み合わせ（摘要・科目・補助科目）
  const [patterns, setPatterns] = useState<JournalPattern[]>([]);
  useEffect(() => {
    getJournalPatterns(id).then(setPatterns).catch(() => setPatterns([]));
  }, [id]);

  // ---- CSV/Excel AI解析インポート state ----
  type EditableJournalSuggestion = JournalCsvSuggestion & { selected: boolean };
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importAnalyzing, setImportAnalyzing] = useState(false);
  const [importSuggestions, setImportSuggestions] = useState<EditableJournalSuggestion[]>([]);
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [importParseError, setImportParseError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<JournalImportResult | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);

  // AIの取込箱から渡された仕訳の表（CSV・Excel）をAIで解析する
  const analyzeJournalTable = async (file: File, table: InboxTable) => {
    setImportFile(file);
    setImportParseError(null);
    setImportResult(null);
    setImportSuggestions([]);
    setImportWarnings([]);

    setImportAnalyzing(true);
    try {
      if (table.rows.length === 0) throw new Error("有効なデータ行が見つかりません");
      const res = await analyzeInboxJournalTable(id, table.header, table.rows);
      if (!res.ok) throw new Error(res.error);
      const analysis = res.data;
      setImportSuggestions(
        analysis.suggestions.map((s) => ({ ...s, selected: s.balanced && s.confidence >= 0.5 }))
      );
      setImportWarnings(analysis.warnings);
    } catch (err) {
      setImportParseError(err instanceof Error ? err.message : "AI解析に失敗しました");
    } finally {
      setImportAnalyzing(false);
    }
  };

  const handleClearImport = () => {
    setImportFile(null);
    setImportSuggestions([]);
    setImportWarnings([]);
    setImportParseError(null);
    setImportResult(null);
    if (importInputRef.current) importInputRef.current.value = "";
  };

  const updateImportSuggestion = (key: string, patch: Partial<EditableJournalSuggestion>) => {
    setImportSuggestions((prev) =>
      prev.map((s) => (s.key === key ? { ...s, ...patch } : s))
    );
  };

  const handleRunImport = async () => {
    const selected = importSuggestions.filter((s) => s.selected);
    if (selected.length === 0) return;
    setImporting(true);
    try {
      const vouchers: JournalImportVoucher[] = selected.map((s) => ({
        date: s.date,
        description: s.description,
        lines: s.lines.map((l) => ({ accountCode: l.accountCode, debit: l.debit, credit: l.credit, taxCategory: l.taxCategory })),
        sourceRows: s.rowIdxs.map((i) => i + 2),
      }));
      const result = await importJournalEntries(id, vouchers);
      setImportResult(result);
      if (result.errors.length === 0) {
        handleClearImport();
      }
    } catch (err) {
      setImportParseError(err instanceof Error ? err.message : "インポートに失敗しました");
    } finally {
      setImporting(false);
    }
  };

  // ---- 銀行CSV AIインポート state ----
  type EditableSuggestion = BankCsvSuggestion & { selected: boolean };
  const [bankFile, setBankFile] = useState<File | null>(null);
  const [bankKind, setBankKind] = useState<"bank" | "card">("bank");
  // カードの明細のとき、どのカードの利用か（登録した行をカード取引の画面にも載せるため）。
  // 登録カードが1枚ならそれを選んでおく。0枚なら仕訳だけ作る
  const [cardAccounts, setCardAccounts] = useState<{ id: string; label: string }[]>([]);
  const [bankCardAccountId, setBankCardAccountId] = useState<string>("");
  useEffect(() => {
    if (bankKind !== "card") return;
    getCardAccounts(id)
      .then((rows) => {
        const list = rows
          .filter((c) => c.is_active)
          .map((c) => ({ id: c.id, label: `${c.card_name}（${c.card_number_masked}）` }));
        setCardAccounts(list);
        setBankCardAccountId((cur) => (list.some((c) => c.id === cur) ? cur : list.length === 1 ? list[0].id : ""));
      })
      .catch(() => setCardAccounts([]));
  }, [bankKind, id]);
  const [bankAnalyzing, setBankAnalyzing] = useState(false);
  const [bankSuggestions, setBankSuggestions] = useState<EditableSuggestion[]>([]);
  const [bankWarnings, setBankWarnings] = useState<string[]>([]);
  const [bankParseError, setBankParseError] = useState<string | null>(null);
  const [bankImporting, setBankImporting] = useState(false);
  const [bankResult, setBankResult] = useState<JournalImportResult | null>(null);
  // 入金(in)行を入金消込にも登録するか（オプトイン・既定ON）
  const [reconcileOnImport, setReconcileOnImport] = useState(true);
  const [reconcileMsg, setReconcileMsg] = useState<string | null>(null);
  const bankInputRef = useRef<HTMLInputElement>(null);
  // AIで取り込む箱に表を入れたら、候補の表が出る枠まで画面を動かす。
  // 枠は箱よりずっと下にあり、動かさないと「表がない」ように見える
  const importCardRef = useRef<HTMLDivElement>(null);
  const bankCardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (importFile) importCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [importFile]);
  useEffect(() => {
    if (bankFile) bankCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [bankFile]);

  // AIが人の確認なしで登録した行の数（残りの行だけを表に出して確かめてもらう）
  const [bankAutoCount, setBankAutoCount] = useState(0);

  // AIの取込箱から渡された通帳・カード明細の表（CSV・Excel）をAIで解析し、自信のある行はそのまま登録する
  const analyzeBankTable = async (file: File, table: InboxTable, kind: "bank" | "card") => {
    setBankFile(file);
    setBankKind(kind);
    setBankSuggestions([]);
    setBankWarnings([]);
    setBankParseError(null);
    setBankResult(null);
    setBankAutoCount(0);
    setReconcileMsg(null);

    setBankAnalyzing(true);
    try {
      if (table.rows.length === 0) throw new Error("有効なデータ行が見つかりません");
      const res = await analyzeInboxBankTable(id, table.header, table.rows, kind);
      if (!res.ok) throw new Error(res.error);
      const analysis = res.data;
      let rest = analysis.suggestions;
      let autoErrors: JournalImportResult["errors"] = [];
      // カードを何枚も登録しているときは、どのカードの明細か決められないので、選んでもらってから登録する
      const cards = kind === "card" ? (await getCardAccounts(id).catch(() => [])).filter((c) => c.is_active) : [];
      const sure = cards.length > 1 ? [] : rest.filter((s) => decideStatementRow(s) === "confirm");
      if (sure.length > 0) {
        const r = await registerBankRows(sure, kind, cards[0]?.id ?? null, true);
        const done = new Set(r.entries.map((e) => sure[e.index].rowIdx));
        rest = rest.filter((s) => !done.has(s.rowIdx));
        autoErrors = r.errors;
        setBankAutoCount(r.created);
      }
      setBankSuggestions(rest.map((s) => ({ ...s, selected: s.confidence >= 0.5 && !s.problem && !s.alreadyBooked })));
      setBankWarnings([...analysis.warnings, ...autoErrors.map((e) => `行${e.row}: ${e.message}`)]);
    } catch (err) {
      setBankParseError(err instanceof Error ? err.message : "AI解析に失敗しました");
    } finally {
      setBankAnalyzing(false);
    }
  };

  const handleClearBank = () => {
    setBankFile(null);
    setBankSuggestions([]);
    setBankWarnings([]);
    setBankParseError(null);
    setBankResult(null);
    if (bankInputRef.current) bankInputRef.current.value = "";
  };

  /**
   * 候補の明細1行の科目・金額をその場で直す。直したら、借方と貸方・明細の金額と合っているかを確かめ直す
   * （合わなければ登録できないよう選択を外し、直って合えば選び直す）。
   */
  const updateSuggestionLine = (rowIdx: number, lineIdx: number, patch: { accountId?: string; amount?: number; side: "debit" | "credit" }) => {
    setBankSuggestions((prev) =>
      prev.map((s) => {
        if (s.rowIdx !== rowIdx) return s;
        const lines = s.lines.map((l, i) => {
          if (i !== lineIdx) return l;
          let next = { ...l };
          if (patch.accountId !== undefined) {
            const acc = accounts.find((a) => a.id === patch.accountId);
            next = {
              ...next,
              accountCode: acc?.code ?? "",
              accountName: acc?.name ?? "",
              // 補助科目は科目ごとのものなので、科目を変えたら外す。税区分は新しい科目の初期値にする
              subAccountId: null,
              subAccountName: null,
              taxCategory: acc ? defaultTaxCategory(acc.categoryType, acc.name, patch.side) : null,
            };
          }
          if (patch.amount !== undefined) next = { ...next, [patch.side]: patch.amount };
          return next;
        });
        const isMoney = (code: string) => {
          const name = accounts.find((a) => a.code === code)?.name ?? "";
          return bankKind === "card" ? name === "未払金" : /預金/.test(name);
        };
        const problem = lines.some((l) => !l.accountName)
          ? "科目が選ばれていない行があります"
          : checkStatementVoucher(lines, s.amount, s.direction, isMoney);
        return { ...s, lines, problem, selected: problem ? false : s.problem ? !s.alreadyBooked : s.selected };
      })
    );
  };

  const updateSuggestion = (rowIdx: number, patch: Partial<EditableSuggestion>) => {
    setBankSuggestions((prev) =>
      prev.map((s) => (s.rowIdx === rowIdx ? { ...s, ...patch } : s))
    );
  };

  // 証憑管理の「AIで取り込む」の箱に通帳・カード明細・仕訳の表を入れたときは、候補をこの画面に預けてある。
  // 開いたら受け取って候補の表に出す（ファイルを入れ直さなくてよいように）
  useEffect(() => {
    for (const h of takeInboxHandoffs(id)) {
      const file = new File([], h.fileName);
      if (h.kind === "journal") analyzeJournalTable(file, h.table);
      else analyzeBankTable(file, h.table, h.kind);
    }
    // 開いたときに一度だけ受け取る
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  /**
   * 明細の行を仕訳にする。auto は、人の確認なしでAIが登録するとき（自信のある行だけ）。
   * 登録したら、先に入っている請求書・領収書と突き合わせる（消込）。
   */
  const registerBankRows = async (rows: BankCsvSuggestion[], kind: "bank" | "card", cardAccountId: string | null, auto: boolean): Promise<JournalImportResult> => {
    // 仕訳CSVの取込と同じ登録の仕組みを使う（何行でも・税区分・補助科目つき）
    const result = await importJournalEntries(
      id,
      rows.map((s) => ({
        date: s.date,
        description: s.memo,
        statementText: s.description && s.description !== s.memo ? s.description : null,
        lines: s.lines.map((l) => ({
          accountCode: l.accountCode,
          debit: l.debit,
          credit: l.credit,
          taxCategory: l.taxCategory,
          subAccountId: l.subAccountId,
        })),
        sourceRows: [s.rowIdx + 1],
        cardUse: kind === "card" ? { amount: s.amount, direction: s.direction, description: s.description || s.memo } : null,
      })),
      kind === "card" ? { source: "card", cardAccountId, auto } : { source: "bank", auto }
    );
    if (reconcileOnImport && result.entries.length > 0) {
      // 突き合わせの失敗は、仕訳の登録に影響させない
      const r = await settleImported(id, result.entries.map((e) => e.id)).catch(() => null);
      if (r?.ok && r.data.settled + r.data.merged > 0) {
        setReconcileMsg(
          `先に入っていた請求書・領収書と突き合わせました（消込 ${r.data.settled}件${r.data.merged ? `・同じ取引を1本にまとめたもの ${r.data.merged}件` : ""}）`
        );
      }
    }
    return result;
  };

  const handleBankImport = async () => {
    const selected = bankSuggestions.filter((s) => s.selected);
    if (selected.length === 0) return;
    setBankImporting(true);
    setReconcileMsg(null);
    try {
      const result = await registerBankRows(selected, bankKind, bankCardAccountId || null, false);
      if (result.errors.length === 0) {
        // 全件成功時はクリア（消込メッセージは残す）
        handleClearBank();
      }
      setBankResult(result);
    } catch (err) {
      setBankParseError(err instanceof Error ? err.message : "登録に失敗しました");
    } finally {
      setBankImporting(false);
    }
  };

  // Load accounts from DB
  const [accounts, setAccounts] = useState<AccountOption[]>([]);

  useEffect(() => {
    getAccounts(id)
      .then((data) =>
        setAccounts(
          (data ?? []).map((a) => {
            const cat = a.account_categories as unknown as { type: string; name: string };
            return {
              id: a.id,
              code: a.code,
              name: a.name,
              categoryType: cat?.type ?? "",
              categoryName: cat?.name ?? "",
            };
          })
        )
      )
      .catch(console.error);
  }, [id]);

  const clientRole = useClientRole(id);

  // 補助科目（行の補助科目欄の候補）
  const [subAccounts, setSubAccounts] = useState<SubAccount[]>([]);
  useEffect(() => {
    getSubAccounts(id).then(setSubAccounts).catch(() => setSubAccounts([]));
  }, [id]);

  const [saving, setSaving] = useState(false);
  const [newEntry, setNewEntry] = useState({
    date: new Date().toISOString().split("T")[0],
  });
  // 借方・貸方を独立した配列で管理（金額はstring型で入力途中の値を保持）
  // sub は補助科目、tax は税区分（費用・収益の行だけ）
  type InputLine = { account: string; amount: string; sub: LineSub; tax: string };
  const newLine = (): InputLine => ({ account: "", amount: "", sub: EMPTY_SUB, tax: "" });
  const [debitLines, setDebitLines] = useState<InputLine[]>([newLine()]);
  const [creditLines, setCreditLines] = useState<InputLine[]>([newLine()]);
  // 摘要は行ごとに独立管理
  const [memos, setMemos] = useState([""]);

  const addDebitLine = () => {
    setDebitLines((prev) => [...prev, newLine()]);
    setMemos((prev) => {
      const newLen = Math.max(debitLines.length + 1, creditLines.length);
      return newLen > prev.length ? [...prev, ...Array(newLen - prev.length).fill("")] : prev;
    });
  };
  const addCreditLine = () => {
    setCreditLines((prev) => [...prev, newLine()]);
    setMemos((prev) => {
      const newLen = Math.max(debitLines.length, creditLines.length + 1);
      return newLen > prev.length ? [...prev, ...Array(newLen - prev.length).fill("")] : prev;
    });
  };
  const removeDebitLine = (idx: number) => setDebitLines((prev) => prev.filter((_, i) => i !== idx));
  const removeCreditLine = (idx: number) => setCreditLines((prev) => prev.filter((_, i) => i !== idx));
  // 科目を変えたら、補助科目は外し、税区分はその科目の初期値にする（8%軽減などの課税の区分は残す。
  // 打ち直しの途中で科目が空になる間も、税区分は消さない）
  // side: 借方・貸方。固定資産の科目は、買った（借方の）行だけ「課税仕入10%」を初期値にする
  const withField = (l: InputLine, field: string, value: unknown, side?: "debit" | "credit"): InputLine => {
    if (field !== "account") return { ...l, [field]: value } as InputLine;
    if (value === l.account) return l;
    const acc = accounts.find((a) => a.id === value);
    return {
      ...l,
      account: value as string,
      sub: EMPTY_SUB,
      tax: acc ? taxCategoryOnAccountChange(l.tax, acc.categoryType, acc.name, side) ?? "" : l.tax,
    };
  };
  const updateDebitLine = (idx: number, field: string, value: unknown) =>
    setDebitLines((prev) => prev.map((l, i) => (i === idx ? withField(l, field, value, "debit") : l)));
  const updateCreditLine = (idx: number, field: string, value: unknown) =>
    setCreditLines((prev) => prev.map((l, i) => (i === idx ? withField(l, field, value, "credit") : l)));

  // ---- 連想（過去の仕訳と言葉の辞書から、科目・補助科目・摘要を候補に出す）----
  // 科目の欄: 「ドコモ」→ 通信費 のように、科目名・読みで見つからない言葉から科目を連想する
  const associate = useCallback((q: string) => associateAccountIds(q, accounts, patterns), [accounts, patterns]);
  const accountName = (aid: string) => accounts.find((a) => a.id === aid)?.name ?? "";
  /** 摘要の欄の候補（その行で選んだ科目に合うもの） */
  const memoCandidates = (idx: number, q: string) => {
    const side = (f: LineFill | null) => (f ? accountName(f.accountId) + (f.subName ? `・${f.subName}` : "") : "");
    return suggestEntries({
      query: q,
      debitAccountId: debitLines[idx]?.account ?? "",
      creditAccountId: creditLines[idx]?.account ?? "",
      patterns,
      accounts,
    }).map((s) => ({
      ...s,
      id: s.key,
      name: s.description,
      sub: [side(s.debit), side(s.credit)].filter(Boolean).join(" / ") + (s.source === "dictionary" ? "（言葉から推測）" : ""),
    }));
  };
  /** 候補を選んだとき: 摘要を入れ、その行の空いている科目・補助科目・税区分を埋める（選んだ科目は変えない） */
  const applySuggestion = (idx: number, s: EntrySuggestion) => {
    setMemos((prev) => {
      const next = [...prev];
      next[idx] = s.description;
      return next;
    });
    const fill = (l: InputLine, f: LineFill | null): InputLine => {
      if (!f) return l;
      if (l.account && l.account !== f.accountId) return l;
      let out = l.account ? l : withField(l, "account", f.accountId);
      if (!l.account && f.tax) out = { ...out, tax: f.tax };
      if (f.subName && !out.sub.name) out = { ...out, sub: { id: f.subId, name: f.subName } };
      return out;
    };
    setDebitLines((prev) => prev.map((l, i) => (i === idx ? fill(l, s.debit) : l)));
    setCreditLines((prev) => prev.map((l, i) => (i === idx ? fill(l, s.credit) : l)));
  };

  // Arrow key navigation grid: [row][col] where cols = date, debitAccount, debitAmount, creditAccount, creditAmount, memo
  // The submit button is stored as a special extra row at grid[maxRows][0]
  const gridRefs = useRef<(HTMLElement | null)[][]>([]);
  const submitRef = useRef<HTMLButtonElement | null>(null);
  const setGridRef = useCallback((row: number, col: number, el: HTMLElement | null) => {
    if (!gridRefs.current[row]) gridRefs.current[row] = [];
    gridRefs.current[row][col] = el;
  }, []);
  // 補助科目の欄（売掛金など補助科目を使う科目の行だけ）。キーは "行-科目の列(1=借方,3=貸方)"
  const subRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const setSubRef = useCallback((row: number, col: number, el: HTMLInputElement | null) => {
    subRefs.current[`${row}-${col}`] = el;
  }, []);
  /** 補助科目の欄で Enter → 同じ側の金額へ */
  const handleSubKeyDown = useCallback((row: number, col: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    const amount = gridRefs.current[row]?.[col + 1];
    if (!amount) return;
    e.preventDefault();
    amount.focus();
  }, []);
  const handleGridKeyDown = useCallback((row: number, col: number, e: React.KeyboardEvent) => {
    // IME変換中はナビゲーションしない
    if (e.nativeEvent.isComposing) return;
    const grid = gridRefs.current;
    // ArrowUp/ArrowDown: let native behavior handle (date increment, select dropdown, amount increment)
    if (e.key === "ArrowUp" || e.key === "ArrowDown") return;

    // 金額欄（借方2・貸方4）では、まず文字カーソルの移動に使う。
    // カーソルが端まで来てから隣の欄へ移る。こうすると
    // 「数字の途中を直す」と「隣の欄へ移る」が同じキーで両立する（借入金台帳と同じ挙動）
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      if (col === 2 || col === 4) {
        const el = e.target as HTMLInputElement;
        if (typeof el.selectionStart === "number") {
          const start = el.selectionStart ?? 0;
          const end = el.selectionEnd ?? start;
          if (start !== end) return; // 選択中は移動しない
          const atEdge = e.key === "ArrowLeft" ? start === 0 : end === (el.value?.length ?? 0);
          if (!atEdge) return;
        }
      }
    }

    let targetRow = row;
    let targetCol = col;

    switch (e.key) {
      case "Enter": {
        // 科目の欄から: 補助科目を使う科目（売掛金など）なら、金額の前に補助科目の欄に止まる
        const sub = col === 1 || col === 3 ? subRefs.current[`${row}-${col}`] : null;
        if (sub) {
          e.preventDefault();
          sub.focus();
          return;
        }
        // Move right, wrap to next row's first available cell at end
        if (col < 5) {
          targetCol = col + 1;
        } else {
          targetRow = row + 1;
          targetCol = 0;
        }
        break;
      }
      case "ArrowRight":
        // From 摘要 (col 5), go to submit button
        if (col === 5) {
          if (submitRef.current) {
            e.preventDefault();
            submitRef.current.focus();
          }
          return;
        }
        targetCol = col + 1;
        break;
      case "ArrowLeft": targetCol = col - 1; break;
      default: return;
    }
    // Clamp
    if (targetCol < 0 || targetCol > 5) return;
    const maxRow = grid.length;
    if (targetRow >= maxRow) {
      // Past last row → submit button
      if (submitRef.current) {
        e.preventDefault();
        submitRef.current.focus();
      }
      return;
    }
    let cell = grid[targetRow]?.[targetCol];
    if (!cell && (e.key === "Enter" || e.key === "ArrowRight")) {
      // Skip null cells
      for (let c = targetCol + 1; c <= 5; c++) {
        cell = grid[targetRow]?.[c];
        if (cell) break;
      }
    }
    if (cell) {
      e.preventDefault();
      cell.focus();
    }
  }, []);
  const handleSubmitKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft") return;
    const grid = gridRefs.current;
    const lastRow = grid.length - 1;
    // Go to last row's last available cell
    for (let c = 5; c >= 0; c--) {
      const cell = grid[lastRow]?.[c];
      if (cell) {
        e.preventDefault();
        cell.focus();
        return;
      }
    }
  }, []);

  const toHalfWidth = (v: string) => v.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  const parseAmount = (v: string) => Number(toHalfWidth(v)) || 0;
  const lineTotalDebit = debitLines.reduce((s, l) => s + parseAmount(l.amount), 0);
  const lineTotalCredit = creditLines.reduce((s, l) => s + parseAmount(l.amount), 0);
  const linesBalanced = lineTotalDebit === lineTotalCredit && lineTotalDebit > 0;

  // Build description from memos
  const buildDescription = () => {
    const allMemos = memos
      .map((m) => m.trim())
      .filter((m) => !!m);
    const uniqueMemos = [...new Set(allMemos)];
    return uniqueMemos.join(" / ");
  };

  const handleCreateJournal = async () => {
    const uid = user?.id;
    if (!uid) {
      alert("ログインが必要です");
      return;
    }
    const desc = buildDescription();

    // 科目未選択チェック（金額入力済みの行）
    const debitWithAmount = debitLines.filter((l) => parseAmount(l.amount) > 0);
    const creditWithAmount = creditLines.filter((l) => parseAmount(l.amount) > 0);
    const debitNoAccount = debitLines.some((l) => !l.account && parseAmount(l.amount) === 0 && debitLines.length === 1);
    const creditNoAccount = creditLines.some((l) => !l.account && parseAmount(l.amount) === 0 && creditLines.length === 1);

    // 科目未選択チェック
    const allDebitsNoAccount = debitLines.every((l) => !l.account);
    const allCreditsNoAccount = creditLines.every((l) => !l.account);
    if (allDebitsNoAccount || allCreditsNoAccount) {
      alert("科目を選択してください");
      return;
    }

    // 金額入力済みだが科目未選択
    if (debitWithAmount.some((l) => !l.account) || creditWithAmount.some((l) => !l.account)) {
      alert("科目を選択してください");
      return;
    }

    // 何も入力されていない
    if (debitWithAmount.length === 0 && creditWithAmount.length === 0) {
      alert("金額を入力してください");
      return;
    }

    // 貸借不一致
    if (!linesBalanced) {
      alert(`貸借が一致していません（借方: ${formatCurrency(lineTotalDebit)} / 貸方: ${formatCurrency(lineTotalCredit)}）`);
      return;
    }

    const validDebits = debitWithAmount;
    const validCredits = creditWithAmount;

    // 税区分は、その科目で選べるものだけ保存する（費用・収益の行、輸入の消費税の行、固定資産を買った行）
    const taxOf = (l: InputLine) => {
      const acc = accounts.find((a) => a.id === l.account);
      const info = acc && taxCategoryAllowed(acc.categoryType, acc.name, l.tax) ? taxCategoryInfo(l.tax) : null;
      return { tax_category: info?.code ?? null, tax_rate: info ? info.rate : null };
    };

    setSaving(true);
    try {
      // 手入力された補助科目名は、ここで補助科目として登録してIDにする
      const all = [...validDebits, ...validCredits];
      const subIds = await ensureSubAccounts(
        id,
        all.map((l) => ({ accountId: l.account, name: l.sub.id ? "" : l.sub.name }))
      );
      const subIdOf = (l: InputLine, i: number) => l.sub.id ?? subIds[i];
      const lines = [
        ...validDebits.map((l, i) => ({
          account_id: l.account,
          debit_amount: parseAmount(l.amount),
          credit_amount: 0,
          sub_account_id: subIdOf(l, i),
          ...taxOf(l),
        })),
        ...validCredits.map((l, i) => ({
          account_id: l.account,
          debit_amount: 0,
          credit_amount: parseAmount(l.amount),
          sub_account_id: subIdOf(l, validDebits.length + i),
          ...taxOf(l),
        })),
      ];

      await createJournalEntry(
        {
          client_id: id,
          entry_date: newEntry.date,
          description: desc,
          // 人が自分で入力して登録したものなので、最初から確認済（下書きは自動で作られた仕訳だけ）
          status: "confirmed",
          source: "manual",
          created_by: uid,
        },
        lines
      );
      window.location.reload();
    } catch (e) {
      alert(e instanceof Error ? e.message : "仕訳の作成に失敗しました");
    } finally {
      setSaving(false);
    }
  };

  // 閲覧専用のアカウントには入力の画面を出さない（書き込みはデータベースでも止めている）
  if (clientRole && !clientRole.canWrite) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
          <Calculator className="size-6 text-primary" />
          {simple ? "お金の記録" : "仕訳入力"}
        </h1>
        <div className="rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning">
          このアカウントは閲覧専用のため、仕訳の入力・取込はできません。仕訳は
          <Link href={`/clients/${id}/ledgers`} className="underline mx-1">
            帳簿閲覧
          </Link>
          で確認できます。
        </div>
      </div>
    );
  }

  return (
    <>
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div>
          <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
            <Calculator className="size-6 text-primary" />
            {simple ? "お金の記録" : "仕訳入力"}
          </h1>
          <p className="text-muted-foreground text-sm mt-1">
            {simple ? "レシート・請求書・通帳の写真やファイルを入れると、AIが自動で記録（仕訳）にします。" : "写真・PDF・CSV・Excel をAIで取り込む／仕訳の手入力"}
          </p>
        </div>
      </div>

      {/* AIで取り込む（写真・PDF・CSV・Excel をまとめて入れる1つの箱） */}
      <AiInbox
        clientId={id}
        canWrite={clientRole?.canWrite ?? true}
        onTable={(kind, file, table) => (kind === "journal" ? analyzeJournalTable(file, table) : analyzeBankTable(file, table, kind))}
      />

      {/* CSV/Excel AI仕訳インポート（AIで取り込む箱に仕訳の表を入れたとき） */}
      {(importFile || importResult) && (
      <div ref={importCardRef} className="scroll-mt-24">
      <Card className="mb-6 border-dashed border-primary/40">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base flex items-center gap-2">
              <FileSpreadsheet className="size-5 text-primary" />
              CSV / Excel から仕訳を一括登録
              <span className="inline-flex items-center gap-1 text-xs font-normal text-primary bg-primary/10 rounded px-1.5 py-0.5">
                <Sparkles className="size-3" />
                AI解析
              </span>
            </CardTitle>
            <a
              href="/journal-import-template.csv"
              download
              className="inline-flex items-center gap-1.5 text-xs font-bold text-primary hover:underline"
            >
              <Download className="size-3.5" />
              テンプレートをダウンロード
            </a>
          </div>
          <p className="text-muted-foreground text-xs mt-1">
            列の並び・名称は任意。AIが自動マッピングし、勘定科目名→コード解決も行います。最大50行/回。
          </p>
        </CardHeader>
        <CardContent>


          <div className="flex flex-col md:flex-row gap-4">
            <div className="flex-1 min-w-0">
              {importFile ? (
                <div className="relative flex items-center gap-3 p-4 rounded-lg border border-border bg-muted/30">
                  <FileSpreadsheet className="size-8 text-primary shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium truncate">{importFile.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {importFile.size > 0 ? `${(importFile.size / 1024).toFixed(0)} KB` : "証憑管理から"}
                      {importAnalyzing && " / AI解析中..."}
                      {!importAnalyzing && importSuggestions.length > 0 && ` / ${importSuggestions.length}件の仕訳候補`}
                    </p>
                  </div>
                  {!importAnalyzing && !importing && (
                    <IconButton unstyled label="選んだファイルを外す"
                      onClick={handleClearImport}
                      className="size-6 rounded-full bg-foreground/70 text-background flex items-center justify-center"
                    >
                      <X className="size-3.5" />
                    </IconButton>
                  )}
                </div>
              ) : null}
            </div>

            <div className="flex items-end shrink-0">
              <Button
                size="sm"
                onClick={handleRunImport}
                disabled={importSuggestions.length === 0 || importing || importAnalyzing}
              >
                {importing ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    登録中...
                  </>
                ) : (
                  <>
                    <Plus className="size-4" />
                    選択行を一括登録（{importSuggestions.filter((s) => s.selected).length}件）
                  </>
                )}
              </Button>
            </div>
          </div>

          {importAnalyzing && (
            <div className="mt-4 p-3 rounded-lg bg-primary/5 border border-primary/20 flex items-center gap-2">
              <Loader2 className="size-4 animate-spin text-primary" />
              <p className="text-sm">AIが仕訳データを解析中... (10〜30秒)</p>
            </div>
          )}

          {/* AIプレビュー: 伝票ごとに1行。科目・金額は表のとおり（直すときは登録後に仕訳帳の「修正する」から） */}
          {importSuggestions.length > 0 && (
            <div className="mt-4 overflow-x-auto rounded-lg border border-border">
              <table className="w-full text-xs" onKeyDown={handleBarKeyNav}>
                <thead className="bg-muted/30 sticky top-0">
                  <tr>
                    <th className="px-2 py-1.5 w-8">
                      <input
                        type="checkbox"
                        aria-label="登録できる仕訳をすべて選ぶ"
                        checked={importSuggestions.filter((s) => s.balanced).every((s) => s.selected)}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setImportSuggestions((prev) => prev.map((s) => ({ ...s, selected: checked && s.balanced })));
                        }}
                      />
                    </th>
                    <th className="text-left px-2 py-1.5 font-bold text-muted-foreground">日付</th>
                    <th className="text-left px-2 py-1.5 font-bold text-muted-foreground">借方</th>
                    <th className="text-left px-2 py-1.5 font-bold text-muted-foreground">貸方</th>
                    <th className="text-left px-2 py-1.5 font-bold text-muted-foreground">摘要</th>
                    <th className="text-center px-2 py-1.5 font-bold text-muted-foreground">信頼度</th>
                  </tr>
                </thead>
                <tbody>
                  {importSuggestions.map((s) => {
                    const side = (dc: "debit" | "credit") =>
                      s.lines
                        .filter((l) => l[dc] > 0)
                        .map((l, i) => (
                          <div key={i} className="whitespace-nowrap">
                            <span className={cn(!l.accountName && "text-destructive")}>{l.accountName || `科目なし（${l.accountCode}）`}</span>{" "}
                            <span className="font-mono">{formatCurrency(l[dc])}</span>
                            {l.taxCategory && (
                              <span className="ml-1 text-[10px] text-muted-foreground">{taxCategoryInfo(l.taxCategory)?.name ?? l.taxCategory}</span>
                            )}
                          </div>
                        ));
                    return (
                      <tr key={s.key} className={cn("border-t border-border/50 align-top", !s.selected && "opacity-50")}>
                        <td className="px-2 py-1 text-center">
                          <input
                            type="checkbox"
                            aria-label={`${s.date} ${s.description} を登録する`}
                            checked={s.selected}
                            disabled={!s.balanced}
                            onChange={(e) => updateImportSuggestion(s.key, { selected: e.target.checked })}
                          />
                        </td>
                        <td className="px-2 py-1">
                          <DateInput allowEmpty value={s.date}
                            onChange={(v) => updateImportSuggestion(s.key, { date: v })}
                            className="bg-transparent border-0 text-xs w-28" />
                        </td>
                        <td className="px-2 py-1">{side("debit")}</td>
                        <td className="px-2 py-1">
                          {side("credit")}
                          {!s.balanced && <div className="text-destructive text-[10px] mt-0.5">借方と貸方の合計が合わないため登録できません</div>}
                        </td>
                        <td className="px-2 py-1">
                          <input
                            type="text"
                            aria-label="摘要"
                            value={s.description}
                            onChange={(e) => updateImportSuggestion(s.key, { description: e.target.value })}
                            className="bg-transparent border-0 text-xs w-full min-w-40"
                          />
                        </td>
                        <td className="px-2 py-1 text-center">
                          <span className={cn(
                            "inline-block px-1.5 py-0.5 rounded text-[10px]",
                            s.confidence >= 0.7 ? "bg-emerald-500/10 text-success" :
                            s.confidence >= 0.5 ? "bg-amber-500/10 text-warning" :
                            "bg-destructive/10 text-destructive"
                          )}>
                            {(s.confidence * 100).toFixed(0)}%
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* AI警告 */}
          {importWarnings.length > 0 && (
            <div className="mt-3 p-2.5 rounded-lg bg-amber-500/5 border border-amber-500/20 max-h-40 overflow-y-auto">
              <p className="text-xs font-bold text-warning mb-1">AI警告:</p>
              <ul className="text-xs text-warning space-y-0.5">
                {importWarnings.map((w, i) => (
                  <li key={i}>・{w}</li>
                ))}
              </ul>
            </div>
          )}

          {/* パースエラー */}
          {importParseError && (
            <div className="mt-3 p-2.5 rounded-lg bg-destructive/10 border border-destructive/20">
              <p className="text-sm text-destructive">{importParseError}</p>
            </div>
          )}

          {/* インポート結果 */}
          {importResult && (
            <div className="mt-3 space-y-2">
              <div className={cn(
                "p-2.5 rounded-lg border flex items-center gap-2",
                importResult.errors.length === 0
                  ? "bg-emerald-500/10 border-emerald-500/20"
                  : "bg-amber-500/10 border-amber-500/20"
              )}>
                {importResult.errors.length === 0 ? (
                  <Check className="size-4 text-success shrink-0" />
                ) : (
                  <AlertTriangle className="size-4 text-warning shrink-0" />
                )}
                <p className={cn(
                  "text-sm",
                  importResult.errors.length === 0
                    ? "text-success"
                    : "text-warning"
                )}>
                  {importResult.created} 件登録
                  {importResult.errors.length > 0 && ` / ${importResult.errors.length} 件エラー`}
                </p>
              </div>
              {importResult.errors.length > 0 && (
                <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 max-h-40 overflow-y-auto">
                  <ul className="text-xs divide-y divide-amber-500/10">
                    {importResult.errors.map((e, i) => (
                      <li key={i} className="px-3 py-1.5">
                        <span className="font-bold">行 {e.row}:</span> {e.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
      </div>
      )}

      {/* 通帳・カード明細 → AI仕訳（AIで取り込む箱に CSV・Excel・PDF の明細を入れたとき） */}
      {(bankFile || bankResult) && (
      <div ref={bankCardRef} className="scroll-mt-24">
      <Card className="mb-6 border-dashed border-primary/40">
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Banknote className="size-5 text-primary" />
            {bankKind === "card" ? "カード明細" : "銀行明細"}
            <span className="inline-flex items-center gap-1 text-xs font-normal text-primary bg-primary/10 rounded px-1.5 py-0.5">
              <Sparkles className="size-3" />
              AI仕訳
            </span>
          </CardTitle>
          <p className="text-muted-foreground text-xs mt-1">
            {bankKind === "card"
              ? "カードの利用明細からAIが仕訳を作ります（相手は未払金）。自信のある行はそのまま登録し、迷った行だけをこの表に残します。"
              : "通帳・入出金明細からAIが仕訳を作ります。自信のある行はそのまま登録し、迷った行だけをこの表に残します（CSVは1回50行まで）。"}
          </p>
        </CardHeader>
        <CardContent>


          <div className="flex flex-col md:flex-row gap-4">
            <div className="flex-1 min-w-0">
              {bankFile ? (
                <div className="relative flex items-center gap-3 p-4 rounded-lg border border-border bg-muted/30">
                  <Banknote className="size-8 text-primary shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium truncate">{bankFile.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {bankFile.size > 0 ? `${(bankFile.size / 1024).toFixed(0)} KB` : "証憑管理から"}
                      {bankAnalyzing && " / AI解析中..."}
                      {!bankAnalyzing && bankSuggestions.length > 0 && ` / ${bankSuggestions.length}件の仕訳候補`}
                    </p>
                  </div>
                  {!bankAnalyzing && !bankImporting && (
                    <IconButton unstyled label="選んだファイルを外す"
                      onClick={handleClearBank}
                      className="size-6 rounded-full bg-foreground/70 text-background flex items-center justify-center"
                    >
                      <X className="size-3.5" />
                    </IconButton>
                  )}
                </div>
              ) : null}
            </div>

            <div className="flex flex-col items-stretch justify-end shrink-0 gap-2">
              {bankKind === "card" && cardAccounts.length > 0 && (
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  どのカードの明細か（カード取引の画面にも載せます）
                  <select
                    value={bankCardAccountId}
                    onChange={(e) => setBankCardAccountId(e.target.value)}
                    className="h-8 rounded-md border border-input bg-background px-2 text-sm text-foreground"
                  >
                    <option value="">選ばない（仕訳だけ作る）</option>
                    {cardAccounts.map((c) => (
                      <option key={c.id} value={c.id}>{c.label}</option>
                    ))}
                  </select>
                </label>
              )}
              {bankKind === "card" && cardAccounts.length === 0 && (
                <p className="text-xs text-muted-foreground max-w-[16rem]">
                  カードを登録しておくと、ここで登録した行がカード取引の画面にも載ります（カード取引の画面の「カードを登録」）。
                </p>
              )}
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
                <input
                  type="checkbox"
                  checked={reconcileOnImport}
                  onChange={(e) => setReconcileOnImport(e.target.checked)}
                />
                請求書・領収書と自動で突き合わせる
              </label>
              <Button
                size="sm"
                onClick={handleBankImport}
                disabled={bankSuggestions.length === 0 || bankImporting || bankAnalyzing}
              >
                {bankImporting ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    登録中...
                  </>
                ) : (
                  <>
                    <Plus className="size-4" />
                    選択行を一括登録（{bankSuggestions.filter((s) => s.selected).length}件）
                  </>
                )}
              </Button>
            </div>
          </div>

          {bankAnalyzing && (
            <div className="mt-4 p-3 rounded-lg bg-primary/5 border border-primary/20 flex items-center gap-2">
              <Loader2 className="size-4 animate-spin text-primary" />
              <p className="text-sm">AIが摘要・取引内容を解析中... (10〜30秒)</p>
            </div>
          )}

          {/* AIが自動で登録した行の知らせ */}
          {!bankAnalyzing && bankFile && bankAutoCount > 0 && (
            <div className="mt-4 p-3 rounded-lg bg-success/10 border border-success/30 flex items-center gap-2">
              <Check className="size-4 text-success shrink-0" />
              <p className="text-sm text-foreground">
                {bankAutoCount}件は自動で仕訳にして、処理済みにしました。
                {bankSuggestions.length > 0 ? `残りの${bankSuggestions.length}件を確かめて登録してください。` : "確かめる行はありません。"}
              </p>
            </div>
          )}

          {/* AIプレビュー: 明細1行につき仕訳1本。科目・金額はこの表で直せる（直すと合っているかを確かめ直す） */}
          {bankSuggestions.length > 0 && (
            <div className="mt-4 overflow-x-auto rounded-lg border border-border">
              <table className="w-full text-xs" onKeyDown={handleBarKeyNav}>
                <thead className="bg-muted/30 sticky top-0">
                  <tr>
                    <th className="px-2 py-1.5 w-8">
                      <input
                        type="checkbox"
                        aria-label="登録できる仕訳をすべて選ぶ"
                        checked={bankSuggestions.filter((s) => !s.problem).every((s) => s.selected)}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setBankSuggestions((prev) => prev.map((s) => ({ ...s, selected: checked && !s.problem })));
                        }}
                      />
                    </th>
                    <th className="text-left px-2 py-1.5 font-bold text-muted-foreground">日付</th>
                    <th className="text-left px-2 py-1.5 font-bold text-muted-foreground">摘要</th>
                    <th className="text-left px-2 py-1.5 font-bold text-muted-foreground">借方</th>
                    <th className="text-left px-2 py-1.5 font-bold text-muted-foreground">貸方</th>
                    <th className="text-center px-2 py-1.5 font-bold text-muted-foreground">信頼度</th>
                  </tr>
                </thead>
                <tbody>
                  {bankSuggestions.map((s) => {
                    // 科目と金額はその場で直せる（AIの科目が違っていたとき、登録後に直しに行かなくてよいように）
                    const side = (dc: "debit" | "credit") =>
                      s.lines
                        .map((l, i) => ({ l, i }))
                        .filter(({ l }) => l[dc] > 0)
                        .map(({ l, i }) => (
                          <div key={i} className="mb-1 min-w-56">
                            <div className="flex items-center gap-1">
                              <div className="min-w-0 flex-1">
                                <AccountLookup
                                  value={accounts.find((a) => a.code === l.accountCode)?.id ?? ""}
                                  onChange={(accountId) => updateSuggestionLine(s.rowIdx, i, { accountId, side: dc })}
                                  accounts={accounts}
                                />
                              </div>
                              <AmountInput
                                value={String(l[dc])}
                                onChange={(v) => updateSuggestionLine(s.rowIdx, i, { amount: Number(v) || 0, side: dc })}
                                className="w-24 rounded border border-border bg-transparent px-1.5 py-1 text-right font-mono text-xs"
                              />
                            </div>
                            <div className="text-[10px] text-muted-foreground">
                              {l.subAccountName && <span className="mr-1">（{l.subAccountName}）</span>}
                              {l.taxCategory && (taxCategoryInfo(l.taxCategory)?.name ?? l.taxCategory)}
                            </div>
                          </div>
                        ));
                    return (
                      <tr key={s.rowIdx} className={cn("border-t border-border/50 align-top", !s.selected && "opacity-50")}>
                        <td className="px-2 py-1 text-center">
                          <input
                            type="checkbox"
                            aria-label={`${s.date} ${s.memo} を登録する`}
                            checked={s.selected}
                            disabled={Boolean(s.problem)}
                            onChange={(e) => updateSuggestion(s.rowIdx, { selected: e.target.checked })}
                          />
                        </td>
                        <td className="px-2 py-1">
                          <DateInput allowEmpty value={s.date}
                            onChange={(v) => updateSuggestion(s.rowIdx, { date: v })}
                            className="bg-transparent border-0 text-xs w-28" />
                        </td>
                        <td className="px-2 py-1 min-w-60">
                          <input
                            type="text"
                            aria-label="摘要"
                            value={s.memo}
                            onChange={(e) => updateSuggestion(s.rowIdx, { memo: e.target.value })}
                            className="bg-transparent border-0 text-xs w-full min-w-40"
                          />
                          <div className="text-[10px] text-muted-foreground">
                            明細: {s.description}（{s.direction === "in" ? "入金" : "出金"} {formatCurrency(s.amount)}）
                          </div>
                          {s.problem && <div className="text-destructive text-[10px] mt-0.5">{s.problem}。このままでは登録できません</div>}
                          {s.alreadyBooked && (
                            <div className="text-warning text-[10px] mt-0.5">
                              入力済みかもしれません（{s.alreadyBooked.date}「{s.alreadyBooked.description || "摘要なし"}」）。二重にならないよう、チェックを外しています
                            </div>
                          )}
                        </td>
                        <td className="px-2 py-1">{side("debit")}</td>
                        <td className="px-2 py-1">
                          {side("credit")}

                        </td>
                        <td className="px-2 py-1 text-center">
                          <span className={cn(
                            "inline-block px-1.5 py-0.5 rounded text-[10px]",
                            s.confidence >= 0.7 ? "bg-emerald-500/10 text-success" :
                            s.confidence >= 0.5 ? "bg-amber-500/10 text-warning" :
                            "bg-destructive/10 text-destructive"
                          )}>
                            {(s.confidence * 100).toFixed(0)}%
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* 警告 */}
          {bankWarnings.length > 0 && (
            <div className="mt-3 p-2.5 rounded-lg bg-amber-500/5 border border-amber-500/20 max-h-40 overflow-y-auto">
              <p className="text-xs font-bold text-warning mb-1">AI警告:</p>
              <ul className="text-xs text-warning space-y-0.5">
                {bankWarnings.map((w, i) => (
                  <li key={i}>・{w}</li>
                ))}
              </ul>
            </div>
          )}

          {/* パースエラー */}
          {bankParseError && (
            <div className="mt-3 p-2.5 rounded-lg bg-destructive/10 border border-destructive/20">
              <p className="text-sm text-destructive">{bankParseError}</p>
            </div>
          )}

          {/* 入金消込連携の結果 */}
          {reconcileMsg && (
            <div className="mt-3 p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/20">
              <p className="text-sm text-success">{reconcileMsg}</p>
            </div>
          )}

          {/* 登録結果 */}
          {bankResult && (
            <div className="mt-3 space-y-2">
              <div className={cn(
                "p-2.5 rounded-lg border flex items-center gap-2",
                bankResult.errors.length === 0
                  ? "bg-emerald-500/10 border-emerald-500/20"
                  : "bg-amber-500/10 border-amber-500/20"
              )}>
                {bankResult.errors.length === 0 ? (
                  <Check className="size-4 text-success shrink-0" />
                ) : (
                  <AlertTriangle className="size-4 text-warning shrink-0" />
                )}
                <p className="text-sm">
                  {bankResult.created} 件を登録しました（確認済）
                  {bankResult.errors.length > 0 && ` / ${bankResult.errors.length} 件エラー`}
                </p>
              </div>
              {bankResult.errors.length > 0 && (
                <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 max-h-40 overflow-y-auto">
                  <ul className="text-xs divide-y divide-amber-500/10">
                    {bankResult.errors.map((e, i) => (
                      <li key={i} className="px-3 py-1.5">
                        <span className="font-bold">行 {e.row}:</span> {e.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
      </div>
      )}

      {/* かんたん画面では、借方・貸方の表の代わりに、やさしい入力の画面への入口を出す */}
      {simple && !showManual && (
        <div className="flex flex-wrap items-center gap-4 border border-border bg-card p-4 text-ui-body sm:p-6">
          <p className="min-w-0 flex-1 basis-64 [word-break:auto-phrase]">レシートや通帳が無いお金は、自分で1件ずつ入れられます。</p>
          <Link href={`/clients/${id}/record`} className={outlineButton}>
            <Pencil className="size-5" aria-hidden />
            自分で入力する
          </Link>
        </div>
      )}

      {/* 新規仕訳フォーム（プロ画面では常時表示） */}
      {showManual && (
      <Card className="mb-6 border-primary/30">
        <CardHeader>
          <CardTitle>新規仕訳</CardTitle>
        </CardHeader>
          <CardContent>
            {(() => {
              const maxRows = Math.max(debitLines.length, creditLines.length);
              return (
                <div className="overflow-x-auto -mx-2 px-2 mb-4">
                <table className="w-full text-sm min-w-[880px]">
                  <thead>
                    <tr className="border-b-2 border-border">
                      <th rowSpan={2} className="text-center py-2 text-xs font-bold text-muted-foreground border-r border-border w-[150px]">日付</th>
                      <th colSpan={2} className="text-center py-2 text-xs font-bold text-muted-foreground border-r border-border bg-blue-50/50 dark:bg-blue-950/20">借方</th>
                      <th colSpan={2} className="text-center py-2 text-xs font-bold text-muted-foreground border-r border-border bg-red-50/50 dark:bg-red-950/20">貸方</th>
                      <th rowSpan={2} className="text-center py-2 text-xs font-bold text-muted-foreground">摘要</th>
                      <th rowSpan={2} className="w-10" />
                    </tr>
                    <tr className="border-b border-border">
                      <th className="text-center py-1.5 px-2 text-xs font-bold text-muted-foreground border-r border-border/50 bg-blue-50/30 dark:bg-blue-950/10">勘定科目</th>
                      <th className="text-center py-1.5 px-2 text-xs font-bold text-muted-foreground border-r border-border bg-blue-50/30 dark:bg-blue-950/10 w-[15%]">金額</th>
                      <th className="text-center py-1.5 px-2 text-xs font-bold text-muted-foreground border-r border-border/50 bg-red-50/30 dark:bg-red-950/10">勘定科目</th>
                      <th className="text-center py-1.5 px-2 text-xs font-bold text-muted-foreground border-r border-border bg-red-50/30 dark:bg-red-950/10 w-[15%]">金額</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Array.from({ length: maxRows }, (_, idx) => {
                      const dl = debitLines[idx];
                      const cl = creditLines[idx];
                      return (
                        <tr key={idx} className="border-b border-border/50">
                          {idx === 0 ? (
                            <td rowSpan={maxRows} className="py-1.5 px-1 border-r border-border align-top">
                              <DateInput
                                value={newEntry.date}
                                onChange={(v) => setNewEntry({ ...newEntry, date: v })}
                                inputRef={(el) => setGridRef(idx, 0, el)}
                                onKeyDown={(e) => handleGridKeyDown(idx, 0, e)}
                                className="w-full bg-card border border-border rounded px-2 py-1.5 pr-7 text-sm"
                              />
                            </td>
                          ) : null}
                          {/* 借方科目 */}
                          <td className="py-1.5 px-1 border-r border-border/50">
                            {dl ? (
                              <div className="flex items-center gap-1">
                                <AccountLookup accounts={accounts} value={dl.account} onChange={(v) => updateDebitLine(idx, "account", v)} inputRef={(el) => setGridRef(idx, 1, el)} onKeyDown={(e) => handleGridKeyDown(idx, 1, e)} associate={associate} />
                                {debitLines.length > 1 && (
                                  <IconButton unstyled label="この行を削除する" onClick={() => removeDebitLine(idx)} className="text-destructive hover:text-destructive/80 shrink-0">
                                    <Trash2 className="size-3.5" />
                                  </IconButton>
                                )}
                              </div>
                            ) : null}
                            {dl?.account ? (
                              <LineExtras
                                line={dl}
                                accounts={accounts}
                                subAccounts={subAccounts}
                                onChange={(field, v) => updateDebitLine(idx, field, v)}
                                subInputRef={(el) => setSubRef(idx, 1, el)}
                                onSubKeyDown={(e) => handleSubKeyDown(idx, 1, e)}
                              />
                            ) : null}
                          </td>
                          {/* 借方金額 */}
                          <td className="py-1.5 px-1 border-r border-border w-[15%]">
                            {dl ? (
                              <AmountInput
                                inputRef={(el) => setGridRef(idx, 2, el)}
                                value={dl.amount}
                                onChange={(v) => updateDebitLine(idx, "amount", v)}
                                onKeyDown={(e) => handleGridKeyDown(idx, 2, e)}
                                placeholder="0"
                                className="w-full bg-card border border-border rounded px-2 py-1.5 text-sm text-right font-mono"
                              />
                            ) : null}
                          </td>
                          {/* 貸方科目 */}
                          <td className="py-1.5 px-1 border-r border-border/50">
                            {cl ? (
                              <div className="flex items-center gap-1">
                                <AccountLookup accounts={accounts} value={cl.account} onChange={(v) => updateCreditLine(idx, "account", v)} inputRef={(el) => setGridRef(idx, 3, el)} onKeyDown={(e) => handleGridKeyDown(idx, 3, e)} associate={associate} />
                                {creditLines.length > 1 && (
                                  <IconButton unstyled label="この行を削除する" onClick={() => removeCreditLine(idx)} className="text-destructive hover:text-destructive/80 shrink-0">
                                    <Trash2 className="size-3.5" />
                                  </IconButton>
                                )}
                              </div>
                            ) : null}
                            {cl?.account ? (
                              <LineExtras
                                line={cl}
                                accounts={accounts}
                                subAccounts={subAccounts}
                                onChange={(field, v) => updateCreditLine(idx, field, v)}
                                subInputRef={(el) => setSubRef(idx, 3, el)}
                                onSubKeyDown={(e) => handleSubKeyDown(idx, 3, e)}
                              />
                            ) : null}
                          </td>
                          {/* 貸方金額 */}
                          <td className="py-1.5 px-1 border-r border-border w-[15%]">
                            {cl ? (
                              <AmountInput
                                inputRef={(el) => setGridRef(idx, 4, el)}
                                value={cl.amount}
                                onChange={(v) => updateCreditLine(idx, "amount", v)}
                                onKeyDown={(e) => handleGridKeyDown(idx, 4, e)}
                                placeholder="0"
                                className="w-full bg-card border border-border rounded px-2 py-1.5 text-sm text-right font-mono"
                              />
                            ) : null}
                          </td>
                          {/* 摘要 */}
                          <td className="py-1.5 px-1 border-l border-border">
                            {(dl || cl) ? (
                              <PartnerInput
                                inputRef={(el) => setGridRef(idx, 5, el)}
                                value={memos[idx] ?? ""}
                                onChange={(v) => {
                                  setMemos((prev) => {
                                    const next = [...prev];
                                    next[idx] = v;
                                    return next;
                                  });
                                }}
                                // 過去の仕訳と言葉の辞書から連想した候補。選ぶと科目・補助科目もまとめて入る
                                partners={[] as ReturnType<typeof memoCandidates>}
                                filter={(_, q) => memoCandidates(idx, q)}
                                onSelect={(s) => applySuggestion(idx, s)}
                                onKeyDown={(e) => handleGridKeyDown(idx, 5, e)}
                                placeholder="摘要...（「ドコモ」など打つと候補）"
                                className="py-1.5 text-sm rounded"
                              />
                            ) : null}
                          </td>
                          <td />
                        </tr>
                      );
                    })}
                    <tr className="border-t border-border/50">
                      <td className="py-2 px-1 border-r border-border" />
                      <td colSpan={2} className="py-2 px-1 border-r border-border text-center">
                        <IconButton unstyled label="借方行を追加する"
                          onClick={addDebitLine}
                          className="inline-flex items-center justify-center size-7 rounded-full border-2 border-blue-400 dark:border-blue-600 text-info hover:bg-blue-50 dark:hover:bg-blue-950/30 transition-colors"
                        >
                          <Plus className="size-4" />
                        </IconButton>
                      </td>
                      <td colSpan={2} className="py-2 px-1 border-r border-border text-center">
                        <IconButton unstyled label="貸方行を追加する"
                          onClick={addCreditLine}
                          className="inline-flex items-center justify-center size-7 rounded-full border-2 border-red-400 dark:border-red-600 text-destructive hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
                        >
                          <Plus className="size-4" />
                        </IconButton>
                      </td>
                      <td />
                      <td />
                    </tr>
                    <tr className="font-bold border-t-2 border-border">
                      <td className="py-2 px-2 text-center text-foreground border-r border-border">合計</td>
                      <td className="py-2 px-2 border-r border-border/50" />
                      <td className="py-2 px-2 text-right font-mono border-r border-border">{formatCurrency(lineTotalDebit)}</td>
                      <td className="py-2 px-2 border-r border-border/50" />
                      <td className="py-2 px-2 text-right font-mono border-r border-border">{formatCurrency(lineTotalCredit)}</td>
                      <td className="py-2 px-2" />
                      <td />
                    </tr>
                  </tbody>
                </table>
                </div>
              );
            })()}

            {/* 個人への報酬（士業・デザイナー・講師など）は、源泉徴収税を差し引いて払う */}
            {(() => {
              const fee = debitLines.find((l) => l.account && FEE_ACCOUNT.test(accountName(l.account)) && parseAmount(l.amount) > 0);
              const wAcc = pickWithholdingAccount(accounts);
              if (!fee || creditLines.some((l) => l.account && wAcc && l.account === wAcc.id)) return null;
              const tax = withholdingOnFee(parseAmount(fee.amount));
              const debitTotal = debitLines.reduce((s, l) => s + parseAmount(l.amount), 0);
              const plan = planWithholdingDeduction(
                debitTotal,
                creditLines.map((l) => ({ hasAccount: !!l.account, amount: parseAmount(l.amount) })),
                tax,
              );
              return (
                <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-info/30 bg-info/10 px-3 py-2 text-sm text-info">
                  <span>
                    「{accountName(fee.account)}」を個人に払うときは、源泉徴収税 <b className="font-mono">{formatCurrency(tax)}</b>（10.21%。100万円を超える部分は20.42%）を差し引きます。
                  </span>
                  {wAcc && plan ? (
                    <button
                      type="button"
                      onClick={() => {
                        setCreditLines((prev) => [
                          ...prev.map((l, i) => (i === plan.index ? { ...l, amount: String(plan.amount) } : l)),
                          { ...newLine(), account: wAcc.id, amount: String(tax) },
                        ]);
                        setMemos((prev) => (prev.length < creditLines.length + 1 ? [...prev, ""] : prev));
                      }}
                      className="rounded-md bg-info px-2.5 py-1 text-xs font-bold text-info-foreground hover:opacity-90"
                    >
                      預り金として差し引く（{accountName(creditLines[plan.index].account)} {formatCurrency(plan.amount)}）
                    </button>
                  ) : (
                    <span className="text-xs">
                      （{!wAcc ? "勘定科目に「預り金」がありません" : creditLines.some((l) => l.account) ? "借方の行（消費税の行も含めて）を先に入れてください" : "貸方に支払う科目（普通預金・現金など）を先に入れてください。金額は空でかまいません"}）
                    </span>
                  )}
                </div>
              );

            })()}

            <div className="flex items-center justify-end">
              <Button ref={submitRef} onClick={handleCreateJournal} disabled={saving} onKeyDown={handleSubmitKeyDown}>
                {saving && <Loader2 className="size-4 animate-spin" />}
                仕訳を登録
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

    </>
  );
}

/** 仕訳入力の行の、科目欄の下に出す補助科目と税区分 */
function LineExtras({
  line,
  accounts,
  subAccounts,
  onChange,
  subInputRef,
  onSubKeyDown,
}: {
  line: { account: string; sub: LineSub; tax: string };
  accounts: AccountOption[];
  subAccounts: SubAccount[];
  onChange: (field: "sub" | "tax", value: LineSub | string) => void;
  /** 補助科目を使う科目のときだけ、Enter の移動先として登録する */
  subInputRef?: (el: HTMLInputElement | null) => void;
  onSubKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  const acc = accounts.find((a) => a.id === line.account);
  const stopHere = acc ? usesSubAccount(acc, subAccounts) : false;
  // 補助科目を使わない科目になったら、移動先から外す
  useEffect(() => {
    if (!stopHere) subInputRef?.(null);
  }, [stopHere, subInputRef]);
  return (
    <div className="mt-1 flex items-center gap-1">
      <div className="flex-1 min-w-0">
        <SubAccountInput
          accountId={line.account}
          subAccounts={subAccounts}
          value={line.sub}
          onChange={(v) => onChange("sub", v)}
          inputRef={stopHere ? subInputRef : undefined}
          onKeyDown={onSubKeyDown}
        />
      </div>
      {acc && (
        <div className="w-36 shrink-0">
          <TaxCategorySelect accountType={acc.categoryType} accountName={acc.name} value={line.tax} onChange={(v) => onChange("tax", v)} />
        </div>
      )}
    </div>
  );
}
