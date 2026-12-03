-- =====================================================================
-- Gestionale TC Sistem — AREA ASSISTENZA CLIENTI (tcsistem.github.io/preventivi/assistenza/)
-- Da eseguire dopo assistenza.sql. Si può rieseguire senza perdere dati.
-- I clienti NON hanno utenti Supabase: hanno nome utente e password propri e parlano solo
-- con la funzione wx-portale, che vede esclusivamente i ticket della loro azienda.
-- Collegamento all'azienda: P.IVA + codice di attivazione monouso generato dall'ufficio.
-- =====================================================================

alter table public.wx_clienti add column if not exists email_portale text not null default '';  -- non più usata

-- account dei clienti
create table if not exists public.wx_portale_utenti (
  id             uuid primary key default gen_random_uuid(),
  username       text not null unique,          -- sempre minuscolo
  nome           text not null default '',
  email          text not null default '',
  pw_hash        text not null,                 -- pbkdf2-sha256$iterazioni$sale$hash
  cliente_id     uuid not null references public.wx_clienti(id) on delete cascade,
  attivo         boolean not null default true,
  ultimo_accesso timestamptz,
  created_at     timestamptz not null default now()
);
create index if not exists wx_portale_utenti_cli_idx on public.wx_portale_utenti (cliente_id);
create index if not exists wx_portale_utenti_email_idx on public.wx_portale_utenti (lower(email));

-- codici di attivazione generati dall'ufficio (monouso, 7 giorni); si salva solo l'impronta
create table if not exists public.wx_portale_codici (
  hash       text primary key,
  cliente_id uuid not null references public.wx_clienti(id) on delete cascade,
  scade      timestamptz not null,
  usato_at   timestamptz,
  usato_da   uuid references public.wx_portale_utenti(id) on delete set null,
  creato_da  text not null default '',
  created_at timestamptz not null default now()
);

-- sessioni (90 giorni), link di reimpostazione password (30 minuti) e tentativi falliti
create table if not exists public.wx_portale_chiavi (
  hash       text primary key,
  tipo       text not null,
  email      text not null,
  scade      timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.wx_portale_chiavi add column if not exists utente_id uuid references public.wx_portale_utenti(id) on delete cascade;
alter table public.wx_portale_chiavi drop constraint if exists wx_portale_chiavi_tipo_check;
alter table public.wx_portale_chiavi add constraint wx_portale_chiavi_tipo_check check (tipo in ('link','sessione','reset','tentativo'));
create index if not exists wx_portale_chiavi_email_idx on public.wx_portale_chiavi (email, created_at desc);
delete from public.wx_portale_chiavi where tipo = 'link';
update public.wx_clienti set email_portale = '' where email_portale <> '';

-- solo la funzione (service role) legge e scrive queste tabelle
alter table public.wx_portale_utenti enable row level security;
alter table public.wx_portale_codici enable row level security;
alter table public.wx_portale_chiavi enable row level security;
revoke all on public.wx_portale_utenti, public.wx_portale_codici, public.wx_portale_chiavi from anon, authenticated;
