-- =====================================================================
-- Gestionale TC Sistem — PORTALE CLIENTI (tcsistem.github.io/preventivi/assistenza/)
-- Da eseguire dopo assistenza.sql. Si può rieseguire senza perdere dati.
-- I clienti NON hanno utenti Supabase: entrano con un link via email e parlano
-- solo con la funzione wx-portale, che vede esclusivamente i ticket del loro cliente.
-- =====================================================================

-- altre email del cliente abilitate al portale (oltre a Email e PEC), separate da virgola
alter table public.wx_clienti add column if not exists email_portale text not null default '';

-- chiavi di accesso: link monouso (30 minuti) e sessioni (90 giorni); si salva solo l'impronta SHA-256
create table if not exists public.wx_portale_chiavi (
  hash       text primary key,
  tipo       text not null check (tipo in ('link','sessione')),
  email      text not null,
  scade      timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists wx_portale_chiavi_email_idx on public.wx_portale_chiavi (email, created_at desc);
alter table public.wx_portale_chiavi enable row level security;
revoke all on public.wx_portale_chiavi from anon, authenticated;
