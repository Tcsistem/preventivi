/* ======================================================================
   Manodopera: persone × giorni × ore al giorno × tariffa oraria.
   Ogni lavorazione diventa UNA riga dell'offerta (quantità 1, prezzo = totale):
   in stampa compare solo il totale, mai la tariffa oraria né le ore.
   Facoltativo: costo orario interno (per il margine, non stampato).
   Le lavorazioni si salvano con l'offerta (parametri.mano).
   ====================================================================== */
(function(){
  "use strict";
  const {S, $, uid, num, eur, n2, inN, esc, toast, markDirty, renderRighe, update} = window.WX;
  const M = () => { const P = S.offer.parametri; if (!Array.isArray(P.mano)) P.mano = []; return P.mano; };
  const ore = m => num(m.persone) * num(m.giorni) * num(m.ore);
  const tot = m => Math.round(ore(m) * num(m.tariffa) * 100) / 100;
  const testo = m => {
    const base = (m.descr || "Manodopera").trim();
    if (!m.dettaglio) return base;
    const p = num(m.persone), g = num(m.giorni);
    return `${base}\n${n2(p)} ${p === 1 ? "tecnico" : "tecnici"} per ${n2(g)} ${g === 1 ? "giorno" : "giorni"}`;
  };
  const riga = m => S.offer.righe.find(r => r.mano === m.id);

  // crea o aggiorna la riga dell'offerta collegata alla lavorazione
  function applica(m){
    let r = riga(m);
    if (!r){ r = {id:uid(), tipo:"libera", fonte:"", codice:"", periodo:"", listino:"", modo:"ric", mano:m.id}; S.offer.righe.push(r); }
    const c = Math.round(ore(m) * num(m.costo) * 100) / 100;
    Object.assign(r, {descr:testo(m), qta:1, um:r.um || "a corpo", prezzo:tot(m), costo:c || "", perc: c ? Math.round((tot(m)/c - 1) * 10000) / 100 : ""});
    renderRighe(); update(); markDirty();
  }

  function render(){
    const L = M(), box = $("#moList");
    if (!L.length){ box.innerHTML = `<p class="hint" style="margin:0">Premi “+ Lavorazione” per calcolare la manodopera: il totale entra nell'offerta come una sola riga.</p>`; return; }
    box.innerHTML = `<div class="tablewrap"><table class="list mo"><thead><tr>
        <th style="min-width:150px">Lavorazione (testo in stampa)</th><th class="r">Persone</th><th class="r">Giorni</th><th class="r" title="Ore al giorno">Ore/g</th>
        <th class="r" title="Tariffa oraria al cliente (non stampata)">€/ora</th><th class="r int" title="Quanto costa a te un ora (facoltativo, non stampato)">Costo/ora</th><th class="r">Ore</th><th class="r">Totale</th></tr></thead><tbody>
      ${L.map((m, i) => { const r = riga(m), agg = r && Math.abs(num(r.prezzo) - tot(m)) < .005 && r.descr === testo(m);
        return `<tr data-i="${i}">
        <td><input class="inp" data-k="descr" value="${esc(m.descr)}" placeholder="Es. Installazione e cablaggio rack">
          <div class="mo-act"><label class="mini"><input type="checkbox" data-k="dettaglio"${m.dettaglio?" checked":""}> in stampa scrivi persone e giorni</label>
          <button class="btn sm ${agg ? "" : "primary"}" data-a="applica" type="button">${r ? (agg ? "✓ In offerta" : "Aggiorna riga") : "Metti in offerta"}</button>
          <button class="btn sm ghost danger" data-a="via" type="button" title="Togli la lavorazione">✕</button></div></td>
        <td class="r"><input class="inp n" data-k="persone" inputmode="decimal" value="${esc(inN(m.persone))}"></td>
        <td class="r"><input class="inp n" data-k="giorni" inputmode="decimal" value="${esc(inN(m.giorni))}"></td>
        <td class="r"><input class="inp n" data-k="ore" inputmode="decimal" value="${esc(inN(m.ore))}"></td>
        <td class="r"><input class="inp n" data-k="tariffa" inputmode="decimal" value="${esc(inN(m.tariffa))}"></td>
        <td class="r int"><input class="inp n" data-k="costo" inputmode="decimal" value="${esc(inN(m.costo))}" placeholder="—" title="Facoltativo: quanto costa a te un'ora (serve per il margine, non si stampa)"></td>
        <td class="r" data-o="ore">${n2(ore(m))}</td>
        <td class="r"><b data-o="tot">${eur(tot(m))}</b></td>
</tr>`; }).join("")}
      </tbody></table></div>`;
  }
  function ricalcolaRiga(tr, m){
    tr.querySelector('[data-o="ore"]').textContent = n2(ore(m));
    tr.querySelector('[data-o="tot"]').textContent = eur(tot(m));
    const b = tr.querySelector('[data-a="applica"]'), r = riga(m);
    if (r){ b.textContent = "Aggiorna riga"; b.classList.add("primary"); }
  }

  $("#moAdd").addEventListener("click", () => {
    const t = (S.settings && S.settings.tariffe) || {};
    M().push({id:uid(), descr:"Manodopera installazione e configurazione", persone:2, giorni:1, ore:8, tariffa:num(t.ora) || 35, costo:"", dettaglio:true});
    render(); markDirty();
    const tr = $("#moList tr[data-i]:last-child"); tr && tr.querySelector('[data-k="descr"]').select();
  });
  $("#moList").addEventListener("input", e => {
    const k = e.target.dataset.k, tr = e.target.closest("tr[data-i]"); if (!k || !tr) return;
    const m = M()[+tr.dataset.i];
    m[k] = k === "dettaglio" ? e.target.checked : (k === "descr" ? e.target.value : num(e.target.value));
    ricalcolaRiga(tr, m); markDirty();
  });
  $("#moList").addEventListener("change", e => { if (e.target.dataset.k === "dettaglio"){ const tr = e.target.closest("tr[data-i]"); const m = M()[+tr.dataset.i]; m.dettaglio = e.target.checked; ricalcolaRiga(tr, m); markDirty(); } });
  $("#moList").addEventListener("click", e => {
    const b = e.target.closest("[data-a]"); if (!b) return;
    const i = +b.closest("tr[data-i]").dataset.i, m = M()[i];
    if (b.dataset.a === "applica"){
      if (!(tot(m) > 0)) return toast("Compila persone, giorni, ore e tariffa");
      applica(m); render(); toast(`Manodopera in offerta: ${eur(tot(m))}`);
    }
    if (b.dataset.a === "via"){
      const r = riga(m);
      if (r && confirm("Togliere anche la riga collegata dall'offerta?")){ S.offer.righe.splice(S.offer.righe.indexOf(r), 1); renderRighe(); update(); }
      else if (r) delete r.mano;
      M().splice(i, 1); render(); markDirty();
    }
  });
  // se la riga collegata viene eliminata dall'offerta, la lavorazione torna "da mettere in offerta"
  $("#tbRighe").addEventListener("click", () => setTimeout(render, 0));

  window.WX.onLoad.push(render);
  if (S.offer) render();
})();
