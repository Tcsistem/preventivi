// Supabase Edge Function "wx-cal": ticket pianificati -> calendario Microsoft 365 (Microsoft Graph, app registrata in Entra).
// "Verify JWT" DISATTIVATO. Chiamate accettate:
//   - dal trigger del database (header x-segreto = wx_segreti.cal_hook): {azione:"sincronizza", ticket} | {azione:"cancella", evento_id}
//   - dal gestionale con l'utente collegato (wx_is_utente): {azione:"test"} | {azione:"sincronizza", ticket}
// Segreti (Supabase > Edge Functions > Secrets):
//   MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET   app registrata con permesso applicazione "Calendars.ReadWrite" (consenso amministratore)
//   MS_CAL_USER   facoltativo, la casella del calendario (default c.tecnico@tcsimpiantisrl.onmicrosoft.com)
import { createClient } from "npm:@supabase/supabase-js@2";

const SITO = "https://tcsistem.github.io/preventivi/wildix/";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const casella = () => Deno.env.get("MS_CAL_USER") || "c.tecnico@tcsimpiantisrl.onmicrosoft.com";

let tok: { v: string; exp: number } | null = null;
async function token() {
  if (tok && tok.exp > Date.now() + 60000) return tok.v;
  const t = Deno.env.get("MS_TENANT_ID"), id = Deno.env.get("MS_CLIENT_ID"), sec = Deno.env.get("MS_CLIENT_SECRET");
  if (!t || !id || !sec) throw new Error("Mancano i segreti MS_TENANT_ID, MS_CLIENT_ID e MS_CLIENT_SECRET nelle Edge Functions di Supabase.");
  const r = await fetch(`https://login.microsoftonline.com/${t}/oauth2/v2.0/token`, { method: "POST",
    body: new URLSearchParams({ client_id: id, client_secret: sec, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }) });
  const d = await r.json();
  if (!r.ok) throw new Error("Accesso a Microsoft non riuscito: " + (d.error_description || d.error || r.status));
  tok = { v: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 };
  return tok.v;
}
async function graph(path: string, init: RequestInit = {}) {
  const r = await fetch("https://graph.microsoft.com/v1.0" + path, { ...init, headers: { Authorization: "Bearer " + await token(), "Content-Type": "application/json", Prefer: 'outlook.timezone="Europe/Rome"', ...(init.headers || {}) } });
  if (r.status === 204) return null;
  const txt = await r.text(); let d: any = null; try { d = txt ? JSON.parse(txt) : null; } catch { d = txt; }
  if (!r.ok) { const e: any = new Error(`Microsoft Graph (${r.status}): ${d?.error?.message || txt}`); e.status = r.status; throw e; }
  return d;
}
const pad = (n: number) => String(n).padStart(2, "0");
function intervallo(data: string, ora: string | null, durata: number) {
  if (!ora) {                       // solo il giorno: appuntamento di tutta la giornata
    const d = new Date(data + "T00:00:00Z"); const f = new Date(d.getTime() + 864e5);
    return { isAllDay: true, start: { dateTime: data + "T00:00:00", timeZone: "Europe/Rome" }, end: { dateTime: f.toISOString().slice(0, 10) + "T00:00:00", timeZone: "Europe/Rome" } };
  }
  const [h, m] = ora.split(":").map(Number); const ini = h * 60 + m, fin = ini + Math.max(15, durata || 60);
  const giorno = new Date(data + "T00:00:00Z"); const fg = new Date(giorno.getTime() + Math.floor(fin / 1440) * 864e5).toISOString().slice(0, 10);
  return { isAllDay: false, start: { dateTime: `${data}T${pad(h)}:${pad(m)}:00`, timeZone: "Europe/Rome" },
    end: { dateTime: `${fg}T${pad(Math.floor((fin % 1440) / 60))}:${pad(fin % 60)}:00`, timeZone: "Europe/Rome" } };
}
function evento(t: any) {
  const pre = t.stato === "Chiuso" ? "✔ " : t.priorita === "Urgente" ? "🔴 " : "";
  const righe = [
    ["Ticket", t.numero], ["Cliente", t.cliente], ["Referente", [t.richiedente, t.telefono].filter(Boolean).join(" – ")], ["Email", t.email],
    ["Tecnico", t.tecnico], ["Priorità", t.priorita], ["Stato", t.stato],
  ].filter((r) => r[1]).map((r) => `<b>${esc(r[0])}:</b> ${esc(r[1])}`).join("<br>");
  return {
    subject: `${pre}${t.numero} · ${t.cliente || "Cliente"}${t.oggetto ? " – " + t.oggetto : ""}${t.tecnico ? " (" + t.tecnico + ")" : ""}`.slice(0, 250),
    body: { contentType: "HTML", content: `${righe}<br><br>${esc(t.descrizione).replace(/\n/g, "<br>")}<br><br><a href="${SITO}#ticket=${t.id}">Apri il ticket nel gestionale</a>` },
    location: { displayName: t.indirizzo || "" }, categories: ["Assistenza TC Sistem"], showAs: "busy",
    ...intervallo(String(t.data_intervento), t.ora_intervento ? String(t.ora_intervento).slice(0, 5) : null, t.durata_min),
  };
}
async function sincronizza(id: string) {
  const { data: t } = await admin.from("wx_ticket").select("*").eq("id", id).maybeSingle();
  if (!t) return { ok: true, nulla: true };
  const u = encodeURIComponent(casella());
  try {
    if (!t.data_intervento) {          // data tolta: tolgo l'appuntamento
      if (t.evento_id) { try { await graph(`/users/${u}/events/${t.evento_id}`, { method: "DELETE" }); } catch (e: any) { if (e.status !== 404) throw e; } }
      await admin.from("wx_ticket").update({ evento_id: null, evento_stato: "" }).eq("id", id);
      return { ok: true, cancellato: true };
    }
    let ev: any = null;
    if (t.evento_id) { try { ev = await graph(`/users/${u}/events/${t.evento_id}`, { method: "PATCH", body: JSON.stringify(evento(t)) }); } catch (e: any) { if (e.status !== 404) throw e; } }
    if (!ev) ev = await graph(`/users/${u}/events`, { method: "POST", body: JSON.stringify(evento(t)) });
    await admin.from("wx_ticket").update({ evento_id: ev.id, evento_stato: "ok " + new Date().toISOString() }).eq("id", id);
    return { ok: true, evento_id: ev.id, link: ev.webLink || "" };
  } catch (e) {
    await admin.from("wx_ticket").update({ evento_stato: "errore: " + (e as Error).message.slice(0, 300) }).eq("id", id);
    throw e;
  }
}

