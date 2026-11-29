// Supabase Edge Function "wx-assist": strumenti per l'assistenza (ticket / richieste di intervento).
// Usata dagli agenti AI Wildix (chat clienti, WhatsApp, chat interna) e dalla lettura delle email.
// "Verify JWT" DISATTIVATO: ci si autentica con la stessa chiave del bot offerte (segreto WX_BOT_KEY, Bearer).
// Ai clienti non vengono mai restituiti dati di altri clienti: il cliente viene riconosciuto solo lato server.
//
// Azioni (body JSON):
//   {"azione":"apri_ticket","canale":"chat cliente|whatsapp|chat interna|email","azienda":"","richiedente":"","telefono":"","email":"",
//    "indirizzo":"","oggetto":"","descrizione":"","urgenza":"bassa|normale|alta|urgente","cliente_id":"","email_message_id":""}
//   {"azione":"stato_ticket","numero":"T001-26"}
//   {"azione":"aggiungi_nota","numero":"T001-26","testo":"...","chi":"..."}
import { createClient } from "npm:@supabase/supabase-js@2";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

const SITO = "https://tcsistem.github.io/preventivi/wildix/";
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const PRIO: Record<string, string> = { bassa: "Bassa", normale: "Normale", alta: "Alta", urgente: "Urgente" };
const pulisci = (v: unknown, max = 4000) => String(v ?? "").replace(/\{\{[^}]*\}\}/g, "").trim().slice(0, max);
const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\b(s\.?r\.?l\.?s?|s\.?p\.?a\.?|s\.?n\.?c\.?|s\.?a\.?s\.?|spa|srl|snc|sas)\b/g, "").replace(/[^a-z0-9]/g, "");
// somiglianza 0..1 tra due nomi già compattati: uguali = 1, uno contiene l'altro = 0.95/0.85, altrimenti distanza di Levenshtein
function somiglianza(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const [corto, lungo] = a.length <= b.length ? [a, b] : [b, a];
  if (corto.length >= 4 && lungo.startsWith(corto)) return 0.95;
  if (corto.length >= 4 && lungo.includes(corto)) return 0.85;
  if (Math.abs(a.length - b.length) > Math.max(a.length, b.length) * 0.5) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length);
}

