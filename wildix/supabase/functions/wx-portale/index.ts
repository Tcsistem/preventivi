// Supabase Edge Function "wx-portale": area assistenza per i CLIENTI di TC Sistem.
// "Verify JWT" DISATTIVATO: i clienti non hanno utenti Supabase.
// Account propri: nome utente + password (PBKDF2). Alla registrazione il cliente indica la P.IVA della sua azienda
// e un CODICE DI ATTIVAZIONE monouso (7 giorni) che l'ufficio genera dal gestionale: così chi conosce solo la P.IVA non entra.
// Sessione di 90 giorni nell'header x-sessione. Ogni azione vede SOLO i ticket dell'azienda dell'account.
// Azioni cliente: registra, accedi, recupera, reimposta, esci, io, elenco, apri, messaggio
// Azioni ufficio (Bearer JWT di un utente del gestionale): genera_codice, account, stato_account, avvisa
// Segreti: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, WX_BOT_KEY (apre il ticket con wx-assist), SMTP_USER, SMTP_PASS, EMAIL_RISPOSTA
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
const USER_RE = /^[a-z0-9][a-z0-9._-]{2,29}$/;
const ora = () => new Date().toISOString();
const tra = (ms: number) => new Date(Date.now() + ms).toISOString();
// P.IVA / C.F. confrontabili: senza spazi, punti e prefisso IT
const normPiva = (v: unknown) => String(v ?? "").toUpperCase().replace(/[\s.\-]/g, "").replace(/^IT(?=\d{11}$)/, "");
const normCodice = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

async function sha(t: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const b64 = (a: Uint8Array) => btoa(String.fromCharCode(...a)).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" }[c]!));
function casuale(n = 32) { const a = new Uint8Array(n); crypto.getRandomValues(a); return b64(a); }
function codiceNuovo() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", r = new Uint8Array(6); crypto.getRandomValues(r);
  return [...r].map((x) => A[x % A.length]).join("");
}
async function pbkdf2(pw: string, sale: string, it: number) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(sale), iterations: it }, k, 256);
  return b64(new Uint8Array(bits));
}
async function hashPw(pw: string) { const it = 100000, sale = casuale(16); return `pbkdf2-sha256$${it}$${sale}$${await pbkdf2(pw, sale, it)}`; }
async function verificaPw(pw: string, h: string) {
  const [alg, it, sale, val] = String(h || "").split("$");
  if (alg !== "pbkdf2-sha256") return false;
  const x = await pbkdf2(pw, sale, Number(it));
  let d = x.length ^ val.length; for (let i = 0; i < Math.min(x.length, val.length); i++) d |= x.charCodeAt(i) ^ val.charCodeAt(i);
  return d === 0;
}
const pwDebole = (pw: string) => pw.length < 8 ? "La password deve avere almeno 8 caratteri." : !/[A-Za-z]/.test(pw) || !/\d/.test(pw) ? "La password deve contenere lettere e numeri." : "";

// tentativi falliti (registrazione, accesso, recupero): blocco dopo N in 15 minuti
async function troppi(chiave: string, max: number) {
  const { count } = await sb.from("wx_portale_chiavi").select("hash", { count: "exact", head: true })
    .eq("tipo", "tentativo").eq("email", chiave).gte("created_at", tra(-15 * 60e3));
  return (count || 0) >= max;
}
const segnaTentativo = (chiave: string) => sb.from("wx_portale_chiavi").insert({ hash: casuale(), tipo: "tentativo", email: chiave, scade: tra(864e5) });
async function nuovaSessione(u: any) {
  const s = casuale();
  await sb.from("wx_portale_chiavi").insert({ hash: await sha(s), tipo: "sessione", email: u.username, utente_id: u.id, scade: tra(90 * 864e5) });
  await sb.from("wx_portale_utenti").update({ ultimo_accesso: ora() }).eq("id", u.id);
  await sb.from("wx_portale_chiavi").delete().lt("scade", ora());
  return s;
}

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

// storico visibile al cliente: apertura, cambi di stato/data/tecnico, risposte pubbliche e i suoi messaggi
function storicoPubblico(st: any[]) {
  return (st || []).filter((m, i) => i === 0 || m.pubblico || m.tipo === "cambio").map((m, i) => ({
    quando: m.quando, testo: i === 0 && !m.pubblico ? "Richiesta aperta" : String(m.testo || ""),
    da: m.dal_cliente ? "cliente" : m.tipo === "cambio" || (i === 0 && !m.pubblico) ? "stato" : "tcsistem",
  }));
}
const CAMPI = "id, numero, stato, priorita, oggetto, descrizione, indirizzo, tecnico, data_intervento, ora_intervento, cliente_id, cliente, richiedente, created_at, chiuso_at, rapportino, storico";

