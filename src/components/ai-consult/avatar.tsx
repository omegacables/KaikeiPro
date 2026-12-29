import { cn } from "@/lib/utils";
import styles from "./avatar.module.css";

export type AvatarState = "idle" | "thinking" | "talking" | "nod";

/**
 * AI経理相談の案内役（自社で描いたオリジナルの絵）。
 * 色は、明るい画面でも暗い画面でも同じ人に見えるよう、絵の中だけ固定にしている。
 */
export function ConsultAvatar({ state = "idle", className }: { state?: AvatarState; className?: string }) {
  return (
    <svg viewBox="0 0 160 160" data-state={state} aria-hidden="true" focusable="false" className={cn(styles.figure, "shrink-0", className)}>
      <circle cx="80" cy="80" r="80" fill="#dfe8c8" />
      <clipPath id="consult-avatar-clip">
        <circle cx="80" cy="80" r="80" />
      </clipPath>
      <g clipPath="url(#consult-avatar-clip)">
        <g className={styles.body}>
          {/* 上着・シャツ・ネクタイ */}
          <path d="M22 166c0-31 19-44 42-48h32c23 4 42 17 42 48z" fill="#2f3b4a" />
          <path d="M62 116h36l-18 34z" fill="#ffffff" />
          <path d="M80 126l6 6-3 22h-6l-3-22z" fill="#527120" />
          <path d="M62 116l-7 6 13 26 12-22zM98 116l7 6-13 26-12-22z" fill="#3d4b5d" />
          <path d="M69 98h22v20c0 6-5 10-11 10s-11-4-11-10z" fill="#e9b792" />
          <path d="M103 145h11" stroke="#dfe8c8" strokeWidth="3" strokeLinecap="round" />

          <g className={styles.head}>
            {/* 後ろの髪・耳・顔 */}
            <path d="M42 72c0-27 16-42 38-42s38 15 38 42v10H42z" fill="#3b2f2b" />
            <circle cx="43" cy="79" r="7" fill="#f0c3a0" />
            <circle cx="117" cy="79" r="7" fill="#f0c3a0" />
            <path d="M46 66c0-18 14-28 34-28s34 10 34 28v14c0 20-15 33-34 33S46 100 46 80z" fill="#f7d0b0" />
            {/* 前髪 */}
            <path d="M44 74c-3-26 12-44 37-44 24 0 38 16 35 43-4-6-7-12-8-19-14 5-33 4-45-5-5 6-13 13-19 25z" fill="#4a3b35" />
            {/* まゆ */}
            <path d="M56 65q7-4 14-1M90 64q7-3 14 1" stroke="#4a3b35" strokeWidth="3" strokeLinecap="round" fill="none" />
            <g className={styles.eyes}>
              <g className={styles.pupils}>
                <ellipse cx="64" cy="79" rx="3.6" ry="4.6" fill="#2b2523" />
                <ellipse cx="96" cy="79" rx="3.6" ry="4.6" fill="#2b2523" />
                <circle cx="65.4" cy="77.4" r="1.2" fill="#ffffff" />
                <circle cx="97.4" cy="77.4" r="1.2" fill="#ffffff" />
              </g>
            </g>
            {/* 眼鏡 */}
            <g fill="none" stroke="#2f3b4a" strokeWidth="2.6">
              <circle cx="64" cy="79" r="12" />
              <circle cx="96" cy="79" r="12" />
              <path d="M76 78q4-3 8 0M52 77l-7-2M108 77l7-2" />
            </g>
            <ellipse cx="54" cy="93" rx="5" ry="3" fill="#f0a88c" opacity="0.6" />
            <ellipse cx="106" cy="93" rx="5" ry="3" fill="#f0a88c" opacity="0.6" />
            <path d="M80 85v5" stroke="#dda37e" strokeWidth="2.4" strokeLinecap="round" />
            <g className={styles.mouth}>
              <path className={styles.closed} d="M72 98q8 6 16 0" fill="none" stroke="#a24d3d" strokeWidth="2.8" strokeLinecap="round" />
              <path className={styles.open} d="M71 96.5h18q-1.5 9.5-9 9.5t-9-9.5z" fill="#a24d3d" />
            </g>
          </g>

          {/* あごに当てる手（考え中だけ） */}
          <g className={styles.arm}>
            <path d="M124 166c4-20-4-38-20-48l-9 9c9 9 12 22 9 39z" fill="#3d4b5d" />
            <path d="M104 118l-9 9" stroke="#ffffff" strokeWidth="4" strokeLinecap="round" />
            <path d="M88 108q8-3 14 3t3 9l-9 7q-9-4-10-10t2-9z" fill="#f0c3a0" />
          </g>
        </g>
      </g>
      {/* 考え中の吹き出し（丸い枠の外にも出す） */}
      <g className={styles.dots}>
        <path d="M118 6h28a12 12 0 0 1 0 24h-18l-9 8 1-8.3a12 12 0 0 1-2-23.7z" fill="#ffffff" stroke="#2f3b4a" strokeWidth="2" />
        <circle className={styles.dot} cx="121" cy="18" r="3.2" fill="#527120" />
        <circle className={styles.dot} cx="132" cy="18" r="3.2" fill="#527120" />
        <circle className={styles.dot} cx="143" cy="18" r="3.2" fill="#527120" />
      </g>
    </svg>
  );
}