// ------------------------------------------------------------------ SMS di conferma al cliente (CLASSOUND)
// Due modi, scelti dai segreti presenti nelle Edge Functions:
//  A) API del centralino: SMS_PBX_APIKEY (Company API Key wsk-v1-..., scope callcontrol:*, con l'interno che invia) oppure SMS_PBX_USER + SMS_PBX_PASS (utente con numero CLASSOUND come Office number), SMS_PBX_HOST (default tcsistem.wildixin.com)
//  B) CLASSOUND sms-outbound: SMS_CLASSOUND_SERIAL + SMS_CLASSOUND_TOKEN (pbx:token del centralino), SMS_MITTENTE (sender ID registrato)
// SMS_ATTIVO = "no" lo spegne. Solo cellulari: i numeri fissi vengono saltati.
function cellulare(t: string): string {
  let n = t.replace(/[^\d+]/g, "");
  if (n.startsWith("00")) n = "+" + n.slice(2);
  if (/^3\d{8,9}$/.test(n)) n = "+39" + n;
  if (/^39 ?3\d{8,9}$/.test(n)) n = "+" + n;
  return /^\+393\d{8,9}$/.test(n) ? n : (/^\+(?!39)\d{8,15}$/.test(n) ? n : "");
}
const GIORNI = ["domenica", "lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato"];
async function inviaSms(numero: string, testo: string): Promise<{ ok: boolean; info: string }> {
  const env = (k: string) => (Deno.env.get(k) || "").trim();
  if (env("SMS_ATTIVO").toLowerCase() === "no") return { ok: false, info: "SMS disattivati" };
  const ctl = AbortSignal.timeout(10000);
  try {
    if (env("SMS_PBX_APIKEY") || (env("SMS_PBX_USER") && env("SMS_PBX_PASS"))) {
      const host = env("SMS_PBX_HOST") || "tcsistem.wildixin.com";
      const aut = env("SMS_PBX_APIKEY") ? "Bearer " + env("SMS_PBX_APIKEY") : "Basic " + btoa(env("SMS_PBX_USER") + ":" + env("SMS_PBX_PASS"));
      const r = await fetch(`https://${host}/api/v1/originate/sms/`, { method: "POST", signal: ctl,
        headers: { Authorization: aut, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ number: numero, message: testo }) });
      const t = await r.text();
      return { ok: r.ok && !/"type"\s*:\s*"error"/i.test(t), info: `centralino ${r.status} ${t.slice(0, 200)}` };
    }
    if (env("SMS_CLASSOUND_SERIAL") && env("SMS_CLASSOUND_TOKEN")) {
      const r = await fetch("https://sms-outbound.wildix.com/send/", { method: "POST", signal: ctl,
        headers: { Authorization: "Basic " + btoa(env("SMS_CLASSOUND_SERIAL") + ":" + env("SMS_CLASSOUND_TOKEN")), "Content-Type": "application/json" },
        body: JSON.stringify({ serial: env("SMS_CLASSOUND_SERIAL"), to: numero, from: env("SMS_MITTENTE") || "TCSistem", message: testo, license: "premium" }) });
      const t = await r.text();
      return { ok: r.ok, info: `classound ${r.status} ${t.slice(0, 200)}` };
    }
    return { ok: false, info: "SMS non configurati" };
  } catch (e) {
    return { ok: false, info: "errore invio SMS: " + (e as Error).message };
  }
}

// ------------------------------------------------------------------ email di conferma al cliente (stesso Gmail SMTP dei rapportini: SMTP_USER / SMTP_PASS)
const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
async function inviaEmail(a: string, oggetto: string, righe: string[]): Promise<{ ok: boolean; info: string }> {
  const user = (Deno.env.get("SMTP_USER") || "").trim(), pass = (Deno.env.get("SMTP_PASS") || "").trim();
  if (!user || !pass) return { ok: false, info: "email non configurata" };
  if ((Deno.env.get("EMAIL_CONFERMA") || "").toLowerCase() === "no") return { ok: false, info: "email disattivate" };
  const client = new SMTPClient({ connection: { hostname: "smtp.gmail.com", port: 465, tls: true, auth: { username: user, password: pass } } });
  try {
    await client.send({ from: `TC Sistem Assistenza <${user}>`, to: a, replyTo: (Deno.env.get("EMAIL_RISPOSTA") || "supporto@tcsistem.it").trim(), subject: oggetto, content: righe.join("\n"),
      html: `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">${righe.map((r) => r ? `<p style="margin:0 0 10px">${esc(r)}</p>` : "").join("")}</div>` });
    return { ok: true, info: "" };
  } catch (e) {
    return { ok: false, info: (e as Error).message };
  } finally {
    try { await client.close(); } catch (_) { /* */ }
  }
}