async function utenteUfficio(req: Request) {
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!jwt) return null;
  const { data: u } = await sb.auth.getUser(jwt);
  const em = String(u?.user?.email || "").toLowerCase();
  if (!em) return null;
  const { data: ut } = await sb.from("wx_utenti").select("email, nome").eq("email", em).eq("attivo", true).maybeSingle();
  return ut;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const b = await req.json().catch(() => ({}));
    const azione = String(b.azione || "");
    const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "?";

    // ================================================================ AZIONI DELL'UFFICIO (gestionale)
    if (["genera_codice", "account", "stato_account", "avvisa"].includes(azione)) {
      const uf = await utenteUfficio(req);
      if (!uf) return json({ errore: "Non autorizzato" }, 401);
      if (azione === "genera_codice") {
        const { data: c } = await sb.from("wx_clienti").select("id, rs, piva").eq("id", String(b.cliente_id)).maybeSingle();
        if (!c) return json({ errore: "Cliente non trovato: salvalo prima." }, 404);
        if (!normPiva(c.piva)) return json({ errore: "Al cliente manca la P.IVA / C.F.: inseriscila e salva, poi genera il codice." }, 400);
        const codice = codiceNuovo(), scade = tra(7 * 864e5);
        const { error } = await sb.from("wx_portale_codici").insert({ hash: await sha(codice), cliente_id: c.id, scade, creato_da: uf.nome || uf.email });
        if (error) throw new Error(error.message);
        return json({ ok: true, codice, scade, piva: c.piva, rs: c.rs, url: PORTALE });
      }
      if (azione === "account") {
        const { data } = await sb.from("wx_portale_utenti").select("id, username, nome, email, attivo, ultimo_accesso, created_at")
          .eq("cliente_id", String(b.cliente_id)).order("created_at");
        const { count } = await sb.from("wx_portale_codici").select("hash", { count: "exact", head: true })
          .eq("cliente_id", String(b.cliente_id)).is("usato_at", null).gte("scade", ora());
        return json({ ok: true, account: data || [], codici_validi: count || 0 });
      }
      if (azione === "stato_account") {
        const { error } = await sb.from("wx_portale_utenti").update({ attivo: !!b.attivo }).eq("id", String(b.id));
        if (error) throw new Error(error.message);
        if (!b.attivo) await sb.from("wx_portale_chiavi").delete().eq("utente_id", String(b.id));
        return json({ ok: true });
      }
      // avvisa: email al cliente per una risposta pubblica (al richiedente del ticket e agli account dell'azienda)
      const { data: t } = await sb.from("wx_ticket").select("numero, email, richiedente, oggetto, cliente_id").eq("id", String(b.ticket_id)).maybeSingle();
      if (!t) return json({ errore: "Ticket non trovato" }, 404);
      const dest = new Set<string>();
      if (EMAIL_RE.test(String(t.email || ""))) dest.add(String(t.email).toLowerCase());
      if (t.cliente_id) {
        const { data: us } = await sb.from("wx_portale_utenti").select("email").eq("cliente_id", t.cliente_id).eq("attivo", true);
        (us || []).forEach((u: any) => EMAIL_RE.test(u.email) && dest.add(u.email.toLowerCase()));
      }
      if (!dest.size) return json({ ok: false, info: "nessuna email del cliente" });
      let inviate = 0, info = "";
      for (const a of [...dest].slice(0, 10)) {
        const r = await inviaEmail(a, `Aggiornamento sulla richiesta ${t.numero} – TC Sistem`, [
          `Gentile ${t.richiedente || "cliente"},`, `c'è un aggiornamento sulla richiesta ${t.numero} (${t.oggetto}):`, pulisci(b.testo, 3000),
          "Può rispondere e seguire lo stato della richiesta dall'area assistenza.", "", "TC Sistem – Assistenza tecnica",
        ], { url: PORTALE, testo: "Apri l'area assistenza" });
        if (r.ok) inviate++; else info = r.info;
      }
      return json({ ok: inviate > 0, inviate, info });
    }

    // ================================================================ REGISTRAZIONE E ACCESSO
    if (azione === "registra") {
      const username = pulisci(b.username, 60).toLowerCase(), pw = String(b.password || ""), email = pulisci(b.email, 200).toLowerCase();
      const nome = pulisci(b.nome, 120), piva = normPiva(b.piva), codice = normCodice(b.codice);
      if (!USER_RE.test(username)) return json({ errore: "Nome utente: da 3 a 30 caratteri, solo lettere minuscole, numeri, punto, trattino." }, 400);
      const deb = pwDebole(pw); if (deb) return json({ errore: deb }, 400);
      if (!EMAIL_RE.test(email)) return json({ errore: "Scriva un indirizzo email valido." }, 400);
      if (!nome) return json({ errore: "Scriva nome e cognome." }, 400);
      if (!piva || codice.length !== 6) return json({ errore: "Servono la P.IVA dell'azienda e il codice di attivazione di 6 caratteri ricevuto da TC Sistem." }, 400);
      if (await troppi("reg:" + ip, 8) || await troppi("reg:" + piva, 8)) return json({ errore: "Troppi tentativi: riprovi tra 15 minuti." }, 429);
      const { data: k } = await sb.from("wx_portale_codici").select("*").eq("hash", await sha(codice)).maybeSingle();
      let cli: any = null;
      if (k && !k.usato_at && new Date(k.scade) > new Date()) cli = (await sb.from("wx_clienti").select("id, rs, piva").eq("id", k.cliente_id).maybeSingle()).data;
      if (!cli || normPiva(cli.piva) !== piva) {
        await segnaTentativo("reg:" + ip); await segnaTentativo("reg:" + piva);
        return json({ errore: "P.IVA e codice di attivazione non corrispondono, oppure il codice è scaduto o già usato. Ci chieda un codice nuovo." }, 400);
      }
      const { data: gia } = await sb.from("wx_portale_utenti").select("id").eq("username", username).maybeSingle();
      if (gia) return json({ errore: "Questo nome utente è già in uso: ne scelga un altro." }, 409);
      const { data: u, error } = await sb.from("wx_portale_utenti").insert({ username, nome, email, pw_hash: await hashPw(pw), cliente_id: cli.id }).select("id, username").single();
      if (error) throw new Error(error.message.includes("duplicate") ? "Questo nome utente è già in uso: ne scelga un altro." : error.message);
      await sb.from("wx_portale_codici").update({ usato_at: ora(), usato_da: u.id }).eq("hash", k.hash).is("usato_at", null);
      return json({ ok: true, sessione: await nuovaSessione(u), azienda: cli.rs });
    }

    if (azione === "accedi") {
      const username = pulisci(b.username, 200).toLowerCase(), pw = String(b.password || "");
      if (await troppi("acc:" + username, 6) || await troppi("acc:" + ip, 20)) return json({ errore: "Troppi tentativi sbagliati: riprovi tra 15 minuti o reimposti la password." }, 429);
      // si può entrare anche scrivendo l'email, se corrisponde a un solo account
      let { data: u } = await sb.from("wx_portale_utenti").select("*").eq("username", username).maybeSingle();
      if (!u && EMAIL_RE.test(username)) {
        const { data: L } = await sb.from("wx_portale_utenti").select("*").ilike("email", username).limit(2);
        if (L && L.length === 1) u = L[0];
      }
      if (!u || !(await verificaPw(pw, u.pw_hash))) {
        await segnaTentativo("acc:" + username); await segnaTentativo("acc:" + ip);
        return json({ errore: "Nome utente o password non corretti." }, 401);
      }
      if (!u.attivo) return json({ errore: "Questo account è stato disattivato. Ci contatti allo 0773 251123." }, 403);
      return json({ ok: true, sessione: await nuovaSessione(u) });
    }

    if (azione === "recupera") {
      const chi = pulisci(b.chi, 200).toLowerCase();
      const risposta = { ok: true, messaggio: "Se l'account esiste, riceverà un'email con il link per scegliere una nuova password." };
      if (!chi) return json({ errore: "Scriva il nome utente o l'email." }, 400);
      if (await troppi("rec:" + chi, 3) || await troppi("rec:" + ip, 10)) return json(risposta);
      await segnaTentativo("rec:" + chi); await segnaTentativo("rec:" + ip);
      const { data: L } = EMAIL_RE.test(chi)
        ? await sb.from("wx_portale_utenti").select("id, username, email, nome, attivo").ilike("email", chi).limit(5)
        : await sb.from("wx_portale_utenti").select("id, username, email, nome, attivo").eq("username", chi).limit(1);
      for (const u of (L || []).filter((x: any) => x.attivo && EMAIL_RE.test(x.email))) {
        const t = casuale();
        await sb.from("wx_portale_chiavi").insert({ hash: await sha(t), tipo: "reset", email: u.username, utente_id: u.id, scade: tra(30 * 60e3) });
        await inviaEmail(u.email, "Nuova password per l'assistenza TC Sistem", [
          `Buongiorno ${u.nome || ""},`, `ha chiesto di reimpostare la password dell'account "${u.username}" nell'area assistenza di TC Sistem.`,
          "Il link vale 30 minuti. Se non è stato lei può ignorare questa email: la password attuale resta valida.", "", "TC Sistem – Assistenza tecnica",
        ], { url: `${PORTALE}#reimposta=${t}`, testo: "Scegli la nuova password" });
      }
      return json(risposta);
    }

    if (azione === "reimposta") {
      const h = await sha(pulisci(b.token, 200)), pw = String(b.password || "");
      const deb = pwDebole(pw); if (deb) return json({ errore: deb }, 400);
      const { data: k } = await sb.from("wx_portale_chiavi").select("*").eq("hash", h).eq("tipo", "reset").maybeSingle();
      if (!k || new Date(k.scade) < new Date()) return json({ errore: "Il link è scaduto o già usato: ne chieda uno nuovo." }, 401);
      const { data: u } = await sb.from("wx_portale_utenti").select("*").eq("id", k.utente_id).maybeSingle();
      if (!u || !u.attivo) return json({ errore: "Account non attivo." }, 403);
      await sb.from("wx_portale_utenti").update({ pw_hash: await hashPw(pw) }).eq("id", u.id);
      await sb.from("wx_portale_chiavi").delete().eq("utente_id", u.id).in("tipo", ["sessione", "reset"]);
      return json({ ok: true, sessione: await nuovaSessione(u), username: u.username });
    }

    // ================================================================ DA QUI SERVE UNA SESSIONE
    const ses = pulisci(req.headers.get("x-sessione") || b.sessione, 200);
    if (!ses) return json({ errore: "Accesso richiesto", accesso: true }, 401);
    const hs = await sha(ses);
    const { data: k } = await sb.from("wx_portale_chiavi").select("*").eq("hash", hs).eq("tipo", "sessione").maybeSingle();
    if (!k || !k.utente_id || new Date(k.scade) < new Date()) return json({ errore: "Sessione scaduta: entri di nuovo.", accesso: true }, 401);
    if (azione === "esci") { await sb.from("wx_portale_chiavi").delete().eq("hash", hs); return json({ ok: true }); }
    const { data: u } = await sb.from("wx_portale_utenti").select("*").eq("id", k.utente_id).maybeSingle();
    if (!u || !u.attivo) return json({ errore: "Account non attivo. Ci contatti allo 0773 251123.", accesso: true }, 403);
    const { data: cli } = await sb.from("wx_clienti").select("id, rs, ind, cap, citta, prov, tel").eq("id", u.cliente_id).maybeSingle();
    if (!cli) return json({ errore: "Azienda non trovata. Ci contatti.", accesso: true }, 403);

    if (azione === "io") {
      return json({ ok: true, username: u.username, nome: u.nome, email: u.email,
        clienti: [{ id: cli.id, rs: cli.rs, indirizzo: [cli.ind, cli.cap, cli.citta, cli.prov].filter(Boolean).join(" "), tel: cli.tel || "" }] });
    }

    if (azione === "elenco") {
      const { data, error } = await sb.from("wx_ticket").select(CAMPI).eq("cliente_id", cli.id).order("created_at", { ascending: false }).limit(300);
      if (error) throw new Error(error.message);
      return json({ ok: true, ticket: (data || []).map((t: any) => ({ ...t, storico: storicoPubblico(t.storico) })) });
    }

    if (azione === "apri") {
      const descrizione = pulisci(b.descrizione);
      if (descrizione.length < 5) return json({ errore: "Descriva il problema." }, 400);
      const r = await fetch(env("SUPABASE_URL") + "/functions/v1/wx-assist", {
        method: "POST", headers: { Authorization: "Bearer " + env("WX_BOT_KEY"), "Content-Type": "application/json" },
        body: JSON.stringify({ azione: "apri_ticket", canale: "area assistenza clienti", cliente_id: cli.id, azienda: cli.rs, email: u.email,
          richiedente: pulisci(b.richiedente, 200) || u.nome, telefono: pulisci(b.telefono, 60), indirizzo: pulisci(b.indirizzo, 300),
          oggetto: pulisci(b.oggetto, 200), descrizione, urgenza: pulisci(b.urgenza, 20) || "normale" }),
      }).then((x) => x.json());
      if (!r.ok) throw new Error(r.errore || "Non è stato possibile aprire la richiesta.");
      return json({ ok: true, numero: r.numero, sms_inviato: r.sms_inviato, email_inviata: r.email_inviata });
    }

    if (azione === "messaggio") {
      const testo = pulisci(b.testo, 3000);
      if (!testo) return json({ errore: "Messaggio vuoto." }, 400);
      const { data: t } = await sb.from("wx_ticket").select("id, stato, storico, cliente_id").eq("id", String(b.ticket_id)).maybeSingle();
      if (!t || t.cliente_id !== cli.id) return json({ errore: "Richiesta non trovata." }, 404);
      if (t.stato === "Chiuso") return json({ errore: "La richiesta è chiusa: ne apra una nuova." }, 400);
      const storico = [...(t.storico || []), { quando: ora(), chi: `cliente (${u.nome || u.username})`, testo, pubblico: true, dal_cliente: true }];
      const upd: Record<string, unknown> = { storico };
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
