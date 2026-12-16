-- ======================================================================
-- Gestionale TC Sistem – rapportini dettati all'assistente (x-bees / telefono)
-- L'assistente Wilma chiama la funzione rap-bot, che salva qui una BOZZA già compilata.
-- Il tecnico la trova nell'app rapportini (scheda Ticket → "Rapportini preparati"),
-- la apre, controlla, fa firmare e invia come sempre.
-- Da eseguire dopo ticket-tecnici.sql. Si può rieseguire.
-- ======================================================================
create table if not exists public.rap_bozze (
  id         uuid primary key default gen_random_uuid(),
  tecnico    text not null,                    -- nome come in "operai", maiuscolo
  dati       jsonb not null,                   -- campi del rapportino (cliente, data, operai, materiali, …)
  riepilogo  text not null default '',
  canale     text not null default 'chat',     -- chat, telefono
  preso_at   timestamptz,                      -- aperta nell'app dal tecnico
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists rap_bozze_tec_idx on public.rap_bozze (tecnico, created_at desc);
alter table public.rap_bozze enable row level security;
revoke all on public.rap_bozze from anon, authenticated;
drop policy if exists rap_bozze_sel on public.rap_bozze;
create policy rap_bozze_sel on public.rap_bozze for select to authenticated using (public.wx_is_utente());
grant select on public.rap_bozze to authenticated;

-- app tecnici: bozze non ancora aperte + quelle aperte nelle ultime 48 ore (per riaprirle se serve)
create or replace function public.rap_bozze_lista(pin text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.rap_pin_ok(pin) then raise exception 'PIN non valido'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', b.id, 'tecnico', b.tecnico, 'dati', b.dati, 'riepilogo', b.riepilogo,
      'canale', b.canale, 'preso_at', b.preso_at, 'created_at', b.created_at) order by (b.preso_at is not null), b.created_at desc)
    from public.rap_bozze b
    where b.preso_at is null or b.preso_at > now() - interval '48 hours'), '[]'::jsonb);
end $$;

create or replace function public.rap_bozza_presa(pin text, bozza uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not public.rap_pin_ok(pin) then raise exception 'PIN non valido'; end if;
  update public.rap_bozze set preso_at = coalesce(preso_at, now()) where id = bozza;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.rap_bozza_elimina(pin text, bozza uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not public.rap_pin_ok(pin) then raise exception 'PIN non valido'; end if;
  delete from public.rap_bozze where id = bozza;
  return jsonb_build_object('ok', true);
end $$;

grant execute on function public.rap_bozze_lista(text), public.rap_bozza_presa(text, uuid), public.rap_bozza_elimina(text, uuid) to anon, authenticated;
