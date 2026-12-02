// Supabase Edge Function "wx-portale": portale assistenza per i CLIENTI di TC Sistem.
// "Verify JWT" DISATTIVATO: i clienti non hanno utenti Supabase.
// Accesso: il cliente scrive la sua email -> se è in anagrafica (Email, PEC o "Email portale") riceve un link monouso (30 min)
// -> il link diventa una sessione di 90 giorni (header x-sessione). Ogni azione vede SOLO i ticket dei clienti legati a quell'email.
// Azioni (body JSON, campo "azione"):
//   link {email}            entra {token}           io               elenco            esci
//   apri {cliente_id, richiedente, telefono, indirizzo, oggetto, descrizione, urgenza}
//   messaggio {ticket_id, testo}
//   avvisa {ticket_id, testo}   <- solo dal gestionale (utente dell'ufficio, Bearer JWT): email al cliente per una risposta pubblica
// Segreti usati: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, WX_BOT_KEY (per aprire il ticket con wx-assist), SMTP_USER, SMTP_PASS, EMAIL_RISPOSTA
import { createClient } from "npm:@supabase/supabase-js@2";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

const PORTALE = "https://tcsistem.github.io/preventivi/assistenza/";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sessione",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const env = (k: string) => (Deno.env.get(k) || "").trim();
const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const pulisci = (v: unknown, max = 4000) => String(v ?? "").replace(/\s+\n/g, "\n").trim().slice(0, max);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const EMAIL_RE = /^[^@\s,()<>;"']+@[^@\s,()<>;"']+\.[a-z]{2,}$/i;

async function sha(t: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function casuale() { const a = new Uint8Array(32); crypto.getRandomValues(a); return btoa(String.fromCharCode(...a)).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" }[c]!)); }

async function inviaEmail(a: string, oggetto: string, righe: string[], link?: { url: string; testo: string }) {
  const user = env("SMTP_USER"), pass = env("SMTP_PASS");
  if (!user || !pass) return { ok: false, info: "email non configurata" };
  const client = new SMTPClient({ connection: { hostname: "smtp.gmail.com", port: 465, tls: true, auth: { username: user, password: pass } } });
  try {
    const bottone = link ? `<p style="margin:18px 0"><a href="${esc(link.url)}" style="background:#ef7d00;color:#fff;padding:11px 20px;border-radius:8px;text-decoration:none;font-weight:bold">${esc(link.testo)}</a></p>` : "";
    await client.send({ from: `TC Sistem Assistenza <${user}>`, to: a, replyTo: env("EMAIL_RISPOSTA") || "supporto@tcsistem.it", subject: oggetto,
      content: righe.join("\n") + (link ? `\n\n${link.testo}: ${link.url}` : ""),
      html: `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">${righe.map((r) => r ? `<p style="margin:0 0 10px">${esc(r)}</p>` : "").join("")}${bottone}</div>` });
    return { ok: true, info: "" };
  } catch (e) { return { ok: false, info: (e as Error).message }; }
  finally { try { await client.close(); } catch (_) { /* */ } }
}

// clienti in anagrafica legati a un'email (confronto esatto, dopo un filtro largo)
async function clientiDi(email: string) {
  const e = email.toLowerCase();
  if (!EMAIL_RE.test(e)) return [];
  const { data } = await sb.from("wx_clienti").select("id, rs, ind, cap, citta, prov, tel, email, pec, email_portale")
    .or(`email.ilike.${e},pec.ilike.${e},email_portale.ilike.*${e}*`).limit(20);
  return (data || []).filter((c: any) => [c.email, c.pec, ...String(c.email_portale || "").split(/[,;\s]+/)].some((x) => String(x || "").trim().toLowerCase() === e));
}

// storico visibile al cliente: apertura, cambi di stato/data/tecnico, risposte pubbliche e i suoi messaggi
function storicoPubblico(st: any[]) {
  return (st || []).filter((m, i) => i === 0 || m.pubblico || m.tipo === "cambio").map((m, i) => ({
    quando: m.quando, testo: i === 0 && !m.pubblico ? "Richiesta aperta" : String(m.testo || ""),
    da: m.dal_cliente ? "cliente" : m.tipo === "cambio" || (i === 0 && !m.pubblico) ? "stato" : "tcsistem",
  }));
}
const CAMPI = "id, numero, stato, priorita, oggetto, descrizione, indirizzo, tecnico, data_intervento, ora_intervento, cliente_id, cliente, richiedente, created_at, chiuso_at, rapportino, storico";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const b = await req.json().catch(() => ({}));
    const azione = String(b.azione || "");

    // ---------------------------------------------------------------- 1. richiesta del link di accesso
    if (azione === "link") {
      const email = pulisci(b.email, 200).toLowerCase();
      const risposta = { ok: true, messaggio: "Se l'email è registrata come nostro cliente, tra poco riceverà il link per entrare." };
      if (!EMAIL_RE.test(email)) return json({ errore: "Scriva un indirizzo email valido." }, 400);
      const { count } = await sb.from("wx_portale_chiavi").select("hash", { count: "exact", head: true })
        .eq("email", email).eq("tipo", "link").gte("created_at", new Date(Date.now() - 15 * 60e3).toISOString());
      if ((count || 0) >= 3) return json(risposta);
      const cli = await clientiDi(email);
      if (!cli.length) return json(risposta);
      const token = casuale();
      await sb.from("wx_portale_chiavi").insert({ hash: await sha(token), tipo: "link", email, scade: new Date(Date.now() + 30 * 60e3).toISOString() });
      await sb.from("wx_portale_chiavi").delete().lt("scade", new Date().toISOString());
      const r = await inviaEmail(email, "Accesso all'assistenza TC Sistem", [
        "Buongiorno,", `ecco il link per entrare nell'area assistenza di TC Sistem${cli.length === 1 ? " per " + cli[0].rs : ""}.`,
        "Da lì può aprire nuove richieste di intervento, vedere quelle passate e il loro stato.",
        "Il link vale 30 minuti e si può usare una volta sola; dopo l'accesso il dispositivo resta collegato per 90 giorni.",
        "Se non ha chiesto lei l'accesso può ignorare questa email.", "", "TC Sistem – Assistenza tecnica",
      ], { url: `${PORTALE}#accesso=${token}`, testo: "Entra nell'assistenza" });
      if (!r.ok) return json({ errore: "Al momento non riusciamo a inviare l'email. Ci chiami allo 0773 251123." }, 502);
      return json(risposta);
    }

    // ---------------------------------------------------------------- 2. il link diventa una sessione
    if (azione === "entra") {
      const h = await sha(pulisci(b.token, 200));
      const { data: k } = await sb.from("wx_portale_chiavi").select("*").eq("hash", h).eq("tipo", "link").maybeSingle();
      if (!k || new Date(k.scade) < new Date()) return json({ errore: "Il link è scaduto o è già stato usato: ne chieda uno nuovo." }, 401);
      await sb.from("wx_portale_chiavi").delete().eq("hash", h);
      const s = casuale();
      await sb.from("wx_portale_chiavi").insert({ hash: await sha(s), tipo: "sessione", email: k.email, scade: new Date(Date.now() + 90 * 864e5).toISOString() });
      return json({ ok: true, sessione: s, email: k.email });
    }

    // ---------------------------------------------------------------- dal gestionale: avviso email al cliente
    if (azione === "avvisa") {
      const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: u } = await sb.auth.getUser(jwt);
      const em = String(u?.user?.email || "").toLowerCase();
      const { data: ut } = em ? await sb.from("wx_utenti").select("email").eq("email", em).eq("attivo", true).maybeSingle() : { data: null };
      if (!ut) return json({ errore: "Non autorizzato" }, 401);
      const { data: t } = await sb.from("wx_ticket").select("numero, email, richiedente, oggetto").eq("id", String(b.ticket_id)).maybeSingle();
      if (!t) return json({ errore: "Ticket non trovato" }, 404);
      if (!EMAIL_RE.test(String(t.email || ""))) return json({ ok: false, info: "Il ticket non ha un'email valida" });
      const r = await inviaEmail(t.email, `Aggiornamento sulla richiesta ${t.numero} – TC Sistem`, [
        `Gentile ${t.richiedente || "cliente"},`, `c'è un aggiornamento sulla sua richiesta ${t.numero} (${t.oggetto}):`, pulisci(b.testo, 3000),
        "Può rispondere e seguire lo stato della richiesta dall'area assistenza.", "", "TC Sistem – Assistenza tecnica",
      ], { url: PORTALE, testo: "Apri l'area assistenza" });
      return json({ ok: r.ok, info: r.info });
    }

    // ---------------------------------------------------------------- da qui serve una sessione valida
    const ses = pulisci(req.headers.get("x-sessione") || b.sessione, 200);
    if (!ses) return json({ errore: "Accesso richiesto", accesso: true }, 401);
    const hs = await sha(ses);
    const { data: k } = await sb.from("wx_portale_chiavi").select("*").eq("hash", hs).eq("tipo", "sessione").maybeSingle();
    if (!k || new Date(k.scade) < new Date()) return json({ errore: "Sessione scaduta: entri di nuovo con la sua email.", accesso: true }, 401);
    if (azione === "esci") { await sb.from("wx_portale_chiavi").delete().eq("hash", hs); return json({ ok: true }); }
    const email = k.email as string;
    const clienti = await clientiDi(email);
    if (!clienti.length) return json({ errore: "Questa email non è più abilitata all'assistenza. Ci contatti.", accesso: true }, 403);
    const ids = clienti.map((c: any) => c.id);

    if (azione === "io") {
      return json({ ok: true, email, clienti: clienti.map((c: any) => ({ id: c.id, rs: c.rs, indirizzo: [c.ind, c.cap, c.citta, c.prov].filter(Boolean).join(" "), tel: c.tel || "" })) });
    }

    if (azione === "elenco") {
      const { data, error } = await sb.from("wx_ticket").select(CAMPI).in("cliente_id", ids).order("created_at", { ascending: false }).limit(300);
      if (error) throw new Error(error.message);
      return json({ ok: true, ticket: (data || []).map((t: any) => ({ ...t, storico: storicoPubblico(t.storico) })) });
    }

    if (azione === "apri") {
      const cli = clienti.find((c: any) => c.id === String(b.cliente_id)) || (clienti.length === 1 ? clienti[0] : null);
      if (!cli) return json({ errore: "Scelga per quale azienda è la richiesta." }, 400);
      const descrizione = pulisci(b.descrizione);
      if (descrizione.length < 5) return json({ errore: "Descriva il problema." }, 400);
      const r = await fetch(env("SUPABASE_URL") + "/functions/v1/wx-assist", {
        method: "POST", headers: { Authorization: "Bearer " + env("WX_BOT_KEY"), "Content-Type": "application/json" },
        body: JSON.stringify({ azione: "apri_ticket", canale: "portale clienti", cliente_id: cli.id, azienda: cli.rs, email,
          richiedente: pulisci(b.richiedente, 200), telefono: pulisci(b.telefono, 60), indirizzo: pulisci(b.indirizzo, 300),
          oggetto: pulisci(b.oggetto, 200), descrizione, urgenza: pulisci(b.urgenza, 20) || "normale" }),
      }).then((x) => x.json());
      if (!r.ok) throw new Error(r.errore || "Non è stato possibile aprire la richiesta.");
      return json({ ok: true, numero: r.numero, sms_inviato: r.sms_inviato, email_inviata: r.email_inviata });
    }

    if (azione === "messaggio") {
      const testo = pulisci(b.testo, 3000);
      if (!testo) return json({ errore: "Messaggio vuoto." }, 400);
      const { data: t } = await sb.from("wx_ticket").select("id, stato, storico, cliente_id").eq("id", String(b.ticket_id)).maybeSingle();
      if (!t || !ids.includes(t.cliente_id)) return json({ errore: "Richiesta non trovata." }, 404);
      if (t.stato === "Chiuso") return json({ errore: "La richiesta è chiusa: ne apra una nuova." }, 400);
      const storico = [...(t.storico || []), { quando: new Date().toISOString(), chi: "cliente (" + email + ")", testo, pubblico: true, dal_cliente: true }];
      const upd: Record<string, unknown> = { storico, updated_by: null };
      if (t.stato === "In attesa cliente") upd.stato = "In carico";
      const { error } = await sb.from("wx_ticket").update(upd).eq("id", t.id);
      if (error) throw new Error(error.message);
      return json({ ok: true });
    }

    return json({ errore: "Azione sconosciuta" }, 400);
  } catch (e) {
    return json({ errore: (e as Error).message }, 500);
  }
});
