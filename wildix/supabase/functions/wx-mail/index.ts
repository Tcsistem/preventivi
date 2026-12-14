// Supabase Edge Function "wx-mail": legge la casella di assistenza (supporto@tcsistem.it, Microsoft 365) e
// trasforma le email di assistenza in ticket di Fred (stessa tabella wx_ticket, canale "email").
// "Verify JWT" DISATTIVATO. Chiamate accettate:
//   - dal pianificatore del database (pg_cron, header x-segreto = wx_segreti.mail_hook): {azione:"controlla"}
//   - dal gestionale con l'utente collegato (wx_is_utente): {azione:"test"} | {azione:"controlla"}
// Cosa fa con ogni email nuova della Posta in arrivo (in sola lettura: non segna come letta, non sposta, non cancella):
//   - risposte automatiche, newsletter, mailing list, notifiche "no-reply", mail di sistema  -> scartata
//   - oggetto con il numero di un ticket esistente (es. "Re: T012-26")                       -> messaggio aggiunto al ticket
//   - altrimenti                                                                             -> nuovo ticket (via wx-assist)
//   Con ANTHROPIC_API_KEY impostato decide l'AI (è davvero una richiesta di assistenza? urgenza, oggetto, azienda, telefono);
//   senza, ogni email non scartata dai filtri diventa un ticket.
// Ogni email vista finisce in wx_mail_log (niente doppioni, e si vede cosa è stato scartato e perché).
// Segreti (Supabase > Edge Functions > Secrets):
//   MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET   la stessa app Entra del calendario, con in più il permesso
//                                                  applicazione "Mail.Read" (consenso amministratore)
//   MS_MAIL_TENANT_ID, MS_MAIL_CLIENT_ID, MS_MAIL_CLIENT_SECRET   facoltativi: app diversa se la casella è in un altro tenant
//   MS_MAIL_USER     facoltativo, la casella da leggere (default supporto@tcsistem.it)
//   WX_BOT_KEY       per aprire i ticket con wx-assist
//   ANTHROPIC_API_KEY facoltativo, per far decidere all'AI quali email diventano ticket
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const env = (k: string) => (Deno.env.get(k) || "").trim();
const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const casella = () => (env("MS_MAIL_USER") || "supporto@tcsistem.it").toLowerCase();
const TICKET_RE = /\bT\d{3,}-\d{2}\b/i;

let tok: { v: string; exp: number } | null = null;
async function token() {
  if (tok && tok.exp > Date.now() + 60000) return tok.v;
  const t = env("MS_MAIL_TENANT_ID") || env("MS_TENANT_ID"), id = env("MS_MAIL_CLIENT_ID") || env("MS_CLIENT_ID"), sec = env("MS_MAIL_CLIENT_SECRET") || env("MS_CLIENT_SECRET");
  if (!t || !id || !sec) throw new Error("Mancano i segreti dell'app Microsoft (MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET).");
  const r = await fetch(`https://login.microsoftonline.com/${t}/oauth2/v2.0/token`, { method: "POST",
    body: new URLSearchParams({ client_id: id, client_secret: sec, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }) });
  const d = await r.json();
  if (!r.ok) throw new Error("Accesso a Microsoft non riuscito: " + (d.error_description || d.error || r.status));
  tok = { v: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 };
  return tok.v;
}
async function graph(path: string) {
  const r = await fetch("https://graph.microsoft.com/v1.0" + path, { headers: { Authorization: "Bearer " + await token(), Prefer: 'outlook.body-content-type="text", outlook.timezone="Europe/Rome"' } });
  const txt = await r.text(); let d: any = null; try { d = txt ? JSON.parse(txt) : null; } catch { d = txt; }
  if (!r.ok) {
    const m = d?.error?.message || txt;
    if (r.status === 403) throw new Error(`Microsoft nega l'accesso alla casella ${casella()}: aggiungi all'app il permesso applicazione "Mail.Read" e concedi il consenso amministratore (${m})`);
    throw new Error(`Microsoft Graph (${r.status}): ${m}`);
  }
  return d;
}

