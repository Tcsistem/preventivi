/* Portale assistenza clienti TC Sistem: tutte le richieste passano dalla funzione wx-portale. */
(function(){
  "use strict";
  const C = window.WX_CONFIG || {}, URL_F = C.SUPABASE_URL + "/functions/v1/wx-portale";
  const $ = (s, r) => (r || document).querySelector(s), $$ = (s, r) => [...(r || document).querySelectorAll(s)];
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const KEY = "tc_portale_sessione";
  let ses = ""; try { ses = localStorage.getItem(KEY) || ""; } catch(_) {}
  const S = {io:null, ticket:[], filtro:"aperte", urg:"normale"};

  function toast(t){ const el = $("#toast"); el.textContent = t; el.classList.add("on"); clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove("on"), 3500); }
  async function api(azione, dati){
    const r = await fetch(URL_F, {method:"POST", headers:{"Content-Type":"application/json", apikey:C.SUPABASE_ANON_KEY, ...(ses ? {"x-sessione":ses} : {})},
      body:JSON.stringify(Object.assign({azione}, dati || {}))});
    const j = await r.json().catch(() => ({errore:"Risposta non valida dal server"}));
    if (j.accesso){ esci(true); throw new Error(j.errore); }
    if (!r.ok || j.errore) throw new Error(j.errore || ("Errore " + r.status));
    return j;
  }
  function salvaSes(s){ ses = s; try { s ? localStorage.setItem(KEY, s) : localStorage.removeItem(KEY); } catch(_) {} }
  function esci(soloLocale){ if (!soloLocale && ses) api("esci").catch(() => {}); salvaSes(""); S.io = null; $("#bEsci").hidden = true; $("#chi").textContent = ""; vai("accesso"); pannello("accedi"); }

  const dataIt = d => d ? new Date(d.length === 10 ? d + "T12:00:00" : d).toLocaleDateString("it-IT", {day:"2-digit", month:"2-digit", year:"numeric"}) : "";
  const oraIt = d => new Date(d).toLocaleString("it-IT", {dateStyle:"short", timeStyle:"short"});
  const chip = s => `<span class="chip s-${esc(String(s).replace(/\s+/g, "-"))}">${esc(s === "In attesa cliente" ? "Attende una sua risposta" : s)}</span>`;
  const intervento = t => t.data_intervento ? `${dataIt(t.data_intervento)}${t.ora_intervento ? " alle " + String(t.ora_intervento).slice(0,5) : ""}` : "";

  // ---------------------------------------------------------------- navigazione
  function vai(v, id){
    $$(".view").forEach(s => s.hidden = true);
    $("#v" + v[0].toUpperCase() + v.slice(1)).hidden = false;
    if (v === "dettaglio") dettaglio(id);
    if (v === "nuova") prepNuova();
    if (v === "fred") apriFred();
    window.scrollTo(0, 0);
  }
  document.addEventListener("click", e => { const b = e.target.closest("[data-vai]"); if (b) vai(b.dataset.vai); });

  // ---------------------------------------------------------------- accesso, registrazione, password
  let resetToken = "";
  function pannello(n){
    $$("[data-pan]").forEach(f => f.hidden = f.dataset.pan !== n);
    $("#accTabs").hidden = n === "recupera" || n === "reimposta";
    $$("#accTabs button").forEach(x => x.classList.toggle("on", x.dataset.a === n));
    msg("");
  }
  function msg(t, ok){ const m = $("#aMsg"); m.className = "msg" + (t ? (ok ? " ok" : " err") : ""); m.textContent = t; }
  document.addEventListener("click", e => { const a = e.target.closest("[data-a]"); if (!a) return; e.preventDefault(); pannello(a.dataset.a); });
  async function invio(form, fn){
    const b = $("button[type=submit]", form); b.disabled = true; msg("");
    try { await fn(); } catch(err){ msg(err.message); }
    b.disabled = false;
  }
  async function entrato(sessione){ salvaSes(sessione); $$("#vAccesso input[type=password]").forEach(i => i.value = ""); await avvio(); }
  $("#fAccedi").addEventListener("submit", e => { e.preventDefault(); invio(e.target, async () => {
    const r = await api("accedi", {username:$("#aUser").value.trim(), password:$("#aPw").value}); await entrato(r.sessione);
  }); });
  $("#fRegistra").addEventListener("submit", e => { e.preventDefault(); invio(e.target, async () => {
    if ($("#rPw").value !== $("#rPw2").value) throw new Error("Le due password non coincidono.");
    const r = await api("registra", {piva:$("#rPiva").value, codice:$("#rCod").value, nome:$("#rNome").value.trim(), email:$("#rEmail").value.trim(),
      username:$("#rUser").value.trim().toLowerCase(), password:$("#rPw").value});
    toast("Account creato per " + r.azienda); await entrato(r.sessione);
  }); });
  $("#fRecupera").addEventListener("submit", e => { e.preventDefault(); invio(e.target, async () => {
    const r = await api("recupera", {chi:$("#pChi").value.trim()}); msg(r.messaggio + " Controlli anche nella posta indesiderata.", true);
  }); });
  $("#fReimposta").addEventListener("submit", e => { e.preventDefault(); invio(e.target, async () => {
    if ($("#nPw").value !== $("#nPw2").value) throw new Error("Le due password non coincidono.");
    const r = await api("reimposta", {token:resetToken, password:$("#nPw").value}); toast("Password aggiornata"); await entrato(r.sessione);
  }); });
  $("#bEsci").addEventListener("click", () => esci());

  async function avvio(){
    const h = location.hash.match(/reimposta=([\w-]+)/);
    if (h){ resetToken = h[1]; history.replaceState(null, "", location.pathname); salvaSes(""); vai("accesso"); return pannello("reimposta"); }
    if (!ses){ vai("accesso"); return; }
    try {
      S.io = await api("io");
      $("#chi").textContent = S.io.clienti[0].rs + " — " + (S.io.nome || S.io.username); $("#bEsci").hidden = false;
      $("#bFred").hidden = !window.TC_FRED_URL;
      vai("elenco"); await carica();
    } catch(err){ if (ses){ vai("accesso"); toast(err.message); } }
  }

  // ---------------------------------------------------------------- elenco
  async function carica(){
    $("#lista").innerHTML = `<p class="empty">Carico le richieste…</p>`;
    try { S.ticket = (await api("elenco")).ticket; } catch(err){ $("#lista").innerHTML = `<p class="empty">${esc(err.message)}</p>`; return; }
    elenco();
  }
  function elenco(){
    const aperte = S.ticket.filter(t => t.stato !== "Chiuso"), chiuse = S.ticket.filter(t => t.stato === "Chiuso");
    $("#nAperte").textContent = aperte.length ? `(${aperte.length})` : ""; $("#nChiuse").textContent = chiuse.length ? `(${chiuse.length})` : "";
    const L = S.filtro === "aperte" ? aperte : S.filtro === "chiuse" ? chiuse : S.ticket, piu = S.io && S.io.clienti.length > 1;
    $("#lista").innerHTML = L.length ? L.map(t => `<button class="tk" type="button" data-id="${esc(t.id)}">
        <div class="r1"><span class="num">${esc(t.numero)}</span>${chip(t.stato)}${piu ? `<span class="chip az">${esc(t.cliente)}</span>` : ""}<span class="sp meta">aperta il ${dataIt(t.created_at)}</span></div>
        <div class="ogg">${esc(t.oggetto || t.descrizione.slice(0, 90))}</div>
        <div class="meta">${t.stato === "Chiuso" ? `Chiusa il ${dataIt(t.chiuso_at || t.created_at)}` : intervento(t) ? `📅 Intervento: ${intervento(t)}` : "In attesa di pianificazione"}${t.tecnico ? " · tecnico " + esc(t.tecnico) : ""}</div></button>`).join("")
      : `<div class="empty">${S.filtro === "aperte" ? "Nessuna richiesta in corso." : "Nessuna richiesta."}</div>`;
  }
  $("#tabs").addEventListener("click", e => { const b = e.target.closest("[data-f]"); if (!b) return; S.filtro = b.dataset.f; $$("#tabs button").forEach(x => x.classList.toggle("on", x === b)); elenco(); });
  $("#lista").addEventListener("click", e => { const b = e.target.closest(".tk"); if (b) vai("dettaglio", b.dataset.id); });

  // ---------------------------------------------------------------- dettaglio
  function dettaglio(id){
    const t = S.ticket.find(x => x.id === id); if (!t) return vai("elenco");
    $("#dett").innerHTML = `<div class="card">
      <div class="r1" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><h1 style="margin:0">${esc(t.numero)}</h1>${chip(t.stato)}</div>
      <div class="ogg" style="font-weight:700;margin-top:6px">${esc(t.oggetto)}</div>
      <dl class="dl">
        <dt>Azienda</dt><dd>${esc(t.cliente)}</dd>
        <dt>Aperta il</dt><dd>${dataIt(t.created_at)}${t.richiedente ? " da " + esc(t.richiedente) : ""}</dd>
        ${intervento(t) ? `<dt>Intervento</dt><dd>${intervento(t)}</dd>` : ""}
        ${t.tecnico ? `<dt>Tecnico</dt><dd>${esc(t.tecnico)}</dd>` : ""}
        ${t.indirizzo ? `<dt>Indirizzo</dt><dd>${esc(t.indirizzo)}</dd>` : ""}
        ${t.stato === "Chiuso" ? `<dt>Chiusa il</dt><dd>${dataIt(t.chiuso_at || "")}${t.rapportino ? " · rapportino " + esc(t.rapportino) : ""}</dd>` : ""}
      </dl>
      <div class="desc">${esc(t.descrizione)}</div>
      <b>Aggiornamenti</b>
      <ul class="tl">${t.storico.slice().reverse().map(m => `<li class="${m.da}"><small>${oraIt(m.quando)} · ${m.da === "cliente" ? "Lei" : m.da === "tcsistem" ? "TC Sistem" : "Stato"}</small>${m.da === "stato" ? esc(leggibile(m.testo)) : `<span class="bolla">${esc(m.testo)}</span>`}</li>`).join("")}</ul>
      ${t.stato === "Chiuso" ? `<p class="hint small">La richiesta è chiusa. Se il problema si ripresenta apra una nuova richiesta.</p>`
        : `<form class="rispondi" id="fMsg"><textarea class="inp" id="mTesto" rows="2" placeholder="Scriva un messaggio o aggiunga informazioni…"></textarea><button class="btn primary" type="submit">Invia</button></form>`}
    </div>`;
    const f = $("#fMsg"); if (f) f.addEventListener("submit", async e => {
      e.preventDefault(); const testo = $("#mTesto").value.trim(); if (!testo) return;
      const b = $("button", f); b.disabled = true;
      try { await api("messaggio", {ticket_id:t.id, testo}); toast("Messaggio inviato all'ufficio"); await carica(); vai("dettaglio", t.id); }
      catch(err){ toast(err.message); b.disabled = false; }
    });
  }
  // "stato: Pianificato · data intervento: 2026-12-03" -> testo leggibile
  function leggibile(s){
    return String(s).replace(/data intervento: (\d{4}-\d{2}-\d{2})/, (_, d) => "data intervento: " + dataIt(d)).replace(/ora intervento: (\d{2}:\d{2})(:\d{2})?/, "ora: $1")
      .replace(/priorita:/, "priorità:").replace(/^./, c => c.toUpperCase());
  }

  // ---------------------------------------------------------------- nuova richiesta
  function prepNuova(){
    const cl = (S.io && S.io.clienti) || [];
    $("#nCli").innerHTML = cl.map(c => `<option value="${esc(c.id)}">${esc(c.rs)}</option>`).join("");
    $("#nCliBox").hidden = cl.length < 2;
    const sync = () => { const c = cl.find(x => x.id === $("#nCli").value) || cl[0]; if (c){ if (!$("#nInd").dataset.mod) $("#nInd").value = c.indirizzo; } };
    $("#nCli").onchange = sync; sync();
    let mem = {}; try { mem = JSON.parse(localStorage.getItem("tc_portale_io") || "{}"); } catch(_) {}
    if (!$("#nNome").value) $("#nNome").value = mem.nome || (S.io && S.io.nome) || "";
    if (mem.tel && !$("#nTel").value) $("#nTel").value = mem.tel;
  }
  $("#nInd").addEventListener("input", e => e.target.dataset.mod = "1");
  $("#bNuova").addEventListener("click", () => vai("nuova"));
  $("#nUrg").addEventListener("click", e => { const b = e.target.closest("[data-u]"); if (!b) return; S.urg = b.dataset.u; $$("#nUrg button").forEach(x => x.classList.toggle("on", x === b)); });
  $("#fNuova").addEventListener("submit", async e => {
    e.preventDefault(); const b = $("#bInvia"); b.disabled = true; b.textContent = "Invio in corso…";
    const d = {cliente_id:$("#nCli").value, richiedente:$("#nNome").value.trim(), telefono:$("#nTel").value.trim(), indirizzo:$("#nInd").value.trim(),
      oggetto:$("#nOgg").value.trim(), descrizione:$("#nDesc").value.trim(), urgenza:S.urg};
    try {
      const r = await api("apri", d);
      try { localStorage.setItem("tc_portale_io", JSON.stringify({nome:d.richiedente, tel:d.telefono})); } catch(_) {}
      $("#nOgg").value = ""; $("#nDesc").value = "";
      $("#dett").innerHTML = `<div class="card fatto"><p>Richiesta ricevuta. Il numero è</p><div class="grande">${esc(r.numero)}</div>
        <p class="hint">${r.sms_inviato ? "Le abbiamo mandato un SMS di conferma. " : ""}${r.email_inviata ? "Riceverà anche un'email di conferma. " : ""}Un nostro tecnico la ricontatterà al più presto.</p>
        <button class="btn primary" type="button" data-vai="elenco">Vai alle mie richieste</button></div>`;
      $$(".view").forEach(s => s.hidden = true); $("#vDettaglio").hidden = false;
      carica();
    } catch(err){ toast(err.message); }
    b.disabled = false; b.textContent = "Invia la richiesta";
  });

  // ---------------------------------------------------------------- Fred
  $("#bFred").addEventListener("click", () => { if (window.TC_FRED_URL) window.open(window.TC_FRED_URL, "_blank", "noopener"); });
  function apriFred(){
    const u = window.TC_FRED_URL; if (!u) return vai("elenco");
    $("#fredFuori").href = u; if ($("#fredFrame").src !== u) $("#fredFrame").src = u;
  }

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  window.addEventListener("hashchange", () => { if (/reimposta=/.test(location.hash)) avvio(); });
  avvio();
})();
