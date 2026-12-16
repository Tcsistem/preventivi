// Supabase Edge Function "rap-bot": l'assistente rapportini (agente Wilma su x-bees e al telefono) prepara una BOZZA
// di rapportino dettata dal tecnico. La bozza compare nell'app rapportini (scheda Ticket → "Rapportini preparati"):
// il tecnico la apre, controlla, fa firmare il cliente e invia come sempre.
// "Verify JWT" DISATTIVATO. Header: Authorization: Bearer <WX_BOT_KEY> (lo stesso di Fred).
// Azioni (body JSON; i campi possono stare anche dentro "dati", come oggetto o come testo JSON):
//   {azione:"tecnici"}                                   elenco dei tecnici (tabella operai)
//   {azione:"crea_rapportino", tecnico, data, cliente, indirizzo, email_cliente, ticket, lavoro_svolto, richiesta_cliente,
//        completamento, operai:[{nome, ore_lavoro, ore_straordinario, ore_sabato, ore_festivo, ore_viaggio}],
//        materiali:[{descrizione, quantita, unita}], canale}
//   {azione:"modifica_rapportino", id, ...stessi campi: solo quelli passati vengono cambiati}   (finché il tecnico non l'ha aperta)
//   {azione:"elimina_rapportino", id}                    (finché il tecnico non l'ha aperta)
//   {azione:"ultimi_rapportini", tecnico}                le ultime bozze del tecnico, per correggerle
import { createClient } from "npm:@supabase/supabase-js@2";

const APP = "https://tcsistem.github.io/raptcsistem/?tab=ticket";
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const env = (k: string) => (Deno.env.get(k) || "").trim();
const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const pulisci = (v: unknown, max = 4000) => String(v ?? "").replace(/\{\{[^}]*\}\}/g, "").trim().slice(0, max);
const up = (s: string) => s.toUpperCase().replace(/\s+/g, " ").trim();
const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\b(s\.?r\.?l\.?s?|s\.?p\.?a\.?|s\.?n\.?c\.?|s\.?a\.?s\.?|spa|srl|snc|sas)\b/g, "").replace(/[^a-z0-9]/g, "");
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
const ore = (v: unknown) => { const n = Number(String(v ?? "").replace(",", ".")); return isFinite(n) && n > 0 ? Math.round(n * 4) / 4 : 0; };
const oggi = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Rome" });
const dataIt = (d: string) => d.split("-").reverse().join("/");

async function tecnici(): Promise<string[]> {
  const { data } = await sb.from("operai").select("nome").order("pos", { ascending: true });
  return (data || []).map((r: any) => up(String(r.nome || ""))).filter(Boolean);
}
// "Marco", "Rossi", "marco rossi", "Tozzato Claudio" → il nome esatto dell'elenco; più candidati = ambiguo
function trovaTecnico(nome: string, elenco: string[]): { nome?: string; dubbi?: string[] } {
  const n = norm(nome); if (!n) return {};
  const esatto = elenco.find((t) => norm(t) === n); if (esatto) return { nome: esatto };
  const parole = nome.toLowerCase().split(/\s+/).map(norm).filter((p) => p.length >= 2);
  const perParole = elenco.filter((t) => { const tp = t.toLowerCase().split(/\s+/).map(norm); return parole.length && parole.every((p) => tp.includes(p)); });
  if (perParole.length === 1) return { nome: perParole[0] };
  if (perParole.length > 1) return { dubbi: perParole };
  const L = elenco.map((t) => ({ t, s: Math.max(somiglianza(n, norm(t)), ...t.split(/\s+/).map((p) => somiglianza(n, norm(p)))) })).filter((x) => x.s >= 0.8).sort((a, b) => b.s - a.s);
  if (L.length === 1 || (L.length > 1 && L[0].s - L[1].s >= 0.1)) return { nome: L[0].t };
  if (L.length) return { dubbi: L.slice(0, 4).map((x) => x.t) };
  return {};
}