const intest = (m: any, nome: string) => (m.internetMessageHeaders || []).find((h: any) => String(h.name).toLowerCase() === nome)?.value || "";
function scarta(m: any): string {
  const da = String(m.from?.emailAddress?.address || "").toLowerCase();
  const ogg = String(m.subject || "");
  if (!da) return "mittente mancante";
  if (da === casella()) return "inviata dalla casella stessa";
  if (env("SMTP_USER") && da === env("SMTP_USER").toLowerCase()) return "email automatica del gestionale";
  if (/^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce|notifiche?|notifications?|newsletter|news|marketing|info@.*mailchimp)/i.test(da)) return "mittente automatico";
  const auto = intest(m, "auto-submitted").toLowerCase();
  if (auto && auto !== "no") return "risposta automatica";
  if (/^(bulk|list|junk)$/i.test(intest(m, "precedence").trim())) return "invio massivo";
  if (intest(m, "list-unsubscribe") || intest(m, "list-id")) return "newsletter / mailing list";
  if (/^(risposta automatica|automatic reply|auto(matic)?[- ]?reply|out of office|fuori sede|assente|undeliver|non recapitabil|mail delivery|delivery status|consegna non riuscita|recapito non riuscito)/i.test(ogg.replace(/^(re|r|fw|fwd|i)\s*:\s*/i, ""))) return "risposta automatica";
  return "";
}
// testo della risposta senza la parte citata del messaggio precedente
function soloRisposta(t: string) {
  const righe = String(t || "").replace(/\r/g, "").split("\n"); const out: string[] = [];
  for (const r of righe) {
    if (/^\s*(-{2,}\s*(original|messaggio originale)|_{8,}|>|(Da|From)\s*:|Il .{3,80} ha scritto|On .{3,80} wrote|Inviato da|Sent from)/i.test(r)) break;
    out.push(r);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
const telefonoIn = (t: string) => (String(t).match(/(?:\+39[\s.]?)?(?:3\d{2}|0\d{1,3})[\s./-]?\d{3,4}[\s./-]?\d{3,4}/) || [""])[0].replace(/[^\d+]/g, "");

async function chiediAi(m: any, testo: string) {
  const key = env("ANTHROPIC_API_KEY"); if (!key) return null;
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: env("ANTHROPIC_MODEL") || "claude-haiku-5-5", max_tokens: 400,
        system: "Sei lo smistamento delle email della casella di assistenza tecnica di TC Sistem (impianti elettrici, centralini Wildix, reti, videosorveglianza). Rispondi SOLO con un JSON: {\"ticket\":true|false,\"motivo\":\"...\",\"urgenza\":\"bassa|normale|alta|urgente\",\"oggetto\":\"max 80 caratteri\",\"azienda\":\"\",\"richiedente\":\"\",\"telefono\":\"\"}. ticket=true se è una richiesta di assistenza, un guasto, un problema o una richiesta di intervento di un cliente; false per pubblicità, offerte commerciali di fornitori, fatture, solleciti di pagamento, spam, conferme d'ordine, comunicazioni senza richieste. urgenza=urgente solo se l'attività è ferma.",
        messages: [{ role: "user", content: `Da: ${m.from?.emailAddress?.name || ""} <${m.from?.emailAddress?.address || ""}>\nOggetto: ${m.subject || ""}\n\n${testo.slice(0, 6000)}` }] }) });
    const d = await r.json();
    const t = (d.content || []).map((c: any) => c.text || "").join("");
    return JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1));
  } catch (_) { return null; }   // AI non disponibile: si procede con le regole
}

