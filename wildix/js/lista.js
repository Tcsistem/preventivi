/* ======================================================================
   Lista materiali dai fornitori (Sonepar, Visiotech, Esprinet, PDF del fornitore)
   - la lista scritta a mano diventa un elenco di voci (quantità + descrizione)
   - per ogni voce si raccolgono proposte: dai Materiali, dai PDF dei fornitori,
     o caricate da Claude dopo la ricerca nei portali (window.wxProposte)
   - viene preselezionata la proposta più conveniente in giacenza; l'utente conferma
   - "Inserisci nell'offerta" crea righe libere con costo, fornitore e codice
   La lista si salva con l'offerta (parametri.lista).
   ====================================================================== */
(function(){
  "use strict";
  const {S, $, $$, uid, num, eur, n2, inN, esc, toast, markDirty, renderRighe, update, ricalcolaPrezzo} = window.WX;
  const PDFJS = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.7.76/build/";
  const STOP = new Set("di da del della dei delle con per e in a il la lo le i gli un una uno n nr pz pezzi x mm cm mt m metri tipo comprensivi comprensivo".split(" "));
  const L = () => { const P = S.offer.parametri; if (!Array.isArray(P.lista)) P.lista = []; return P.lista; };
  const parole = t => [...new Set(String(t||"").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g,"")
      .replace(/(\d)(mm|cm|mt|m|u|va|w|x)(?=\d|\b)/g,"$1 ").replace(/[^a-z0-9]+/g," ").split(" ").filter(w => w && !STOP.has(w)))];
  // somiglianza 0..1 tra due testi: parole in comune rispetto alle parole di entrambi (media geometrica)
  const simil = (a, b) => { const A = parole(a), B = parole(b); if (!A.length || !B.length) return 0; let n = 0;
    A.forEach(w => { if (B.includes(w) || B.some(x => x.length > 3 && w.length > 3 && (x.startsWith(w) || w.startsWith(x)))) n++; });
    return n / Math.sqrt(A.length * B.length); };
  // ricerca diretta nei portali dei fornitori (si apre in una nuova scheda, con il tuo accesso)
  const PORTALI = [
    {nome:"Esprinet", url:q => "https://b2b.esprinet.com/Ricerche/HomeNew/FullText?keyword=" + encodeURIComponent(q)},
    {nome:"Sonepar", url:q => "https://www.sonepar.it/catalog/it-it/search/" + encodeURIComponent(q)},
    {nome:"Visiotech", url:q => "https://it.visiotechsecurity.com/it/search?keyword=" + encodeURIComponent(q)},
  ];
  const chiave = d => String(d||"").toLowerCase()
    .replace(/(\d+)\s*unit[àa]/g,"$1U").replace(/profondit[àa]|larghezza|altezza/g," ").replace(/(\d+)\s*mm\b/g,"$1")
    .replace(/cat\.?\s*(5e|6a|6|7)/g,"cat$1").replace(/\b(da|di|del|della|dei|delle|con|per|comprensiv[io]|tipo|dati|lan|n\.?|nr\.?)\b/g," ")
    .replace(/\s+/g," ").trim().slice(0,60);
  const giac = p => p.giacenza === undefined || p.giacenza === null || p.giacenza === "" ? null : num(p.giacenza);

  // ------------------------------------------------------------ testo -> voci
  function dividi(testo){
    return String(testo||"").split(/\r?\n/).map(r => r.trim()).filter(Boolean).map(r => {
      let qta = 1, d = r;
      const m = r.match(/^\s*(?:n\.?|nr\.?|q\.?t[aà]\.?)?\s*(\d+(?:[.,]\d+)?)\s*(?:x|pz\.?|pezzi|n\.?)?\s+(.+)$/i);
      if (m){ qta = num(m[1]); d = m[2]; }
      return {id:uid(), qta, descr:d.replace(/^[-–•*]\s*/,"").trim(), proposte:[], scelta:-1, inserita:false};
    });
  }

  // ------------------------------------------------------------ proposte
  function migliore(v){
    if (!v.proposte.length) return -1;
    const ord = v.proposte.map((p,i) => ({i, p})).filter(x => num(x.p.prezzo) > 0);
    const disp = ord.filter(x => giac(x.p) === null ? false : giac(x.p) >= num(v.qta));
    const conG = ord.filter(x => (giac(x.p) || 0) > 0);
    const base = disp.length ? disp : (conG.length ? conG : ord);
    if (!base.length) return 0;
    return base.sort((a,b) => num(a.p.prezzo) - num(b.p.prezzo))[0].i;
  }
  function aggiungiProposte(v, arr){
    arr.forEach(p => {
      const k = (p.fornitore + "|" + (p.codice || p.descr)).toLowerCase();
      const i = v.proposte.findIndex(x => (x.fornitore + "|" + (x.codice || x.descr)).toLowerCase() === k);
      i >= 0 ? Object.assign(v.proposte[i], p) : v.proposte.push(p);
    });
    if (!v.manuale) v.scelta = migliore(v);
  }
  function daMateriali(v){
    const M = (S.listino || []).filter(a => a.listino === "PERSONALE");
    const out = M.map(a => ({a, s: simil(v.descr, [a.codice, a.descrizione, a.marca, a.categoria].join(" "))}))
      .filter(x => x.s >= .45).sort((x,y) => y.s - x.s).slice(0, 3)
      .map(({a}) => ({fornitore:"Materiali", codice:a.codice, descr:a.descrizione, prezzo:num(a.prezzo_gold), giacenza:"", url:"", um:a.um || ""}));
    if (out.length) aggiungiProposte(v, out);
  }

  // API usata da Claude dopo la ricerca nei portali:
  // wxProposte([{voce:"rack 42U" | 0, proposte:[{fornitore, codice, descr, prezzo, giacenza, url, marca, note}]}])
  window.wxProposte = function(dati){
    const lista = L(); let n = 0;
    (dati || []).forEach(d => {
      let v = typeof d.voce === "number" ? lista[d.voce] : lista.find(x => x.id === d.voce || x.descr === d.voce);
      if (!v && d.voce) v = lista.map(x => ({x, s: simil(d.voce, x.descr)})).sort((a,b)=>b.s-a.s).filter(o=>o.s>=.3).map(o=>o.x)[0];
      if (!v){ v = {id:uid(), qta:num(d.qta)||1, descr:String(d.voce||"Voce"), proposte:[], scelta:-1, inserita:false}; lista.push(v); }
      aggiungiProposte(v, (d.proposte||[]).map(p => Object.assign({}, p, {prezzo:num(p.prezzo)}))); n += (d.proposte||[]).length;
    });
    render(); markDirty(); toast(`${n} proposte caricate dai fornitori`); return n;
  };
  window.wxListaVoci = () => L().map((v,i) => ({i, qta:v.qta, descr:v.descr, proposte:v.proposte.length}));

  // ------------------------------------------------------------ PDF del fornitore
  async function pdfjs(){
    if (window.pdfjsLib) return window.pdfjsLib;
    const m = await import(PDFJS + "pdf.min.mjs");
    m.GlobalWorkerOptions.workerSrc = PDFJS + "pdf.worker.min.mjs";
    return (window.pdfjsLib = m);
  }
  async function righePdf(file){
    const lib = await pdfjs(), doc = await lib.getDocument({data: await file.arrayBuffer()}).promise, out = [];
    for (let p = 1; p <= doc.numPages; p++){
      const c = await (await doc.getPage(p)).getTextContent(), byY = new Map();
      c.items.forEach(it => { const y = Math.round(it.transform[5] / 3) * 3; if (!byY.has(y)) byY.set(y, []); byY.get(y).push(it); });
      [...byY.entries()].sort((a,b) => b[0]-a[0]).forEach(([, its]) => out.push(its.sort((a,b)=>a.transform[4]-b.transform[4]).map(i=>i.str).join(" ").replace(/\s+/g," ").trim()));
    }
    return out.filter(Boolean);
  }
  // riconosce le righe articolo dei PDF dei fornitori. Due formati:
  //  A) [marca] codice descrizione  nr.riga  UM  quantità  prezzo  [sconto]  importo  [iva]   (es. Esprinet, Sonepar)
  //  B) [codice] descrizione ... quantità UM ... prezzi                                      (formato generico)
  // le righe di testo senza prezzo subito sotto un articolo ne continuano la descrizione.
  function articoliDaRighe(righe, forn){
    const PZ = /(\d{1,3}(?:\.\d{3})*,\d{2,4}|\d+\.\d{2})(?!\d)/g, arts = [];
    const UM = "PZ|NR|N|MT|M|CF|CONF|CAD|PC|KG|LT|ML|RT|RL|SC|KT|KIT|BO|CO|PA|PAC";
    const RA = new RegExp(`^(.*?)\\s(\\d{1,3})\\s(${UM})\\.?\\s+(\\d+(?:[.,]\\d+)?)\\s+(\\d{1,3}(?:\\.\\d{3})*,\\d{2,5}|\\d+\\.\\d{2,5})\\b(.*)$`, "i");
    const STOP = /^-{4,}|totale|imponibile|pagamento|trasporto|spese|pagina|subtotale|pronta consegna|^iva\b|scadenza|coordinate|iban/i;
    let ultimo = null, pronta = false;
    const codiceDa = tok => {
      // marca (2-4 lettere) + codice, oppure solo codice; un codice ha cifre o trattini
      const isCod = w => w && w.length >= 3 && /^[A-Z0-9][A-Z0-9.\-\/_+]*$/i.test(w) && (/\d/.test(w) || /-/.test(w));
      if (tok.length > 2 && /^[A-Z]{2,4}$/.test(tok[0]) && isCod(tok[1])) return {marca:tok[0], codice:tok[1], resto:tok.slice(2)};
      if (isCod(tok[0])) return {marca:"", codice:tok[0], resto:tok.slice(1)};
      return {marca:"", codice:"", resto:tok};
    };
    righe.forEach(r => {
      if (/pronta consegna/i.test(r)) pronta = true;
      if (STOP.test(r)){ ultimo = null; return; }
      const m = r.match(RA);
      if (m){
        const {marca, codice, resto} = codiceDa(m[1].trim().split(" "));
        const descr = resto.join(" ").trim();
        if (parole(descr).length < 1 && !codice){ ultimo = null; return; }
        ultimo = {fornitore:forn, codice, descr, prezzo:num(m[5]), qta:num(m[4]), um:m[3].toUpperCase(), giacenza:"", url:"", note:"da PDF" + (marca ? " · " + marca : "")};
        arts.push(ultimo); return;
      }
      const prezzi = [...r.matchAll(PZ)].map(x => num(x[1]));
      if (!prezzi.length){
        // continuazione della descrizione della riga precedente
        if (ultimo && r.length < 80 && !/:/.test(r)){
          // parola spezzata a fine riga ("PER C" + "AVO RIGIDO" -> "PER CAVO RIGIDO")
          const spez = /\s[A-Za-z]{1,2}$/.test(ultimo.descr) && /^[a-z]{2,}/i.test(r) && !/^(e|o|di|da|a|in|per|con)$/i.test(ultimo.descr.split(" ").pop());
          ultimo.descr = (spez ? ultimo.descr + r : ultimo.descr + " " + r).replace(/\s+/g, " ").replace(/(\w)- (\w)/, "$1$2").trim();
        }
        return;
      }
      const senza = r.replace(PZ, " ").replace(/€|eur/gi, " ").replace(/\s+/g, " ").trim();
      const {codice, resto} = codiceDa(senza.split(" "));
      let qta = "";
      const qi = resto.findIndex((w,j) => j > 0 && /^\d{1,5}$/.test(w) && new RegExp(`^(${UM})\\.?$`, "i").test(resto[j+1]||""));
      if (qi >= 0){ qta = num(resto[qi]); resto.splice(qi, 2); }
      const descr = resto.join(" ").replace(/\b(pz|nr|cad|conf)\b\.?/gi,"").trim();
      if (parole(descr).length < 2){ ultimo = null; return; }
      ultimo = {fornitore:forn, codice, descr, prezzo:prezzi[0], qta, giacenza:"", url:"", note:"da PDF"};
      arts.push(ultimo);
    });
    // "materiale disponibile in pronta consegna": la quantità offerta è disponibile
    if (pronta) arts.forEach(a => { if (a.giacenza === "" && a.qta) a.giacenza = a.qta; a.note += " · pronta consegna"; });
    return arts;
  }
  async function caricaPdf(file){
    const forn = $("#lmForn").value.trim() || file.name.replace(/\.pdf$/i,"").slice(0,40);
    toast("Lettura del PDF…");
    let arts;
    try { arts = articoliDaRighe(await righePdf(file), forn); }
    catch(e){ console.error(e); return toast("Non riesco a leggere questo PDF: mandalo a Claude in chat e lo carica lui."); }
    if (!arts.length) return toast("Nel PDF non ho trovato righe con prezzi: mandalo a Claude in chat.");
    // ogni riga del PDF diventa una voce a sé, con la quantità e il prezzo dell'offerta del fornitore
    const lista = L();
    arts.forEach(a => { const v = {id:uid(), qta:a.qta||1, descr:a.descr, proposte:[], scelta:-1, inserita:false, daPdf:true}; lista.push(v); aggiungiProposte(v, [a]); });
    render(); markDirty();
    toast(`${arts.length} righe caricate dal PDF di ${forn}`);
  }

  // ------------------------------------------------------------ inserimento nell'offerta
  function inserisci(){
    const lista = L(), ric = num(S.offer.parametri.ricarico); let n = 0;
    lista.forEach(v => {
      if (v.inserita || v.scelta < 0 || !v.proposte[v.scelta]) return;
      const p = v.proposte[v.scelta];
      const r = {id:uid(), tipo:"libera", fonte:"", codice:p.codice || "", descr:p.descr || v.descr,
        periodo:"", qta:num(v.qta)||1, costo:num(p.prezzo), listino:"", modo:"ric", perc:ric, prezzo:"", fornitore:p.fornitore||"", url:p.url||"", um:p.um||""};
      ricalcolaPrezzo(r); S.offer.righe.push(r); v.inserita = true; n++;
    });
    if (!n) return toast("Scegli almeno una proposta da inserire");
    renderRighe(); update(); markDirty(); render(); toast(`${n} righe inserite nell'offerta con ricarico ${n2(ric)}%`);
  }

  // ------------------------------------------------------------ vista
  function render(){
    const lista = L(), box = $("#lmVoci");
    if (!lista.length){ box.innerHTML = ""; return; }
    const daIns = lista.filter(v => !v.inserita && v.scelta >= 0).length;
    box.innerHTML = `<datalist id="lmFornList">${["Esprinet","Sonepar","Visiotech"].map(f=>`<option value="${f}">`).join("")}</datalist><div class="lm-list">${lista.map((v, i) => {
      const props = v.proposte.map((p, j) => {
        const g = giac(p), gTxt = g === null ? "giacenza ?" : g > 0 ? `${n2(g)} disp.` : "esaurito";
        const best = j === migliore(v);
        return `<label class="lm-p${j===v.scelta?" on":""}${g===0?" ko":""}">
          <input type="radio" name="lm${esc(v.id)}" data-v="${i}" data-p="${j}"${j===v.scelta?" checked":""}${v.inserita?" disabled":""}>
          <span class="lm-f">${esc(p.fornitore||"")}</span>
          <span class="lm-d">${p.codice?`<b>${esc(p.codice)}</b> `:""}${esc(p.descr||"")}${p.note?` <small>${esc(p.note)}</small>`:""}</span>
          <span class="lm-g ${g===null?"":g>=num(v.qta)?"ok":g>0?"po":"no"}">${gTxt}</span>
          <span class="lm-pz">${num(p.prezzo)?eur(p.prezzo):"—"}${best?` <i class="chip good">migliore</i>`:""}</span>
          ${p.url?`<a href="${esc(p.url)}" target="_blank" rel="noopener" title="Apri sul portale">↗</a>`:"<span></span>"}
        </label>`;}).join("");
      const tot = v.scelta >= 0 && v.proposte[v.scelta] ? eur(num(v.proposte[v.scelta].prezzo) * num(v.qta)) : "";
      return `<div class="lm-v${v.inserita?" fatto":""}" data-i="${i}">
        <div class="lm-vh">
          <input class="inp n" data-k="qta" value="${esc(inN(v.qta))}" inputmode="decimal" title="Quantità"${v.inserita?" disabled":""}>
          <input class="inp" data-k="descr" value="${esc(v.descr)}"${v.inserita?" disabled":""}>
          <span class="lm-tot">${v.inserita?`<i class="chip good">inserita</i>`:tot}</span>
          <button class="btn sm ghost danger" data-x="via" type="button" title="Togli la voce">✕</button>
        </div>
        ${v.inserita ? "" : `<div class="lm-cerca"><span>Cerca:</span>${PORTALI.map(P => `<a class="btn sm" href="${esc(P.url(chiave(v.descr)))}" target="_blank" rel="noopener">${P.nome} ↗</a>`).join("")}
          <button class="btn sm ghost" data-x="man" type="button">+ Proposta a mano</button></div>
          <div class="lm-man" hidden>
            <input class="inp" data-m="fornitore" placeholder="Fornitore" list="lmFornList" style="width:120px">
            <input class="inp" data-m="codice" placeholder="Codice" style="width:130px">
            <input class="inp" data-m="descr" placeholder="Descrizione" style="flex:1;min-width:160px">
            <input class="inp n" data-m="prezzo" placeholder="Prezzo" inputmode="decimal" style="width:80px">
            <input class="inp n" data-m="giacenza" placeholder="Giac." inputmode="decimal" style="width:64px">
            <input class="inp" data-m="url" placeholder="Link (facoltativo)" style="width:160px">
            <button class="btn sm primary" data-x="manok" type="button">Aggiungi</button>
          </div>`}
        ${props || `<div class="hint lm-vuoto">Nessuna proposta ancora: apri un portale qui sopra e aggiungi la proposta a mano, carica il PDF del fornitore o premi “Fai cercare a Claude”.</div>`}
      </div>`;}).join("")}</div>
      <div class="row lm-foot">
        <span class="hint">${lista.length} voci · ${lista.filter(v=>v.proposte.length).length} con proposte · ${lista.filter(v=>v.inserita).length} inserite</span>
        <button class="btn sp" id="lmClaude" type="button" title="Copia la richiesta: poi apri Claude dall'icona nella barra di Chrome, incolla e invia">🤖 Copia richiesta per Claude</button>
        <button class="btn primary" id="lmIns" type="button"${daIns?"":" disabled"}>Inserisci nell'offerta (${daIns})</button>
      </div>`;
  }

  $$(".lm-portali [data-portale]").forEach(b => b.addEventListener("click", () => {
    const q = chiave($("#lmQ").value) || ""; if (!q) return toast("Scrivi cosa cercare");
    window.open(PORTALI[+b.dataset.portale].url(q), "_blank", "noopener");
  }));
  $("#lmQ").addEventListener("keydown", e => { if (e.key === "Enter"){ e.preventDefault(); $(".lm-portali [data-portale]").click(); } });
  $("#lmDividi").addEventListener("click", () => {
    const nuove = dividi($("#lmTesto").value);
    if (!nuove.length) return toast("Scrivi la lista del materiale, una voce per riga");
    nuove.forEach(daMateriali); L().push(...nuove); $("#lmTesto").value = ""; render(); markDirty();
    toast(`${nuove.length} voci create`);
  });
  $("#lmSvuota").addEventListener("click", () => { if (!L().length || confirm("Togliere tutte le voci della lista materiali?")){ S.offer.parametri.lista = []; render(); markDirty(); } });
  $(".lm-pdf .btn").addEventListener("click", () => $("#lmPdf").click());
  $("#lmPdf").addEventListener("change", e => { const f = e.target.files[0]; if (f) caricaPdf(f); e.target.value = ""; });
  $("#lmVoci").addEventListener("change", e => {
    const r = e.target.closest("input[type=radio]");
    if (r){ const v = L()[+r.dataset.v]; v.scelta = +r.dataset.p; v.manuale = true; render(); markDirty(); }
  });
  $("#lmVoci").addEventListener("input", e => {
    const k = e.target.dataset.k, box = e.target.closest(".lm-v"); if (!k || !box) return;
    const v = L()[+box.dataset.i]; v[k] = k === "qta" ? num(e.target.value) : e.target.value; if (k === "qta" && !v.manuale) v.scelta = migliore(v); markDirty();
  });
  $("#lmVoci").addEventListener("focusout", e => { if (e.target.dataset.k === "qta") render(); });
  $("#lmVoci").addEventListener("click", e => {
    if (e.target.id === "lmIns") return inserisci();
    if (e.target.id === "lmClaude"){
      const voci = L().map((v, i) => ({i, v})).filter(x => !x.v.inserita);
      if (!voci.length) return toast("Crea prima le voci della lista");
      const elenco = voci.map(({i, v}) => `${i}. ${n2(v.qta)} × ${v.descr}\n   Esprinet: ${PORTALI[0].url(chiave(v.descr))}\n   Sonepar: ${PORTALI[1].url(chiave(v.descr))}\n   Visiotech: ${PORTALI[2].url(chiave(v.descr))}`).join("\n");
      const txt = `Cerca nei portali dei fornitori (sono già collegato) il materiale dell'offerta ${S.offer.numero || ""} e carica le proposte nel gestionale TC Sistem.

Per ogni voce apri le ricerche indicate (se una ricerca non dà risultati prova con parole più semplici) e prendi le 2-3 alternative più adatte: fornitore, codice, descrizione breve, MIO prezzo netto (non il listino), giacenza disponibile (numero, 0 se esaurito) e link alla pagina. Se un articolo si vende a confezioni, indica il prezzo a pezzo e scrivilo nelle note.
Non mettere niente nel carrello e non ordinare nulla: leggi solo prezzi e disponibilità.

Voci (numero voce. quantità × descrizione):
${elenco}

Alla fine torna sulla scheda del gestionale (tcsistem.github.io/preventivi/wildix) con l'offerta ${S.offer.numero || ""} aperta ed esegui nella pagina questo comando JavaScript, compilato con i dati trovati:
wxProposte([{voce: 0, proposte: [{fornitore: "Esprinet", codice: "...", descr: "...", prezzo: 0.00, giacenza: 0, url: "https://...", note: ""}]}])
(voce = numero della voce qui sopra). Poi dimmi in breve cosa hai trovato e quali voci non hai trovato.`;
      const ok = () => toast("Richiesta copiata: apri Claude dall'icona nella barra di Chrome e incollala"), ko = () => prompt("Copia questo testo e incollalo in Claude (icona nella barra di Chrome):", txt);
      navigator.clipboard ? navigator.clipboard.writeText(txt).then(ok, ko) : ko();
      return;
    }
    const mx = e.target.closest("[data-x=man],[data-x=manok]");
    if (mx){
      const box = mx.closest(".lm-v"), f = box.querySelector(".lm-man");
      if (mx.dataset.x === "man"){ f.hidden = !f.hidden; if (!f.hidden){ const d = f.querySelector('[data-m="descr"]'); if (!d.value) d.value = L()[+box.dataset.i].descr; f.querySelector('[data-m="fornitore"]').focus(); } return; }
      const val = k => f.querySelector(`[data-m="${k}"]`).value.trim();
      if (!(num(val("prezzo")) > 0)) return toast("Scrivi almeno il prezzo");
      const g = val("giacenza");
      aggiungiProposte(L()[+box.dataset.i], [{fornitore:val("fornitore") || "Fornitore", codice:val("codice"), descr:val("descr"), prezzo:num(val("prezzo")), giacenza: g === "" ? "" : num(g), url:val("url")}]);
      render(); markDirty(); return;
    }
    const b = e.target.closest("[data-x=via]"); if (!b) return;
    L().splice(+b.closest(".lm-v").dataset.i, 1); render(); markDirty();
  });

  // quando si apre o crea un'offerta, si ridisegna la lista
  window.WX.onLoad.push(render);
  if (S.offer) render();
})();