// gli argomenti degli strumenti Wilma sono testo: operai e materiali arrivano come JSON in una stringa (o righe "nome: 3h lavoro, 1h viaggio")
function lista(v: unknown, tipo: "operai" | "materiali"): any[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v;
  const t = pulisci(v, 6000); if (!t) return undefined;
  try { const j = JSON.parse(t); return Array.isArray(j) ? j : [j]; } catch (_) { /* formato libero */ }
  return t.split(/[;\n]+/).map((r) => r.trim()).filter(Boolean).map((r) => {
    if (tipo === "materiali") { const m = r.match(/^([\d.,]+)\s*([a-zA-Z.]{1,6})?\s+(.+)$/); return m ? { quantita: m[1], unita: m[2] || "", descrizione: m[3] } : { descrizione: r }; }
    const [nome, resto = ""] = r.split(":"); const num = (k: RegExp) => (resto.match(new RegExp("([\\d.,]+)\\s*h?\\s*(?:di\\s*)?" + k.source, "i")) || [])[1];
    return { nome, ore_lavoro: num(/lav/) || (resto.match(/^\s*([\d.,]+)/) || [])[1], ore_straordinario: num(/straord/), ore_sabato: num(/sab/), ore_festivo: num(/fest/), ore_viaggio: num(/viag/) };
  });
}
async function componi(b: any, base: any, elenco: string[]) {
  b = { ...b, operai: lista(b.operai, "operai"), materiali: lista(b.materiali, "materiali") };
  const d: any = { ...(base || {}) };
  const set = (k: string, v: unknown) => { if (v !== undefined && v !== null && String(v).trim() !== "") d[k] = v; };
  // tecnico responsabile
  if (b.tecnico !== undefined && pulisci(b.tecnico)) {
    const t = trovaTecnico(pulisci(b.tecnico, 100), elenco);
    if (!t.nome) return { errore: t.dubbi ? `Ci sono più tecnici con questo nome: ${t.dubbi.join(", ")}. Chiedi quale.` : `Non trovo il tecnico "${pulisci(b.tecnico, 100)}". Tecnici: ${elenco.join(", ")}.` };
    d.tecnico = t.nome;
  }
  if (!d.tecnico) return { errore: "Manca il tecnico: chiedi il nome di chi ha fatto il lavoro." };
  // ticket collegato: cliente, indirizzo ed email presi dal ticket
  if (pulisci(b.ticket, 20)) {
    const num = pulisci(b.ticket, 20).toUpperCase().replace(/\s/g, "");
    const { data: t } = await sb.from("wx_ticket").select("id, numero, cliente, indirizzo, email, oggetto, descrizione, richiedente, telefono").eq("numero", num).maybeSingle();
    if (!t) return { errore: `Il ticket ${num} non esiste: controlla il numero.` };
    d.ticketId = t.id; d.ticketNum = t.numero;
    d.cliente = d.cliente || t.cliente; d.indirizzo = d.indirizzo || t.indirizzo; d.emailCliente = d.emailCliente || t.email;
    if (!d.note) d.note = `Ticket ${t.numero}${t.oggetto ? " – " + t.oggetto : ""}${t.descrizione ? "\n" + t.descrizione : ""}${t.richiedente ? "\nReferente: " + t.richiedente + (t.telefono ? " (" + t.telefono + ")" : "") : ""}`;
  }
  // cliente: se è in anagrafica prendo il nome esatto, l'indirizzo e l'email
  if (pulisci(b.cliente, 300)) {
    const az = pulisci(b.cliente, 300); let cli: any = null; let simili: string[] = [];
    const { data } = await sb.from("wx_clienti").select("rs, ind, cap, citta, prov, email").range(0, 4999);
    const n = norm(az);
    const L = (data || []).map((c: any) => ({ c, s: somiglianza(n, norm(c.rs || "")) })).filter((x) => x.s >= 0.6).sort((x, y) => y.s - x.s);
    if (L.length && L[0].s >= 0.9 && (L.length === 1 || L[1].s < L[0].s - 0.05)) cli = L[0].c; else simili = L.slice(0, 3).map((x) => x.c.rs);
    d.cliente = cli ? cli.rs : az; d.clienteInAnagrafica = !!cli; d.clientiSimili = simili;
    if (cli) {
      if (!pulisci(b.indirizzo)) d.indirizzo = [cli.ind, cli.cap, cli.citta, cli.prov ? "(" + cli.prov + ")" : ""].filter(Boolean).join(" ");
      if (!pulisci(b.email_cliente) && cli.email) d.emailCliente = String(cli.email).toLowerCase();
    }
  }
  set("indirizzo", pulisci(b.indirizzo, 300));
  if (pulisci(b.email_cliente, 200)) d.emailCliente = pulisci(b.email_cliente, 200).toLowerCase().replace(/\s/g, "");
  const dt = pulisci(b.data, 10);
  if (dt) { if (!/^\d{4}-\d{2}-\d{2}$/.test(dt)) return { errore: "Data non valida: usa il formato AAAA-MM-GG." }; d.data = dt; }
  if (!d.data) d.data = oggi();
  set("descrizione", pulisci(b.lavoro_svolto));
  if (pulisci(b.richiesta_cliente)) d.note = pulisci(b.richiesta_cliente);
  if (b.completamento !== undefined && String(b.completamento).trim() !== "") {
    const p = Math.max(0, Math.min(100, Math.round(Number(String(b.completamento).replace("%", "")) / 5) * 5));
    d.stato = String(isFinite(p) ? p : 0);
  }
  if (!d.stato) d.stato = "0";
  if (Array.isArray(b.operai)) {
    const op: any[] = [];
    for (const o of b.operai) {
      const nome = pulisci(o?.nome, 100); if (!nome) continue;
      const t = trovaTecnico(nome, elenco);
      if (t.dubbi) return { errore: `Per "${nome}" ci sono più tecnici: ${t.dubbi.join(", ")}. Chiedi quale.` };
      op.push({ nome: t.nome || up(nome), oreLav: ore(o.ore_lavoro), oreStr: ore(o.ore_straordinario), oreSab: ore(o.ore_sabato), oreFest: ore(o.ore_festivo), oreViag: ore(o.ore_viaggio) });
    }
    d.operai = op;
  }
  if (!Array.isArray(d.operai)) d.operai = [];
  // il responsabile è sempre il primo della squadra
  if (!d.operai.some((o: any) => o.nome === d.tecnico)) d.operai.unshift({ nome: d.tecnico, oreLav: 0, oreStr: 0, oreSab: 0, oreFest: 0, oreViag: 0 });
  d.operai = [d.operai.find((o: any) => o.nome === d.tecnico), ...d.operai.filter((o: any) => o.nome !== d.tecnico)];
  if (Array.isArray(b.materiali)) d.materiali = b.materiali.map((m: any) => ({ desc: pulisci(m?.descrizione, 200), qty: pulisci(m?.quantita, 20).replace(".", ","), unit: pulisci(m?.unita, 20) })).filter((m: any) => m.desc);
  if (!Array.isArray(d.materiali)) d.materiali = [];
  if (!d.cliente) return { errore: "Manca il cliente: chiedi per chi è stato fatto il lavoro (o il numero del ticket)." };
  if (!d.descrizione) return { errore: "Manca la descrizione del lavoro svolto: chiedi cosa è stato fatto." };
  return { d };
}
function riepilogo(d: any) {
  const h = (o: any) => [o.oreLav && `${o.oreLav}h lavoro`, o.oreStr && `${o.oreStr}h straord.`, o.oreSab && `${o.oreSab}h sabato`, o.oreFest && `${o.oreFest}h festivo`, o.oreViag && `${o.oreViag}h viaggio`].filter(Boolean).join(", ") || "ore da inserire";
  return [
    `Data: ${dataIt(d.data)}`, `Cliente: ${d.cliente}${d.clienteInAnagrafica ? "" : " (non trovato in anagrafica)"}`,
    d.indirizzo && `Indirizzo: ${d.indirizzo}`, d.emailCliente && `Email cliente: ${d.emailCliente}`, d.ticketNum && `Ticket: ${d.ticketNum}`,
    `Responsabile: ${d.tecnico}`, `Squadra: ${d.operai.map((o: any) => `${o.nome} (${h(o)})`).join("; ")}`,
    `Lavoro svolto: ${d.descrizione}`, d.note && `Richiesta del cliente: ${d.note.split("\n")[0]}`,
    d.materiali.length ? `Materiali: ${d.materiali.map((m: any) => `${m.qty ? m.qty + " " : ""}${m.unit ? m.unit + " " : ""}${m.desc}`).join("; ")}` : "Materiali: nessuno",
    `Completamento: ${d.stato}%`,
  ].filter(Boolean).join("\n");
}

