-- ======================================================================
-- Gestionale TC Sistem – email di assistenza (supporto@tcsistem.it) -> ticket di Fred
-- Ogni 3 minuti il database chiama la funzione wx-mail, che legge la Posta in arrivo
-- (in sola lettura) e apre i ticket. Da eseguire dopo assistenza.sql. Si può rieseguire.
-- ======================================================================
create extension if not exists pg_cron;
create extension if not exists pg_net;

create table if not exists public.wx_mail_log (
  message_id text primary key,
  ricevuta   timestamptz,
  mittente   text not null default '',
  nome       text not null default '',
  oggetto    text not null default '',
  esito      text not null default '',   -- ticket, messaggio, scartata, già presente
  ticket     text not null default '',
  dettaglio  text not null default '',
  created_at timestamptz not null default now()
);
alter table public.wx_mail_log enable row level security;
revoke all on public.wx_mail_log from anon;
drop policy if exists wx_mail_log_sel on public.wx_mail_log;
create policy wx_mail_log_sel on public.wx_mail_log for select to authenticated using (public.wx_is_utente());

insert into public.wx_segreti values ('mail_hook', encode(gen_random_bytes(24), 'hex')) on conflict (chiave) do nothing;

do $$ begin perform cron.unschedule('wx-mail'); exception when others then null; end $$;
select cron.schedule('wx-mail', '*/3 * * * *', $job$
  select net.http_post(
    url := 'https://unytdhjxgbspchydgure.supabase.co/functions/v1/wx-mail',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'x-segreto', (select valore from public.wx_segreti where chiave = 'mail_hook')),
    body := '{"azione":"controlla"}'::jsonb);
$job$);