Deno.serve(async (req) => {
  try {
    const key = Deno.env.get("WX_BOT_KEY");
    const auth = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!key || auth !== key) return json({ errore: "Non autorizzato" }, 401);
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const b = await req.json().catch(() => ({}));
    const azione = String(b.azione || "");

    // ------------------------------------------------------------------ orari liberi (dal calendario condiviso)
    if (azione === "disponibilita") {
      const hook = (await sb.from("wx_segreti").select("valore").eq("chiave", "cal_hook").maybeSingle()).data?.valore || "";
      const pref = pulisci(b.preferenza, 40).toLowerCase();
      const r = await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/wx-cal", { method: "POST",
        headers: { "Content-Type": "application/json", "x-segreto": hook },
        body: JSON.stringify({ azione: "liberi", giorni: 5, durata: 60, fascia: /matt/.test(pref) ? "mattina" : /pom/.test(pref) ? "pomeriggio" : "",
          data: /^\d{4}-\d{2}-\d{2}$/.test(pulisci(b.data, 10)) ? pulisci(b.data, 10) : "", ora: /^\d{1,2}:\d{2}$/.test(pulisci(b.ora, 5)) ? pulisci(b.ora, 5) : "" }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) return json({ ok: false, messaggio: "Il calendario non è raggiungibile ora: apri il ticket senza data, l'ufficio richiamerà per fissare l'appuntamento." });
      const rq = d.richiesto;
      return json({ ok: true,
        orario_richiesto: rq ? { data_intervento: rq.data, ora_intervento: rq.ora, descrizione: rq.testo, libero: !!rq.libero, motivo: rq.motivo || "" } : null,
        orari: (d.liberi || []).slice(0, 10).map((x: any) => ({ data_intervento: x.data, ora_intervento: x.ora, descrizione: x.testo })),
        nota: rq ? (rq.libero ? "L'orario chiesto dal cliente è libero: puoi fissarlo passando data_intervento e ora_intervento ad apri_ticket."
                              : "L'orario chiesto non è disponibile (" + (rq.motivo || "") + "): proponi gli orari liberi di quel giorno o chiedi un altro giorno.")
                 : "Proponi al cliente 3 o 4 di questi orari, sia di mattina sia di pomeriggio. Quando ne sceglie uno passa data_intervento e ora_intervento ad apri_ticket." });
    }

    // ------------------------------------------------------------------ apri ticket
    if (azione === "apri_ticket") {
      const descrizione = pulisci(b.descrizione);
      if (!descrizione) return json({ errore: "Manca la descrizione del problema." }, 400);
      const msgId = pulisci(b.email_message_id, 500);
      if (msgId) {
        const { data: gia } = await sb.from("wx_ticket").select("id, numero").eq("email_message_id", msgId).maybeSingle();
        if (gia) return json({ ok: true, gia_presente: true, numero: gia.numero, messaggio_ufficio: "", link: SITO + "#ticket=" + gia.id });
      }
      const azienda = pulisci(b.azienda, 300), email = pulisci(b.email, 300).toLowerCase(), telefono = pulisci(b.telefono, 60);

      // riconoscimento del cliente in anagrafica (solo lato server): id, P.IVA nel testo, email, nome azienda
      let cli: any = null;
      if (b.cliente_id) cli = (await sb.from("wx_clienti").select("*").eq("id", String(b.cliente_id)).maybeSingle()).data;
      if (!cli) {
        const piva = (azienda + " " + descrizione).match(/\b\d{11}\b/)?.[0];
        if (piva) cli = (await sb.from("wx_clienti").select("*").eq("piva", piva).limit(1)).data?.[0] || null;
      }
      if (!cli && email) cli = (await sb.from("wx_clienti").select("*").ilike("email", email).limit(1)).data?.[0] || null;
      // nome azienda scritto in modo diverso (es. "comep" per "CO.M.E.P. SRL"): confronto sui nomi compattati
      let suggeriti: any[] = [];
      if (!cli && azienda.length > 1) {
        const { data } = await sb.from("wx_clienti").select("id, rs, citta, piva, email, ind, cap, prov").range(0, 4999);
        const n = norm(azienda);
        const L = (data || []).map((c: any) => ({ c, s: somiglianza(n, norm(c.rs || "")) })).filter((x) => x.s >= 0.6).sort((x, y) => y.s - x.s);
        if (L.length && L[0].s >= 0.92 && (L.length === 1 || L[1].s < L[0].s - 0.05)) cli = L[0].c;
        else suggeriti = L.slice(0, 3).map((x) => ({ id: x.c.id, rs: x.c.rs, citta: x.c.citta || "", punteggio: Math.round(x.s * 100) }));
      }

      const canale = pulisci(b.canale, 40) || "chat";
      const urg = PRIO[pulisci(b.urgenza, 20).toLowerCase()] || "Normale";
      const oggetto = pulisci(b.oggetto, 200) || descrizione.split(/[.\n]/)[0].slice(0, 120);
      const dataInt = /^\d{4}-\d{2}-\d{2}$/.test(pulisci(b.data_intervento, 10)) ? pulisci(b.data_intervento, 10) : null;
      const oraInt = dataInt && /^\d{1,2}:\d{2}$/.test(pulisci(b.ora_intervento, 5)) ? pulisci(b.ora_intervento, 5).padStart(5, "0") : null;
      const quando = new Date().toISOString();
      let numero = "", res: any = null;
      for (let t = 0; t < 3; t++) {
        numero = (await sb.rpc("wx_prossimo_ticket")).data || ("T" + Date.now());
        res = await sb.from("wx_ticket").insert({
          numero, stato: dataInt ? "Pianificato" : "Nuovo", priorita: urg, data_intervento: dataInt, ora_intervento: oraInt, durata_min: 60, canale, cliente_id: cli?.id || null, cliente: cli?.rs || azienda,
          richiedente: pulisci(b.richiedente, 200), telefono, email, indirizzo: pulisci(b.indirizzo, 300) || (cli ? [cli.ind, cli.cap, cli.citta, cli.prov].filter(Boolean).join(" ") : ""),
          oggetto, descrizione, email_message_id: msgId || null, cliente_suggeriti: suggeriti,
          storico: [{ quando, chi: canale, testo: "Ticket aperto da " + canale + (dataInt ? ` · intervento richiesto dal cliente per il ${dataInt.split("-").reverse().join("/")}${oraInt ? " alle " + oraInt : ""}` : "") }], created_by: null, updated_by: null,
        }).select("id").single();
        if (!res.error || res.error.code !== "23505") break;
      }
      if (res.error) throw new Error(res.error.message);
      // SMS di conferma al cliente (non per le richieste dei colleghi)
      let sms = { inviato: false, numero: "", info: "" };
      const cell = canale === "chat interna" ? "" : cellulare(telefono);
      if (cell) {
        let quandoTxt = "";
        if (dataInt) { const d = new Date(dataInt + "T12:00:00Z"); quandoTxt = ` Intervento fissato ${GIORNI[d.getUTCDay()]} ${dataInt.slice(8, 10)}/${dataInt.slice(5, 7)}${oraInt ? " alle " + oraInt : ""}.`; }
        const testo = `TC Sistem: abbiamo aperto la sua richiesta di assistenza n. ${numero}.${quandoTxt || " La ricontatteremo al piu' presto."} Indichi questo numero per ogni informazione.`;
        const r = await inviaSms(cell, testo);
        sms = { inviato: r.ok, numero: cell, info: r.info };
        if (r.info !== "SMS non configurati" && r.info !== "SMS disattivati") {
          const { data: tk } = await sb.from("wx_ticket").select("storico").eq("id", res.data.id).single();
          await sb.from("wx_ticket").update({ storico: [...(tk?.storico || []), { quando: new Date().toISOString(), chi: "sistema",
            testo: r.ok ? `SMS di conferma inviato al ${cell}` : `SMS di conferma NON inviato al ${cell} (${r.info.slice(0, 150)})` }] }).eq("id", res.data.id);
        }
      }
      // email di conferma al cliente (non per le richieste dei colleghi e non per i ticket nati da un'email: il cliente ha già scritto)
      let mailOk = false;
      if (canale !== "chat interna" && canale !== "email" && /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) {
        let quandoTxt = "Un nostro tecnico la ricontatterà al più presto.";
        if (dataInt) { const d = new Date(dataInt + "T12:00:00Z"); quandoTxt = `Intervento fissato per ${GIORNI[d.getUTCDay()]} ${dataInt.split("-").reverse().join("/")}${oraInt ? " alle " + oraInt : ""}.`; }
        const nome = pulisci(b.richiedente, 200);
        const r = await inviaEmail(email, `Richiesta di assistenza ${numero} – TC Sistem`, [
          `Gentile ${nome || "cliente"},`,
          `abbiamo ricevuto la sua richiesta di assistenza e le abbiamo assegnato il numero ${numero}.`,
          `Problema segnalato: ${oggetto}`,
          quandoTxt,
          `Per ogni informazione indichi il numero ${numero}. A fine intervento riceverà a questo indirizzo il rapportino firmato.`,
          "", "Cordiali saluti,", "TC Sistem – Assistenza tecnica",
          "Questa è un'email automatica: per comunicazioni risponda pure a questo messaggio." ]);
        mailOk = r.ok;
        if (r.info !== "email non configurata" && r.info !== "email disattivate") {
          const { data: tk } = await sb.from("wx_ticket").select("storico").eq("id", res.data.id).single();
          await sb.from("wx_ticket").update({ storico: [...(tk?.storico || []), { quando: new Date().toISOString(), chi: "sistema",
            testo: r.ok ? `Email di conferma inviata a ${email}` : `Email di conferma NON inviata a ${email} (${r.info.slice(0, 150)})` }] }).eq("id", res.data.id);
        }
      }
      const chi = [pulisci(b.richiedente, 200), cli?.rs || azienda].filter(Boolean).join(" – ");
      return json({ ok: true, numero, cliente_riconosciuto: !!cli, priorita: urg, sms_inviato: sms.inviato, email_inviata: mailOk,
        link: SITO + "#ticket=" + res.data.id,
        pianificato: dataInt ? `${dataInt.split("-").reverse().join("/")}${oraInt ? " alle " + oraInt : ""}` : "",
        messaggio_ufficio: `🛠 Nuova richiesta di assistenza ${numero} (${urg}, da ${canale})${chi ? " – " + chi : ""}${telefono ? " – tel. " + telefono : ""}: ${oggetto}.${dataInt ? ` 📅 Intervento fissato dal cliente: ${dataInt.split("-").reverse().join("/")}${oraInt ? " ore " + oraInt : ""}.` : ""} ${SITO}#ticket=${res.data.id}` });
    }

    // ------------------------------------------------------------------ stato ticket (solo informazioni non interne)
    if (azione === "stato_ticket") {
      const numero = pulisci(b.numero, 20).toUpperCase();
      const { data: t } = await sb.from("wx_ticket").select("numero, stato, data_intervento, oggetto, created_at").eq("numero", numero).maybeSingle();
      if (!t) return json({ trovato: false, messaggio: "Nessuna richiesta con questo numero." });
      return json({ trovato: true, numero: t.numero, stato: t.stato, oggetto: t.oggetto, aperto_il: String(t.created_at).slice(0, 10), intervento_previsto: t.data_intervento || "" });
    }

    // ------------------------------------------------------------------ nota aggiuntiva dal cliente / dal bot
    if (azione === "aggiungi_nota") {
      const numero = pulisci(b.numero, 20).toUpperCase(), testo = pulisci(b.testo);
      if (!testo) return json({ errore: "Testo vuoto." }, 400);
      const { data: t } = await sb.from("wx_ticket").select("id, storico").eq("numero", numero).maybeSingle();
      if (!t) return json({ errore: "Nessuna richiesta con questo numero." }, 404);
      const storico = [...(t.storico || []), { quando: new Date().toISOString(), chi: pulisci(b.chi, 100) || "cliente", testo }];
      const { error } = await sb.from("wx_ticket").update({ storico }).eq("id", t.id);
      if (error) throw new Error(error.message);
      return json({ ok: true, numero });
    }

    return json({ errore: "Azione sconosciuta: usa apri_ticket, stato_ticket o aggiungi_nota." }, 400);
  } catch (e) {
    return json({ errore: (e as Error).message }, 500);
  }
});