Deno.serve(async (req) => {
  try {
    const key = env("WX_BOT_KEY");
    const auth = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!key || auth !== key) return json({ errore: "Non autorizzato" }, 401);
    let b = await req.json().catch(() => ({}));
    // dall'agente Wilma i campi arrivano in un unico argomento "dati" (JSON in testo)
    if (b && b.dati !== undefined) {
      let x: any = b.dati;
      if (typeof x === "string") { const t = x.trim(); try { x = t ? JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)) : {}; } catch (_) { return json({ ok: false, messaggio: "Il campo dati non è un JSON valido: riprova scrivendo i campi come JSON." }); } }
      const { dati: _d, ...resto } = b; b = { ...(x || {}), ...resto };
    }
    const azione = String(b.azione || "").trim();
    const elenco = await tecnici();

    if (azione === "tecnici") return json({ ok: true, tecnici: elenco });

    if (azione === "crea_rapportino") {
      const r = await componi(b, null, elenco);
      if (r.errore) return json({ ok: false, messaggio: r.errore });
      const testo = riepilogo(r.d);
      const { data, error } = await sb.from("rap_bozze").insert({ tecnico: r.d.tecnico, dati: r.d, riepilogo: testo, canale: pulisci(b.canale, 20) || "chat" }).select("id").single();
      if (error) throw new Error(error.message);
      return json({ ok: true, id: data.id, riepilogo: testo, clienti_simili: r.d.clientiSimili || [],
        messaggio: `Rapportino preparato per ${r.d.tecnico}. Lo trova nell'app rapportini, scheda Ticket → "Rapportini preparati": lo apre, controlla, fa firmare il cliente e lo invia. ${APP}` });
    }

    if (azione === "modifica_rapportino" || azione === "elimina_rapportino") {
      const id = pulisci(b.id, 60);
      const { data: bz } = await sb.from("rap_bozze").select("*").eq("id", id).maybeSingle();
      if (!bz) return json({ ok: false, messaggio: "Rapportino non trovato: usa ultimi_rapportini per vedere quelli preparati." });
      if (bz.preso_at) return json({ ok: false, messaggio: "Il tecnico l'ha già aperto nell'app: le correzioni ora vanno fatte lì." });
      if (azione === "elimina_rapportino") { await sb.from("rap_bozze").delete().eq("id", id); return json({ ok: true, messaggio: "Rapportino preparato eliminato." }); }
      const r = await componi(b, bz.dati, elenco);
      if (r.errore) return json({ ok: false, messaggio: r.errore });
      const testo = riepilogo(r.d);
      const { error } = await sb.from("rap_bozze").update({ tecnico: r.d.tecnico, dati: r.d, riepilogo: testo, updated_at: new Date().toISOString() }).eq("id", id);
      if (error) throw new Error(error.message);
      return json({ ok: true, id, riepilogo: testo, messaggio: "Rapportino aggiornato." });
    }

    if (azione === "ultimi_rapportini") {
      let q = sb.from("rap_bozze").select("id, tecnico, riepilogo, preso_at, created_at").order("created_at", { ascending: false }).limit(5);
      const t = pulisci(b.tecnico, 100) ? trovaTecnico(pulisci(b.tecnico, 100), elenco) : {};
      if ((t as any).nome) q = q.eq("tecnico", (t as any).nome);
      const { data } = await q;
      return json({ ok: true, rapportini: (data || []).map((x: any) => ({ id: x.id, tecnico: x.tecnico, aperto_nell_app: !!x.preso_at, creato: x.created_at, riepilogo: x.riepilogo })) });
    }

    return json({ errore: "Azione sconosciuta: usa tecnici, crea_rapportino, modifica_rapportino, elimina_rapportino o ultimi_rapportini." }, 400);
  } catch (e) {
    return json({ errore: (e as Error).message }, 500);
  }
});