// orari liberi nel calendario: giorni feriali 9-13 e 14-18, a partire da domani
const GIORNI = ["domenica","lunedì","martedì","mercoledì","giovedì","venerdì","sabato"];
const MESI = ["gennaio","febbraio","marzo","aprile","maggio","giugno","luglio","agosto","settembre","ottobre","novembre","dicembre"];
function oraRoma(d = new Date()) { // data e minuti del giorno nell'ora di Roma
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
  return { data: `${p.year}-${p.month}-${p.day}`, min: (+p.hour % 24) * 60 + +p.minute };
}
async function liberi(giorni = 5, durata = 60, fascia = "", giorno = "", oraRich = "") {
  const u = encodeURIComponent(casella()), oggi = oraRoma().data;
  let dd: string[] = [];
  if (/^\d{4}-\d{2}-\d{2}$/.test(giorno)) {           // giorno chiesto dal cliente
    const w = new Date(giorno + "T12:00:00Z").getUTCDay();
    if (giorno <= oggi || w === 0 || w === 6) return { liberi: [], richiesto: { libero: false, motivo: giorno <= oggi ? "giorno passato o oggi" : "sabato o domenica" } };
    dd = [giorno];
  } else {
    let g = new Date(oggi + "T12:00:00Z");
    while (dd.length < Math.min(10, Math.max(1, giorni))) { g = new Date(g.getTime() + 864e5); const w = g.getUTCDay(); if (w !== 0 && w !== 6) dd.push(g.toISOString().slice(0, 10)); }
  }
  const ev = await graph(`/users/${u}/calendarView?startDateTime=${dd[0]}T00:00:00&endDateTime=${dd[dd.length - 1]}T23:59:59&$select=start,end,showAs,isAllDay&$top=200`,
    { headers: { Prefer: 'outlook.timezone="Europe/Rome"' } });
  const occ: Record<string, [number, number][]> = {};
  for (const e of ev?.value || []) {
    if (e.showAs === "free") continue;
    const s = String(e.start.dateTime), f = String(e.end.dateTime);
    for (const d of dd) {
      if (s.slice(0, 10) > d || f.slice(0, 10) < d) continue;
      const a = s.slice(0, 10) < d ? 0 : +s.slice(11, 13) * 60 + +s.slice(14, 16);
      const b = f.slice(0, 10) > d ? 1440 : +f.slice(11, 13) * 60 + +f.slice(14, 16);
      (occ[d] ||= []).push([a, b]);
    }
  }
  const occupato = (d: string, t: number) => (occ[d] || []).some(([a, b]) => t < b && t + durata > a);
  const voce = (d: string, t: number) => { const dt = new Date(d + "T12:00:00Z"); const ora = `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
    return { data: d, ora, testo: `${GIORNI[dt.getUTCDay()]} ${dt.getUTCDate()} ${MESI[dt.getUTCMonth()]} alle ${ora.replace(/^0/, "")}` }; };
  const fasce = fascia === "mattina" ? [[540, 780]] : fascia === "pomeriggio" ? [[840, 1080]] : [[540, 780], [840, 1080]];
  const passo = dd.length === 1 ? 30 : 60, perFascia = dd.length === 1 ? 4 : 2;
  const out: any[] = [];
  for (const d of dd) for (const [fa, fb] of fasce) {
    let n = 0;
    for (let t = fa; t + durata <= fb && n < perFascia; t += passo) { if (!occupato(d, t)) { out.push(voce(d, t)); n++; } }
  }
  let richiesto: any = null;
  if (dd.length === 1 && /^\d{1,2}:\d{2}$/.test(oraRich)) {
    const [h, m] = oraRich.split(":").map(Number), t = h * 60 + m;
    const inOrario = (t >= 540 && t + durata <= 780) || (t >= 840 && t + durata <= 1080);
    richiesto = { ...voce(dd[0], t), libero: inOrario && !occupato(dd[0], t), motivo: !inOrario ? "fuori dall'orario di lavoro (9-13, 14-18)" : occupato(dd[0], t) ? "orario già occupato" : "" };
  }
  return { liberi: out, richiesto };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const b = await req.json().catch(() => ({}));
    const hook = (await admin.from("wx_segreti").select("valore").eq("chiave", "cal_hook").maybeSingle()).data?.valore;
    let ammesso = !!hook && req.headers.get("x-segreto") === hook;
    if (!ammesso) {                    // chiamata dal gestionale: utente collegato e abilitato
      const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
      const ok = await sb.rpc("wx_is_utente"); ammesso = !ok.error && !!ok.data;
      if (!ammesso) return json({ errore: "Non autorizzato" }, 401);
      if (b.azione === "cancella") return json({ errore: "Non consentito" }, 403);
    }
    if (b.azione === "test") {
      const u = encodeURIComponent(casella());
      const cal = await graph(`/users/${u}/calendar?$select=name,owner`);
      return json({ ok: true, calendario: cal?.name || "", casella: casella() });
    }
    if (b.azione === "sincronizza") return json(await sincronizza(String(b.ticket)));
    if (b.azione === "liberi") return json({ ok: true, ...(await liberi(+b.giorni || 5, +b.durata || 60, String(b.fascia || ""), String(b.data || ""), String(b.ora || ""))) });
    if (b.azione === "cancella" && b.evento_id) {
      try { await graph(`/users/${encodeURIComponent(casella())}/events/${b.evento_id}`, { method: "DELETE" }); } catch (e: any) { if (e.status !== 404) throw e; }
      return json({ ok: true });
    }
    return json({ errore: "azione sconosciuta" }, 400);
  } catch (e) {
    return json({ errore: (e as Error).message }, 500);
  }
});
