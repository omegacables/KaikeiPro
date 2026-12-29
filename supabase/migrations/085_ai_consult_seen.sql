-- 税理士の返事を、質問した人が読んだ時刻（左のメニューに「まだ読んでいない返事」の件数を出すため）
alter table ai_consult_reviews add column if not exists seen_at timestamptz;
