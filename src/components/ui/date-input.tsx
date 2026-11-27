"use client";

import { useRef, useCallback, useLayoutEffect, useState, memo } from "react";
import { ChevronDown } from "lucide-react";
import { useSegmentWheel, SegmentHighlight } from "./segment-wheel";
import { DrumPicker, DrumFooterButton, type DrumColumn } from "./drum-picker";
import { segmentNav, moveCaretToEdge } from "./segment-nav";
import { IconButton } from "@/components/ui/icon-button";

const DATE_SEGMENTS = [[0, 4], [5, 7], [8, 10]] as const; // "YYYY/MM/DD"

interface DateInputProps {
  value: string; // YYYY-MM-DD
  onChange: (value: string) => void;
  inputRef?: (el: HTMLInputElement | null) => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
  className?: string;
  /** 未入力を許す欄（任意項目）では true。既定は false で、空にすると元の値に戻る */
  allowEmpty?: boolean;
  placeholder?: string;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** その月に存在する日に丸める（2月31日 → 2月28日）。月末を狙った入力を救うため。 */
function clampDayToMonthEnd(y: number, m: number, d: number) {
  return Math.min(d, new Date(y, m, 0).getDate());
}

function format(y: number, m: number, d: number) {
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

/** 全角数字を半角に直す（テンキー以外からの入力を拾うため） */
function toHalfWidth(v: string) {
  return v.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

/**
 * 年月日を組み立てる。月が範囲外・日が0以下なら解釈できないものとして null を返す。
 *
 * 範囲外の値を黙って丸めてはいけない。たとえば "2030" を「20月30日」と読んで
 * 12月に丸めると 12月30日 という**もっともらしいが全く違う日付**が入り、
 * 打ち間違いに気づけない。日だけは月末に丸める（2/31 → 2/28）。
 * これは「月末」を狙った入力を救うためで、意味が変わらない範囲に限る。
 */
function build(y: number, m: number, d: number): string | null {
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  if (y < 1900 || y > 2200) return null;
  if (m < 1 || m > 12) return null;
  if (d < 1) return null;
  return format(y, m, clampDayToMonthEnd(y, m, d));
}

/**
 * 打ち込まれた文字列を日付として解釈する。
 * 会計ソフトの日付入力と同じく、区切りなしの数字だけでも入力できるようにする。
 *
 *   20260410 / 2026-04-10 / 2026.4.10 → 2026-04-10
 *   260410                            → 2026-04-10
 *   0410 / 410 / 4/10                 → 基準日の年の 4月10日
 *   10                                → 基準日の年月の 10日
 *
 * 解釈できなければ null を返し、呼び出し側は元の値を保つ。
 */
export function parseDateInput(raw: string, base: { y: number; m: number; d: number }): string | null {
  const s = toHalfWidth(raw).trim();
  if (!s) return null;

  // 区切り文字がある場合はそれで分解する
  if (/[/\-.]/.test(s)) {
    const parts = s.split(/[/\-.]/).filter((p) => p !== "");
    if (!parts.every((p) => /^\d{1,4}$/.test(p))) return null;
    const nums = parts.map(Number);
    if (nums.length === 3) {
      const y = nums[0] < 100 ? 2000 + nums[0] : nums[0];
      return build(y, nums[1], nums[2]);
    }
    if (nums.length === 2) return build(base.y, nums[0], nums[1]);
    return null;
  }

  const digits = s.replace(/\D/g, "");
  if (digits.length !== s.length) return null;

  switch (digits.length) {
    case 8:
      return build(
        Number(digits.slice(0, 4)),
        Number(digits.slice(4, 6)),
        Number(digits.slice(6, 8))
      );
    case 6:
      return build(
        2000 + Number(digits.slice(0, 2)),
        Number(digits.slice(2, 4)),
        Number(digits.slice(4, 6))
      );
    case 4:
      // MMDD として読む。先頭2桁が月として成立しなければ受け付けない
      // （"2026" を「20月26日」と読んで12月に丸めるような事故を防ぐ）
      return build(base.y, Number(digits.slice(0, 2)), Number(digits.slice(2, 4)));
    case 3:
      // 会計ソフトでよくある「410 = 4月10日」の打ち方
      return build(base.y, Number(digits.slice(0, 1)), Number(digits.slice(1, 3)));
    case 1:
    case 2:
      return build(base.y, base.m, Number(digits));
    default:
      return null;
  }
}

/**
 * 日付入力欄。次の3つの方法すべてで入力できる。
 *
 *   1. 打ち込み  … 20260410 / 0410 / 4/10 など。確定は Enter・Tab・フォーカスを外したとき
 *   2. ドラムロール … 欄のクリック・右の ▼・Alt+↓ で開き、年・月・日の列を回して選ぶ
 *   3. 上下キー   … 区画（年・月・日。選び始めは年）を1つずつ増減
 *   4. ホイール   … クリックせずに、年・月・日の上でホイールを回して増減
 *
 * 区画を選び始めたら、Enter・→ で 年 → 月 → 日 → 次の欄 と進む（← ・Shift+Enter で戻る。
 * 判定は segment-nav.ts）。欄に入った直後や打ち込み後の Enter は、そのまま次の欄へ進む。
 * 欄を出るキーは onKeyDown で親に渡すので、仕訳入力のような「Enterで次の欄へ」と組み合わせられる。
 */
export const DateInput = memo(function DateInput({
  value,
  onChange,
  inputRef,
  onKeyDown,
  className,
  allowEmpty = false,
  placeholder,
}: DateInputProps) {
  const innerRef = useRef<HTMLInputElement | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  // ドラムロールのパネルを開いているか
  const [open, setOpen] = useState(false);
  // 開いた時点の年を中心に年の列を作る（回すたびに範囲が動くと列が止まって見えるため）
  const [yearCenter, setYearCenter] = useState(() => new Date().getFullYear());
  // 打ち込み途中の文字列。null なら確定値を表示している
  const [draft, setDraft] = useState<string | null>(null);
  // 日付として読み取れなかったときの目印。黙って元に戻すと理由が分からないため
  const [invalid, setInvalid] = useState(false);
  // キーボード・ドラムで選んでいる区画（ドラムの列見出しに色を付ける）。全体選択中は null
  const [activeSeg, setActiveSeg] = useState<number | null>(null);

  // 値が未設定・不正な形式のときは「空欄」として扱う。
  // 任意項目（借入の開始日など）で、入っていない日付を勝手に表示しないため。
  const isEmpty = !/^\d{4}-\d{2}-\d{2}$/.test(value);
  const nowRef = new Date();
  const parts = value.split("-");
  const year = isEmpty ? nowRef.getFullYear() : Number(parts[0]);
  const month = isEmpty ? nowRef.getMonth() + 1 : Number(parts[1]);
  const day = isEmpty ? nowRef.getDate() : Number(parts[2]);

  const display = draft ?? (isEmpty ? "" : `${year}/${pad2(month)}/${pad2(day)}`);

  // カーソルのある区画: 0=年, 1=月, 2=日。全選択中（フォーカス直後の既定）は null
  const getSegment = (): number | null => {
    const el = innerRef.current;
    if (!el) return null;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? start;
    if (start === 0 && end >= display.length) return null;
    if (start <= 4) return 0;
    if (start <= 7) return 1;
    return 2;
  };

  // 値を変えると描き直しで選択が外れるので、選んでいる区画を選び直す
  useLayoutEffect(() => {
    const el = innerRef.current;
    if (activeSeg === null || !el || document.activeElement !== el) return;
    const [a, b] = DATE_SEGMENTS[activeSeg];
    if (el.value.length >= b) el.setSelectionRange(a, b);
  }, [display, activeSeg]);

  const selectSegment = (seg: number) => {
    const el = innerRef.current;
    if (!el) return;
    setActiveSeg(seg);
    const [a, b] = DATE_SEGMENTS[seg];
    // すぐに選ぶ（続けて押したキーが前の区画に効かないように）。値を変えたときの描き直しの後は上の effect で選び直す
    if (el.value.length >= b) el.setSelectionRange(a, b);
  };

  /**
   * 打ち込み中の文字列を確定する。
   *
   * 戻り値は「未確定の打ち込みが残っていないか」。読み取れなかったときだけ false。
   * かつては読み取れないと黙って元の値に戻していたが、それでは
   * **打ち間違いに気づけないまま、初期値（今日の日付）で登録されてしまう**。
   * 日付の取り違えは決算期をまたぐ致命的な誤りになるため、
   * 読み取れないときは打った内容と赤枠をそのまま残して知らせる。
   */
  const commitDraft = useCallback((): boolean => {
    if (draft === null) return true;
    // 任意項目なら、空にして確定＝未入力に戻す操作として受け付ける
    if (allowEmpty && draft.trim() === "") {
      setDraft(null);
      setInvalid(false);
      if (value !== "") onChange("");
      return true;
    }
    const parsed = parseDateInput(draft, { y: year, m: month, d: day });
    if (!parsed) {
      // 打った内容は残したまま印だけ付ける。直せるようにするため
      setInvalid(true);
      return false;
    }
    setDraft(null);
    setInvalid(false);
    if (parsed !== value) onChange(parsed);
    return true;
  }, [draft, year, month, day, value, onChange, allowEmpty]);

  /** 読み取れない打ち込みを捨てて、確定値に戻す（↑↓ で数字を動かすときに使う） */
  const discardDraft = useCallback(() => {
    setDraft(null);
    setInvalid(false);
  }, []);

  const adjust = useCallback(
    (delta: number, segOverride?: number) => {
      // 区画を選んでいなければ、年から選び始める（年 → 月 → 日 の順に決めていく）
      const seg = segOverride ?? getSegment() ?? 0;
      let y = year, m = month, d = day;
      // 月末の日付は、年・月を動かしても月末のまま保つ（10/31 → 11/30 → 10/31）。
      // 期末日・締め日を月単位で動かしたときに 30日などに崩れないようにするため
      const wasMonthEnd = d === new Date(y, m, 0).getDate();
      switch (seg) {
        case 0:
          y += delta;
          break;
        case 1:
          m += delta;
          if (m > 12) { m = 1; y++; }
          if (m < 1) { m = 12; y--; }
          break;
        case 2: {
          d += delta;
          const maxDay = new Date(y, m, 0).getDate();
          if (d > maxDay) { d = 1; m++; if (m > 12) { m = 1; y++; } }
          if (d < 1) { m--; if (m < 1) { m = 12; y--; } d = new Date(y, m, 0).getDate(); }
          break;
        }
      }
      d = seg !== 2 && wasMonthEnd ? new Date(y, m, 0).getDate() : clampDayToMonthEnd(y, m, d);
      onChange(format(y, m, d));
      // フォーカスしていないとき（ホイール操作）に選択を動かすと欄が奪われるため触らない
      if (document.activeElement === innerRef.current) selectSegment(seg);
    },
    [year, month, day, onChange]
  );

  // ホイールで年・月・日を動かす。未入力の欄を勝手に埋めない・打ち込み途中は触らない
  const wheelHighlight = useSegmentWheel(innerRef, {
    text: display,
    segments: DATE_SEGMENTS,
    enabled: !isEmpty && draft === null,
    onStep: adjust,
  });

  const openPicker = useCallback(() => {
    setYearCenter(year);
    setOpen(true);
  }, [year]);

  /** ドラムで年・月・日のどれかを選んだとき。月末は月末のまま保つ（adjust と同じ考え方） */
  const setPart = useCallback(
    (seg: number, v: number) => {
      setDraft(null);
      setInvalid(false);
      let y = year, m = month;
      const d = day;
      const wasMonthEnd = !isEmpty && d === new Date(y, m, 0).getDate();
      if (seg === 0) y = v;
      else if (seg === 1) m = v;
      const nd = seg === 2 ? v : wasMonthEnd ? new Date(y, m, 0).getDate() : clampDayToMonthEnd(y, m, d);
      onChange(format(y, m, nd));
      // 選んだ区画にカーソルを置く。続けて Enter・→ で次の区画（月・日）へ進めるように
      if (document.activeElement === innerRef.current) selectSegment(seg);
    },
    [year, month, day, isEmpty, onChange]
  );

  const drumColumns: DrumColumn[] = [
    {
      key: "y",
      label: "年",
      items: Array.from({ length: 31 }, (_, i) => yearCenter - 15 + i).map((v) => ({ value: v, label: `${v}` })),
      selected: year,
      onSelect: (v) => setPart(0, v),
      active: open && activeSeg === 0,
    },
    {
      key: "m",
      label: "月",
      items: Array.from({ length: 12 }, (_, i) => ({ value: i + 1, label: `${i + 1}月` })),
      selected: month,
      onSelect: (v) => setPart(1, v),
      active: open && activeSeg === 1,
    },
    {
      key: "d",
      label: "日",
      items: Array.from({ length: new Date(year, month, 0).getDate() }, (_, i) => ({ value: i + 1, label: `${i + 1}日` })),
      selected: day,
      onSelect: (v) => setPart(2, v),
      active: open && activeSeg === 2,
    },
  ];

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // IME変換中はキー操作を横取りしない
      if ((e.nativeEvent as KeyboardEvent).isComposing) return;

      switch (e.key) {
        case "ArrowUp":
        case "ArrowDown":
          e.preventDefault();
          if (e.key === "ArrowDown" && e.altKey) {
            openPicker();
            return;
          }
          if (!commitDraft()) discardDraft();
          adjust(e.key === "ArrowUp" ? 1 : -1);
          // どの区画（年・月・日）を選んでいるか、ドラムの列で見えるようにする
          if (!open) openPicker();
          return;
        case "ArrowLeft":
        case "ArrowRight":
        case "Enter": {
          // 打ち込み中の ← → は普通のカーソル移動として扱う（親のセル移動もしない）
          if (draft !== null && e.key !== "Enter") return;
          // 打ち込み内容を確定してから、親（Enterで次の欄へ）に処理を渡す。
          // 読み取れないときは次の欄へ進ませない。進んでしまうと
          // 打った日付が消えたことに気づけない
          if (draft !== null) {
            if (!commitDraft()) {
              e.preventDefault();
              return;
            }
            setOpen(false);
            break;
          }
          if (isEmpty) {
            setOpen(false);
            break;
          }
          // 年 → 月 → 日 → 次の欄 の順に選ぶ
          const move = segmentNav(e.key, e.shiftKey, getSegment(), 3);
          if (move?.kind === "select") {
            e.preventDefault();
            selectSegment(move.seg);
            if (!open) openPicker();
            return;
          }
          setOpen(false);
          setActiveSeg(null);
          if (move) moveCaretToEdge(innerRef.current, move.dir);
          break;
        }
        case "Tab":
          setOpen(false);
          commitDraft();
          break;
        case "Escape":
          if (open) {
            e.preventDefault();
            setOpen(false);
            return;
          }
          if (draft !== null) {
            e.preventDefault();
            setDraft(null);
            return;
          }
          break;
      }
      onKeyDown?.(e);
    },
    [adjust, commitDraft, discardDraft, draft, isEmpty, onKeyDown, open, openPicker]
  );

  return (
    <div ref={wrapperRef} className="relative inline-flex w-full items-center">
      <input
        ref={(el) => {
          innerRef.current = el;
          inputRef?.(el);
        }}
        type="text"
        inputMode="numeric"
        value={display}
        placeholder={placeholder ?? (allowEmpty ? "未入力" : "YYYY/MM/DD")}
        onChange={(e) => {
          setDraft(e.target.value);
          setInvalid(false);
          setActiveSeg(null);
        }}
        onKeyDown={handleKeyDown}
        onClick={() => {
          // ドロップダウンと同じく、欄をクリックするとドラムロールを開く（打ち込みもそのままできる）
          if (!open) openPicker();
        }}
        onBlur={() => {
          setOpen(false);
          setActiveSeg(null);
          // 読み取れないまま欄を離れても、打った内容と赤枠は残す。
          // 黙って元に戻すと、間違った日付のまま登録されたことに気づけない。
          // 打ち直しをやめたいときは Esc で戻せる
          commitDraft();
        }}
        onFocus={(e) => {
          // 全体を選択しておく。こうしないと「日」の部分にだけ文字が挿し込まれ、
          // 20260410 のようにフルの日付を打ったときに壊れた文字列になる。
          // 全選択中の上下キーは年から選び始める（adjust 参照）。
          e.currentTarget.select();
          setActiveSeg(null);
        }}
        onMouseUp={(e) => {
          // 2回目以降のクリックでは onFocus が起きず全選択が外れる。
          // その状態で 0401 と打つと "2026/040109/11" のように差し込まれ、
          // 日付として読めず、今日の日付のまま登録されてしまっていた。
          // 確定値を表示している間は、どこをクリックしても打ち直しになるようにする。
          // （年・月だけを直したいときは ← → で区画を選び ↑ ↓ で増減する）
          if (draft === null) {
            e.preventDefault();
            e.currentTarget.select();
            setActiveSeg(null);
          }
        }}
        aria-invalid={invalid || undefined}
        title={
          invalid
            ? "日付として読み取れません。20260430 / 0430 / 4/30 のように入力してください"
            : isEmpty
              ? undefined
              : "年・月・日の上でマウスホイールを回すと、クリックせずに変えられます（クリックで選択パネル）"
        }
        className={
          (className ?? "") +
          (invalid ? " !border-destructive ring-2 ring-destructive/40" : "")
        }
      />

      <SegmentHighlight at={wheelHighlight} />

      <IconButton unstyled label="年・月・日を選ぶ"
        type="button"
        tabIndex={-1}
        onMouseDown={(e) => {
          // 入力欄のフォーカスを保ったまま開閉する
          e.preventDefault();
          if (open) setOpen(false);
          else {
            innerRef.current?.focus();
            openPicker();
          }
        }}
        className="absolute right-0.5 p-0.5 rounded text-foreground/70 hover:text-foreground hover:bg-muted"
      >
        <ChevronDown className={"size-3.5 transition-transform " + (open ? "rotate-180" : "")} />
      </IconButton>

      <DrumPicker
        anchorRef={wrapperRef}
        open={open}
        onClose={() => setOpen(false)}
        columns={drumColumns}
        footer={
          <>
            <DrumFooterButton
              onClick={() => {
                const t = new Date();
                setDraft(null);
                setInvalid(false);
                onChange(format(t.getFullYear(), t.getMonth() + 1, t.getDate()));
              }}
            >
              今日
            </DrumFooterButton>
            {allowEmpty && (
              <DrumFooterButton
                onClick={() => {
                  setDraft(null);
                  setInvalid(false);
                  onChange("");
                  setOpen(false);
                }}
              >
                クリア
              </DrumFooterButton>
            )}
            <DrumFooterButton onClick={() => setOpen(false)}>閉じる</DrumFooterButton>
          </>
        }
      />
    </div>
  );
});
