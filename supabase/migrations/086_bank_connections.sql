-- 銀行API（いまは GMOあおぞらネット銀行）と会社の口座のつながり。見るだけ（口座情報の照会）で、振込の権限は持たない。
--   bank_connections … 会社ごと・銀行ごとに1つ。アクセストークンは暗号にして入れる（鍵はサーバーの環境変数だけにある）
-- 読み書きはすべてサーバー（サービスロール）から行い、ログインした人からは直接読めない。

create table if not exists bank_connections (
    id                uuid primary key default gen_random_uuid(),
    client_id         uuid not null references clients(id) on delete cascade,
    provider          text not null check (provider in ('gmo_aozora')),
    access_token_enc  text not null,
    refresh_token_enc text,
    expires_at        timestamptz not null,
    -- 口座の一覧と、口座ごとの「どこまで取り込んだか」・残高
    accounts          jsonb not null default '[]'::jsonb,
    -- この日より前の明細は取り込まない（前から入っている帳簿と二重にしないため、つなぐ人が選ぶ）
    start_date        date not null,
    last_synced_at    timestamptz,
    last_error        text,
    -- 銀行の許可が切れて、つなぎ直しが要る
    needs_reauth      boolean not null default false,
    -- 同時に2つ動かさないための印（この時刻までは別の取り込みを始めない）
    sync_lock_until   timestamptz,
    -- 銀行にログインして許可した人。自動の取り込みは、この人の操作として記録する
    connected_by      uuid not null references auth.users(id) on delete cascade,
    connected_at      timestamptz not null default now(),
    unique (client_id, provider)
);
create index if not exists idx_bank_connections_connected_by on bank_connections(connected_by);

alter table bank_connections enable row level security;
revoke all on bank_connections from anon, authenticated;

-- 銀行の同じ明細を2回入れない（取り込みが重なったときの最後の守り）
create unique index if not exists uq_statement_lines_bank_key
    on statement_lines (client_id, (raw_data ->> 'bank_key'))
    where raw_data ->> 'bank_key' is not null;
