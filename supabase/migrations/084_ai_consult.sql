-- AI経理相談（Claude）と、会社ごとの月の利用枠
--   ai_usage               … Claude を呼ぶたびの使用量と金額（ドル）。会社ごとに月の合計を出す
--   ai_usage_limits        … 会社ごとの月の枠（行が無ければ 5 ドル）
--   ai_consult_threads     … 相談のまとまり。本人だけが読める
--   ai_consult_messages    … やり取り。role: user（本人） / assistant（AI） / advisor（税理士の返事）
--   ai_consult_reviews     … 税理士の確認が要る質問。AIの下書き（draft）は、税理士が確かめるまで顧問先に見せない
--                            status: draft（まだ送っていない） / pending（税理士の確認待ち） / answered（返事済み）
-- 書き込みはすべてサーバー（サービスロール）から行い、ログインした人からの直接の書き込みは許さない。

create table if not exists ai_usage (
    id                 uuid primary key default gen_random_uuid(),
    client_id          uuid not null references clients(id) on delete cascade,
    user_id            uuid references auth.users(id) on delete set null,
    feature            text not null default 'consult',
    model              text not null,
    status             text not null default 'reserved' check (status in ('reserved', 'done')),
    input_tokens       integer not null default 0 check (input_tokens >= 0),
    output_tokens      integer not null default 0 check (output_tokens >= 0),
    cache_read_tokens  integer not null default 0 check (cache_read_tokens >= 0),
    cache_write_tokens integer not null default 0 check (cache_write_tokens >= 0),
    -- reserved の間は、先に押さえた見込みの額。done で実際の額に直す
    cost_usd           numeric(12, 6) not null default 0 check (cost_usd >= 0),
    created_at         timestamptz not null default now()
);
create index if not exists idx_ai_usage_client_month on ai_usage(client_id, created_at);
create index if not exists idx_ai_usage_user on ai_usage(user_id);

create table if not exists ai_usage_limits (
    client_id         uuid primary key references clients(id) on delete cascade,
    monthly_limit_usd numeric(8, 2) not null check (monthly_limit_usd >= 0 and monthly_limit_usd <= 1000),
    updated_by        uuid references auth.users(id) on delete set null,
    updated_at        timestamptz not null default now()
);

create table if not exists ai_consult_threads (
    id         uuid primary key default gen_random_uuid(),
    client_id  uuid not null references clients(id) on delete cascade,
    created_by uuid not null references auth.users(id) on delete cascade,
    title      text not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);
create index if not exists idx_ai_consult_threads_owner on ai_consult_threads(client_id, created_by, updated_at desc);

create table if not exists ai_consult_messages (
    id          uuid primary key default gen_random_uuid(),
    thread_id   uuid not null references ai_consult_threads(id) on delete cascade,
    role        text not null check (role in ('user', 'assistant', 'advisor')),
    content     text not null,
    -- 税理士の返事のとき、返した人の名前
    author_name text,
    created_at  timestamptz not null default clock_timestamp()
);
create index if not exists idx_ai_consult_messages_thread on ai_consult_messages(thread_id, created_at);

create table if not exists ai_consult_reviews (
    id          uuid primary key default gen_random_uuid(),
    client_id   uuid not null references clients(id) on delete cascade,
    thread_id   uuid not null references ai_consult_threads(id) on delete cascade,
    message_id  uuid not null references ai_consult_messages(id) on delete cascade,
    asked_by    uuid not null references auth.users(id) on delete cascade,
    question    text not null,
    draft       text not null,
    status      text not null default 'draft' check (status in ('draft', 'pending', 'answered')),
    answer      text,
    answered_by uuid references auth.users(id) on delete set null,
    sent_at     timestamptz,
    answered_at timestamptz,
    created_at  timestamptz not null default now()
);
create index if not exists idx_ai_consult_reviews_client on ai_consult_reviews(client_id, status, sent_at);
create index if not exists idx_ai_consult_reviews_thread on ai_consult_reviews(thread_id);
create index if not exists idx_ai_consult_reviews_message on ai_consult_reviews(message_id);
create index if not exists idx_ai_consult_reviews_asked on ai_consult_reviews(asked_by);

alter table ai_usage enable row level security;
alter table ai_usage_limits enable row level security;
alter table ai_consult_threads enable row level security;
alter table ai_consult_messages enable row level security;
alter table ai_consult_reviews enable row level security;

-- 相談の中身は本人だけ。使用量・枠・税理士への質問は、権限を確かめたサーバーからだけ読む（方針を置かない＝読めない）
drop policy if exists "ai_consult_threads_select" on ai_consult_threads;
create policy "ai_consult_threads_select" on ai_consult_threads for select
    using (created_by = (select auth.uid()) and client_id in (select get_user_client_ids()));
drop policy if exists "ai_consult_messages_select" on ai_consult_messages;
create policy "ai_consult_messages_select" on ai_consult_messages for select
    using (thread_id in (select id from ai_consult_threads));

-- 今月（日本時間）の使用量と枠
create or replace function ai_usage_month(p_client uuid default null)
returns table (client_id uuid, used_usd numeric, limit_usd numeric, questions bigint, input_tokens bigint, output_tokens bigint)
language sql
stable
set search_path = public, pg_temp
as $$
    select c.id,
           coalesce(sum(u.cost_usd), 0),
           coalesce((select l.monthly_limit_usd from ai_usage_limits l where l.client_id = c.id), 5),
           count(u.id),
           coalesce(sum(u.input_tokens + u.cache_read_tokens + u.cache_write_tokens), 0),
           coalesce(sum(u.output_tokens), 0)
    from clients c
    left join ai_usage u
      on u.client_id = c.id
     and u.created_at >= date_trunc('month', now() at time zone 'Asia/Tokyo') at time zone 'Asia/Tokyo'
    where p_client is null or c.id = p_client
    group by c.id;
$$;

-- 呼ぶ前に枠を押さえる。同時に何人も質問しても、合計が枠を超えないように会社ごとに順番に処理する。
-- 残りが p_min に足りなければ 1 行も返さない（＝今月は使えない）
create or replace function reserve_ai_usage(p_client uuid, p_user uuid, p_model text, p_want numeric, p_min numeric)
returns table (usage_id uuid, granted_usd numeric)
language plpgsql
set search_path = public, pg_temp
as $$
declare
    v_left numeric;
begin
    perform pg_advisory_xact_lock(hashtextextended('ai_usage:' || p_client::text, 0));
    select m.limit_usd - m.used_usd into v_left from ai_usage_month(p_client) m;
    if v_left is null or v_left < p_min then
        return;
    end if;
    return query
        insert into ai_usage (client_id, user_id, model, cost_usd)
        values (p_client, p_user, p_model, least(p_want, v_left))
        returning id, cost_usd;
end;
$$;

revoke all on function ai_usage_month(uuid) from public, anon, authenticated;
revoke all on function reserve_ai_usage(uuid, uuid, text, numeric, numeric) from public, anon, authenticated;
grant execute on function ai_usage_month(uuid) to service_role;
grant execute on function reserve_ai_usage(uuid, uuid, text, numeric, numeric) to service_role;
