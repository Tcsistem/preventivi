/* ======================================================================
   Magazzino e DDT con Fatture in Cloud
   - i Materiali (e le righe con codice dei DDT) diventano articoli di magazzino in FIC, cercati per codice
   - dall'offerta si crea il DDT: si scelgono righe e quantità (anche consegne parziali);
     le righe collegate a un articolo scaricano il magazzino di Fatture in Cloud
   I DDT fatti restano nell'offerta (parametri.ddt) per sapere cosa resta da consegnare.
   ====================================================================== */
(function(){
  "use strict";
  const W = window.WX, {S, $, $$, num, eur, n2, inN, esc, toast, markDirty, chiamaFic, openLayer, closeLayer, saveOffer, materiali, errMsg, fmtDate} = W;
  const spiegaPermessi = m => /\(40[13]\)|permess|scope|forbidden|unauthorized/i.test(m)
    ? m + " — Il token di Fatture in Cloud deve avere anche i permessi Prodotti e DDT in scrittura: rigeneralo e aggiorna il segreto FIC_TOKEN." : m;

  // ---------------------------------------------------------------- articoli di magazzino
  const daMat = a => ({codice:a.codice, descr:a.descrizione, um:a.um || "", costo:num(a.prezzo_gold), prezzo:num(a.prezzo_eu), categoria:a.categoria || ""});
  async function invia(articoli){
    let creati = 0, aggiornati = 0, errori = [];
    for (let i = 0; i < articoli.length; i += 40){
      const r = await chiamaFic({azione:"articoli", articoli:articoli.slice(i, i+40)});
      creati += r.creati || 0; aggiornati += r.aggiornati || 0; errori = errori.concat((r.articoli||[]).filter(x => x.errore));
    }
    return {creati, aggiornati, errori};
  }
  // dopo il salvataggio di un materiale lo aggiorno anche in Fatture in Cloud (in sottofondo)
  W.dopoMateriale = async row => {
    if (!row || !row.codice || /[?&]prova/.test(location.search)) return;
    try { const r = await invia([{codice:row.codice, descr:row.descrizione, um:row.um, costo:num(row.prezzo_gold), prezzo:num(row.prezzo_eu), categoria:row.categoria}]);
      if (r.errori.length) throw new Error(r.errori[0].errore);
      toast(`${row.codice} ${r.creati ? "creato" : "aggiornato"} nel magazzino di Fatture in Cloud`);
    } catch(e){ toast("Magazzino FIC: " + spiegaPermessi(errMsg(e))); }
  };
  $("#bMagFic").addEventListener("click", async () => {
    const M = materiali().filter(a => a.codice && (a.periodo || "") === "");
    if (!M.length) return toast("Nessun materiale da inviare");
    const b = $("#bMagFic"); b.disabled = true; b.textContent = `Invio di ${M.length} materiali…`;
    try { const r = await invia(M.map(daMat));
      toast(`Magazzino Fatture in Cloud: ${r.creati} articoli creati, ${r.aggiornati} aggiornati${r.errori.length ? `, ${r.errori.length} con errore (${r.errori[0].codice}: ${r.errori[0].errore})` : ""}`);
    } catch(e){ toast(spiegaPermessi(errMsg(e))); }
    b.disabled = false; b.textContent = "Invia al magazzino FIC";
  });

  // ---------------------------------------------------------------- DDT dall'offerta
  const D = () => { const P = S.offer.parametri; if (!Array.isArray(P.ddt)) P.ddt = []; return P.ddt; };
  const consegnata = id => D().reduce((t, d) => t + (d.righe || []).filter(x => x.id === id).reduce((u, x) => u + num(x.qta), 0), 0);
  // righe di materiale: una tantum, con quantità, non manodopera né titoli o testi
  const materialeRighe = () => S.offer.righe.filter(r => r.tipo !== "sez" && r.tipo !== "nota" && !r.mano && !(r.periodo || "") && num(r.qta) > 0);

  function info(){
    const L = D();
    $("#ddtInfo").innerHTML = L.length ? "DDT: " + L.map(d => `<b>${esc(d.numero||"")}</b> del ${fmtDate(d.data)}${d.url?` · <a href="${esc(d.url)}" target="_blank" rel="noopener">PDF</a>`:""}`).join(" · ") : "";
  }

  $("#bDdt").addEventListener("click", () => {
    const o = S.offer, R = materialeRighe();
    if (!R.length) return toast("Nell'offerta non ci sono righe di materiale una tantum");
    if (!String(o.cliente || "").trim()) return toast("Manca il cliente");
    const righe = R.map(r => { const gia = consegnata(r.id), resta = Math.max(0, num(r.qta) - gia); return {r, gia, resta}; });
    const L = openLayer(`<div class="dialog wide ddtdlg"><h2>DDT per l'offerta ${esc(o.numero||"")}</h2>
      <p class="hint" style="margin-top:0">Spunta le righe e le quantità da consegnare. Le righe con codice vengono collegate (o create) negli articoli di magazzino di Fatture in Cloud e ne <b>scaricano la giacenza</b>; quelle senza codice vanno nel DDT ma non toccano il magazzino.</p>
      <div class="tablewrap"><table class="list"><thead><tr><th></th><th>Codice</th><th>Descrizione</th><th class="r">In offerta</th><th class="r">Già consegnati</th><th class="r">Da consegnare</th><th>U.M.</th></tr></thead><tbody>
      ${righe.map(({r, gia, resta}, i) => `<tr data-i="${i}">
        <td><input type="checkbox" data-k="si"${resta > 0 ? " checked" : ""}></td>
        <td>${r.codice ? `<b>${esc(r.codice)}</b>` : `<span class="hint">senza codice</span>`}</td>
        <td>${esc(r.descr || "").slice(0, 120)}</td>
        <td class="r">${n2(num(r.qta))}</td><td class="r">${gia ? n2(gia) : "—"}</td>
        <td class="r"><input class="inp n" data-k="qta" inputmode="decimal" value="${esc(inN(resta))}" style="width:80px"></td>
        <td><input class="inp" data-k="um" value="${esc(r.um || "")}" placeholder="pz" style="width:60px"></td></tr>`).join("")}
      </tbody></table></div>
      <div class="grid g3" style="margin-top:12px">
        <label class="f">Causale<input data-d="causale" value="Vendita" list="dlCausali"><datalist id="dlCausali"><option value="Vendita"><option value="Conto visione"><option value="Conto lavorazione"><option value="Reso"><option value="Comodato d'uso"></datalist></label>
        <label class="f">Trasporto a cura del<select data-d="trasportatore"><option>Mittente</option><option>Destinatario</option><option>Vettore</option></select></label>
        <label class="f">Data<input type="date" data-d="data" value="${new Date().toISOString().slice(0,10)}"></label>
        <label class="f">Numero colli<input data-d="colli" inputmode="numeric" placeholder="es. 3"></label>
        <label class="f">Peso<input data-d="peso" placeholder="es. 45 kg"></label>
        <label class="f">Aspetto dei beni<input data-d="aspetto" placeholder="es. Scatole"></label>
        <label class="f span3">Destinazione (se diversa dalla sede del cliente)<textarea data-d="destinazione" rows="2" placeholder="Indirizzo di consegna"></textarea></label>
        <label class="f span3">Note sul DDT<input data-d="note" placeholder="Facoltative"></label>
      </div>
      <div class="foot"><button class="btn" data-x="no" type="button">Annulla</button><button class="btn fic" data-x="ok" type="button">Crea DDT in Fatture in Cloud</button></div></div>`);
    L.addEventListener("click", async e => {
      const x = e.target.closest("[data-x]"); if (!x) return;
      if (x.dataset.x === "no") return closeLayer();
      const scelte = [];
      $$("tr[data-i]", L).forEach(tr => {
        if (!$('[data-k="si"]', tr).checked) return;
        const {r} = righe[+tr.dataset.i], q = num($('[data-k="qta"]', tr).value);
        if (q > 0) scelte.push({id:r.id, codice:r.codice || "", descr:r.descr || r.codice, qta:q, um:$('[data-k="um"]', tr).value.trim(), costo:num(r.costo), prezzo:num(r.prezzo)});
      });
      if (!scelte.length) return toast("Spunta almeno una riga con quantità");
      const dati = {}; $$("[data-d]", L).forEach(i => dati[i.dataset.d] = i.value.trim());
      x.disabled = true; x.textContent = "Creazione del DDT…";
      try{
        if (S.dirty || o.isNew) await saveOffer();
        if (S.dirty || o.isNew) throw new Error("Salva l'offerta prima di fare il DDT.");
        const r = await chiamaFic(Object.assign({azione:"ddt", offerta_id:o.id, righe:scelte}, dati));
        D().push({id:r.id, numero:r.numero, data:r.data, url:r.url, righe:scelte.map(s => ({id:s.id, qta:s.qta}))});
        S.dirty = true; await saveOffer(); info(); closeLayer();
        toast(`DDT ${r.numero} creato: ${r.righe} righe, ${r.a_magazzino} scaricate dal magazzino${r.cliente_creato ? " (cliente aggiunto in anagrafica)" : ""}`);
      }catch(err){ x.disabled = false; x.textContent = "Crea DDT in Fatture in Cloud"; toast(spiegaPermessi(errMsg(err))); }
    });
  });

  W.onLoad.push(info);
  if (S.offer) info();
})();