async function apriTicket(corpo: Record<string, unknown>) {
  const r = await fetch(env("SUPABASE_URL") + "/functions/v1/wx-assist", { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + env("WX_BOT_KEY") }, body: JSON.stringify({ azione: "apri_ticket", canale: "email", ...corpo }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.ok) throw new Error("Apertura ticket non riuscita: " + (d.errore || r.status));
  return d;
}

async function controlla() {
  const st = await admin.from("wx_segreti").select("valore").eq("chiave", "mail_da").maybeSingle();
  // al primo avvio si guardano solo le ultime 24 ore, per non trasformare in ticket tutta la posta vecchia
  const da = st.data?.valore || new Date(Date.now() - 864e5).toISOString();
  const sel = "id,internetMessageId,subject,from,receivedDateTime,body,hasAttachments,internetMessageHeaders";
  const d = await graph(`/users/${encodeURIComponent(casella())}/mailFolders/inbox/messages?$filter=receivedDateTime ge ${da}&$orderby=receivedDateTime asc&$top=30&$select=${sel}`);
  const lista: any[] = d?.value || [];
  const esiti: any[] = []; let ultimo = da;
  for (const m of lista) {
    const prima = ultimo;
    ultimo = m.receivedDateTime > ultimo ? m.receivedDateTime : ultimo;
    const mid = String(m.internetMessageId || m.id);
    if ((await admin.from("wx_mail_log").select("message_id").eq("message_id", mid).maybeSingle()).data) continue;
    const mitt = String(m.from?.emailAddress?.address || "").toLowerCase(), nome = String(m.from?.emailAddress?.name || "");
    const oggetto = String(m.subject || "(senza oggetto)").slice(0, 250);
    const tutto = String(m.body?.content || "").replace(/\r/g, "").trim();
    const log = (esito: string, ticket = "", dettaglio = "") => admin.from("wx_mail_log").insert({ message_id: mid, ricevuta: m.receivedDateTime, mittente: mitt, nome, oggetto, esito, ticket, dettaglio: dettaglio.slice(0, 500) });
    try {
      const no = scarta(m);
      if (no) { await log("scartata", "", no); esiti.push({ oggetto, esito: "scartata", motivo: no }); continue; }
      // risposta su un ticket già aperto
      const num = (oggetto.match(TICKET_RE) || [""])[0].toUpperCase();
      if (num) {
        const { data: t } = await admin.from("wx_ticket").select("id, storico, stato").eq("numero", num).maybeSingle();
        if (t) {
          const testo = soloRisposta(tutto) || tutto.slice(0, 1500);
          const storico = [...(t.storico || []), { quando: new Date().toISOString(), chi: `email ${nome || mitt}`, testo: testo.slice(0, 3000) + (m.hasAttachments ? "\n(📎 con allegati: vedi l'email in " + casella() + ")" : "") }];
          await admin.from("wx_ticket").update({ storico, ...(t.stato === "In attesa cliente" ? { stato: "In carico" } : {}) }).eq("id", t.id);
          await log("messaggio", num); esiti.push({ oggetto, esito: "messaggio", ticket: num }); continue;
        }
      }
      const testo = soloRisposta(tutto) || tutto;
      const ai = await chiediAi(m, testo);
      if (ai && ai.ticket === false) { await log("scartata", "", "AI: " + (ai.motivo || "non è una richiesta di assistenza")); esiti.push({ oggetto, esito: "scartata", motivo: "AI: " + (ai.motivo || "") }); continue; }
      const r = await apriTicket({
        email_message_id: mid, email: mitt, richiedente: ai?.richiedente || nome, azienda: ai?.azienda || "",
        telefono: ai?.telefono || telefonoIn(testo), urgenza: ai?.urgenza || (/urgent|ferm[oi]|bloccat|non funziona più niente/i.test(oggetto + " " + testo) ? "alta" : "normale"),
        oggetto: ai?.oggetto || oggetto.replace(/^((re|r|fw|fwd|i)\s*:\s*)+/i, ""),
        descrizione: `Email da ${nome ? nome + " " : ""}<${mitt}> del ${new Date(m.receivedDateTime).toLocaleString("it-IT", { timeZone: "Europe/Rome" })}\nOggetto: ${oggetto}\n\n${testo.slice(0, 3500)}${m.hasAttachments ? "\n\n(📎 con allegati: vedi l'email in " + casella() + ")" : ""}`,
      });
      await log(r.gia_presente ? "già presente" : "ticket", r.numero); esiti.push({ oggetto, esito: "ticket", ticket: r.numero });
    } catch (e) {
      esiti.push({ oggetto, esito: "errore", motivo: (e as Error).message });   // non registrata: si riprova al giro dopo
      ultimo = prima; break;
    }
  }
  await admin.from("wx_segreti").upsert({ chiave: "mail_da", valore: ultimo });
  return { ok: true, casella: casella(), lette: lista.length, esiti };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const b = await req.json().catch(() => ({}));
    const hook = (await admin.from("wx_segreti").select("valore").eq("chiave", "mail_hook").maybeSingle()).data?.valore;
    let ammesso = !!hook && req.headers.get("x-segreto") === hook;
    if (!ammesso) {
      const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
      const ok = await sb.rpc("wx_is_utente"); ammesso = !ok.error && !!ok.data;
      if (!ammesso) return json({ errore: "Non autorizzato" }, 401);
    }
    if (b.azione === "test") {
      const f = await graph(`/users/${encodeURIComponent(casella())}/mailFolders/inbox?$select=displayName,totalItemCount,unreadItemCount`);
      return json({ ok: true, casella: casella(), cartella: f.displayName, totali: f.totalItemCount, non_lette: f.unreadItemCount, ai: !!env("ANTHROPIC_API_KEY") });
    }
    if (b.azione === "controlla") return json(await controlla());
    return json({ errore: "azione sconosciuta: usa test o controlla" }, 400);
  } catch (e) {
    return json({ errore: (e as Error).message }, 500);
  }
});
