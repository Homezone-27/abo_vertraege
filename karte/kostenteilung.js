// Kostenteilung – zweite Karte zur Integration abo_vertraege (Quelltext, Bau siehe README in diesem Ordner).
// Kachel mit Pop-up: Jahrestabelle, Abrechnung je Person, GiroCode, Drucken, PDF, E-Mail.
// Einstellungen kommen aus dem Attribut "kostenteilung" der Liste, Kontodaten über WebSocket.
import qrcode from "qrcode-generator";
const MONATE = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
const ABR = { monatlich: 12, "vierteljährlich": 4, "halbjährlich": 2, "jährlich": 1 };
const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const euro = (n) => n.toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
const rund = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

function parse(item) {
  const o = { name: item.summary || "", preis: 0, abr: "", raten: 0, verl: false, person: "", zahlt: "", geteilt: false, eigen: "", ab: -1 };
  (item.description || "").split(" · ").forEach((s) => {
    let r;
    if ((r = /^([\d.]+(?:,\d+)?) €$/.exec(s))) o.preis = parseFloat(r[1].replace(/\./g, "").replace(",", "."));
    else if (s in ABR) o.abr = s;
    else if ((r = /^(\d+) Abbuchungen im Jahr$/.exec(s))) o.raten = Number(r[1]);
    else if (/^verlängert um /.test(s)) o.verl = true;
    else if ((r = /^Person (.+)$/.exec(s))) o.person = r[1];
    else if ((r = /^zahlt (.+)$/.exec(s))) o.zahlt = r[1];
    else if ((r = /^geteilt(?: \((.+)\))?$/.exec(s))) { o.geteilt = true; o.eigen = r[1] || ""; }
    else if ((r = /^Abbuchung ab (.+)$/.exec(s))) o.ab = MONATE.indexOf(r[1]);
  });
  return o;
}
// "Max: 2, Anna: 1" -> { Max: 2, Anna: 1 }, null bei Unsinn
function anteile(text) {
  const o = {};
  for (const t of text.split(/[,;]/)) {
    if (!t.trim()) continue;
    const [n, z = ""] = t.split(":").map((x) => x.trim());
    const w = z ? Number(z) : 1;
    if (!n || n in o || !(w >= 0)) return null;
    o[n] = w;
  }
  return Object.values(o).some((w) => w > 0) ? o : null;
}
const prozent = (n) => (n * 100).toLocaleString("de-DE", { maximumFractionDigits: 1 }) + " %";
function ibanOk(iban) {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  if (iban.startsWith("DE") && iban.length !== 22) return false;
  let rest = 0;
  for (const c of iban.slice(4) + iban.slice(0, 4)) for (const z of String(parseInt(c, 36))) rest = (rest * 10 + Number(z)) % 97;
  return rest === 1;
}
// Weitere Konten bekommen genau, was sie zahlen. Was Personen schon selbst bezahlt haben, wird nur über das Hauptkonto ausgeglichen.
function berechne(items, { anteile: standard, konto, konten = [] }, heute) {
  const personen = Object.keys(standard), namen = konten.map((k) => k.name);
  const teil = (a, p) => (a[p] || 0) / Object.values(a).reduce((x, y) => x + y, 0);
  const zeilen = [], fehler = [];
  items.filter((i) => i.status !== "completed").forEach((i) => {
    const v = parse(i);
    if (!v.geteilt || (i.due && i.due < heute && !v.verl)) return;
    if (!v.preis || !v.abr) return fehler.push(`${v.name}: Preis oder Abrechnung fehlt`);
    if (![...personen, konto, ...namen].includes(v.zahlt)) return fehler.push(v.zahlt ? `${v.name}: „${v.zahlt}“ gehört nicht zur Kostenteilung` : `${v.name}: „Zahlt“ ist nicht ausgewählt`);
    const eigen = v.eigen ? anteile(v.eigen) : standard;
    if (!eigen || Object.keys(eigen).some((p) => !personen.includes(p))) return fehler.push(`${v.name}: Eigene Aufteilung passt nicht zu den Personen`);
    const n = (v.abr === "monatlich" && v.raten) || ABR[v.abr];
    let monate = null;
    if (n === 12) monate = MONATE.map(() => v.preis);
    else if (v.abr === "monatlich") { if (v.ab >= 0) monate = MONATE.map((_, m) => ((m - v.ab + 12) % 12 < n ? v.preis : 0)); }
    else if (v.ab >= 0) monate = MONATE.map((_, m) => ((m - v.ab + 12) % (12 / n) === 0 ? v.preis : 0));
    zeilen.push({ ...v, anteile: eigen, monate, jahr: v.preis * n, monatlich: v.abr === "monatlich", takt: v.raten ? `${v.raten}x im Jahr` : v.abr });
  });
  // Gleichnamige Einträge (z. B. zwei Mitgliedschaften) über die Person unterscheiden
  zeilen.map((z) => zeilen.filter((y) => y.name === z.name).length > 1 && z.person).forEach((p, i) => { if (p) zeilen[i].titel = `${zeilen[i].name} (${p})`; });
  zeilen.forEach((z) => { z.name = (z.titel || z.name) + (z.eigen ? " *" : ""); });
  const summe = (l) => l.reduce((a, z) => a + z.jahr, 0);
  const jahr = summe(zeilen);
  const genutzt = konten.filter((k) => zeilen.some((z) => z.zahlt === k.name));
  const anKonto = (p, k) => {
    const l = zeilen.filter((z) => z.zahlt === k.name), wer = (k.ueberweiser || []).filter((x) => personen.includes(x));
    if (!wer.length) return l.reduce((a, z) => a + z.jahr * teil(z.anteile, p), 0) / 12;
    if (!wer.includes(p)) return 0;
    const g = wer.reduce((a, x) => a + standard[x], 0);
    return (summe(l) / 12) * (g ? standard[p] / g : 1 / wer.length);
  };
  const je = personen.map((p) => {
    const eigene = zeilen.filter((z) => z.zahlt === p);
    const soll = zeilen.reduce((a, z) => a + z.jahr * teil(z.anteile, p), 0) / 12;
    const direkt = summe(eigene.filter((z) => z.monatlich)) / 12;
    const umgelegt = summe(eigene.filter((z) => !z.monatlich)) / 12;
    const gesamt = rund(soll - direkt - umgelegt);
    const weitere = genutzt.map((k) => ({ konto: k.name, betrag: rund(anKonto(p, k)) }));
    const rest = rund(gesamt - weitere.reduce((a, w) => a + w.betrag, 0));
    return { name: p, teil: teil(standard, p), direkt, umgelegt, summe: direkt + umgelegt, jahr: summe(eigene), soll, gesamt, weitere, rest, ziele: [...weitere, { konto, betrag: rest }].filter((w) => w.betrag > 0) };
  });
  const gleich = !zeilen.some((z) => z.eigen) && new Set(Object.values(standard)).size === 1;
  const ausnahmen = zeilen.filter((z) => z.eigen).map((z) => `${z.name.replace(/ \*$/, "")}: ${Object.keys(z.anteile).map((p) => `${p} ${prozent(teil(z.anteile, p))}`).join(", ")}`);
  const sollZeilen = gleich ? [["Pro Person im Monat", je[0].soll]] : je.map((x) => [`Anteil ${x.name} im Monat`, x.soll]);
  return { zeilen, fehler, jahr, gleich, ausnahmen, sollZeilen, je, mehr: genutzt.length > 0, konto, gruppen: [...personen, konto, ...namen], personen };
}
// Zeilen "wohin überweist x wie viel" für Bildschirm, Druck und PDF; true = hervorheben
function ueberweisungen(b, x) {
  if (!b.mehr) return [x.rest >= 0 ? ["Überweisen im Monat", x.rest, true] : ["Bekommt im Monat zurück", -x.rest, true]];
  const l = x.weitere.filter((w) => w.betrag > 0).map((w) => [`An ${w.konto}`, w.betrag, false]);
  if (x.rest > 0) l.push([`An ${b.konto}`, x.rest, false]);
  if (x.rest < 0) l.push([`Zurück von ${b.konto}`, -x.rest, false]);
  l.push(x.rest < 0 ? ["Unterm Strich im Monat", x.gesamt, true] : ["Überweisen im Monat", x.gesamt, true]);
  return l;
}
function giroCode({ name, iban, betrag, zweck }) {
  const text = ["BCD", "002", "1", "SCT", "", name.slice(0, 70), iban, "EUR" + betrag.toFixed(2), "", "", zweck.slice(0, 140)].join("\n");
  qrcode.stringToBytes = (t) => [...new TextEncoder().encode(t)];
  const q = qrcode(0, "M");
  q.addData(text, "Byte");
  q.make();
  return q;
}
function giro(daten) {
  const q = giroCode(daten);
  const n = q.getModuleCount();
  let d = "";
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
  return `<svg class="qr" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges" role="img" aria-label="QR-Code für die Überweisung"><path fill="#fff" d="M0 0h${n + 8}v${n + 8}H0z"/><path fill="#000" d="${d}"/></svg>`;
}

// Kleiner PDF-Erzeuger: eine A4-Seite quer (mit mehreren Konten bei Platzmangel zwei) mit den Standardschriften, ohne fremde Bibliothek
const BREITEN = [[278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,350,556,350,222,556,333,1000,556,556,333,1000,667,333,1000,350,611,350,350,222,222,333,333,350,556,1000,333,1000,500,333,944,350,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500],[278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,350,556,350,278,556,500,1000,556,556,333,1000,667,333,1000,350,611,350,350,278,278,500,500,350,556,1000,333,1000,556,333,944,350,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556]];
const CP = { "€": 128, "‚": 130, "„": 132, "…": 133, "‘": 145, "’": 146, "“": 147, "”": 148, "•": 149, "–": 150, "—": 151, "™": 153 };
const cp = (t) => [...String(t).normalize("NFC")].map((c) => { const n = CP[c] || c.codePointAt(0); return n < 256 && n >= 32 && (n < 127 || n > 159 || CP[c]) ? n : 63; });
const breite = (t, g, f) => cp(t).reduce((s, n) => s + BREITEN[f][n - 32], 0) * g / 1000;
const kurz = (t, g, f, max) => { if (breite(t, g, f) <= max) return t; let k = t; while (k && breite(k + "…", g, f) > max) k = k.slice(0, -1); return k + "…"; };

function pdf(b, ziel) {
  const W = 841.89, H = 595.28, R = 28, voll = W - 2 * R, personen = b.personen, seiten = [[]];
  let z = seiten[0];
  const gruppen = b.gruppen.map((n) => ({ n, t: `${n} zahlt`, l: b.zeilen.filter((x) => x.zahlt === n).sort((x, y) => x.name.localeCompare(y.name, "de")) })).filter((g) => g.l.length);
  const proReihe = Math.min(3, personen.length), reihen = Math.ceil(personen.length / proReihe);
  const bB = (voll - (proReihe - 1) * 10) / proReihe, jeZeile = Math.max(1, Math.floor((bB - 12) / 108));
  const textH = 17 + Math.max(...b.je.map((x) => 6 * 12.5 + ueberweisungen(b, x).reduce((s, w) => s + (w[2] ? 17 : 12.5), 0))) + 8;
  const boxH = b.mehr ? textH + Math.ceil(Math.max(...b.je.map((x) => x.ziele.filter((w) => ziel(x, w)).length)) / jeZeile) * 124 : 122;
  const tabH = 26 + 15 + gruppen.reduce((s, g) => s + 19 + (g.l.length + 1) * 14, 0) + 33 + b.sollZeilen.length * 14 + b.ausnahmen.length * 10 + 18 + b.fehler.length * 11;
  const platz = H - 2 * R, je = reihen * (boxH + 6), zwei = b.mehr && platz / (tabH + je) < 0.8, f = (n) => +n.toFixed(2);
  let k = Math.min(1, platz / (tabH + (zwei ? 0 : je)));
  let y = H - R;
  const text = (t, x, yy, g = 8.5, fett = 0, rechts = false) => {
    const xx = rechts ? x - breite(t, g * k, fett) : x;
    z.push(`BT /F${fett + 1} ${f(g * k)} Tf ${f(xx)} ${f(yy)} Td <${cp(t).map((n) => n.toString(16).padStart(2, "0")).join("")}> Tj ET`);
  };
  const linie = (x1, x2, yy) => z.push(`0.75 G 0.5 w ${f(x1)} ${f(yy)} m ${f(x2)} ${f(yy)} l S`);
  const flaeche = (x, yy, w, h, farbe) => z.push(`${farbe} rg ${f(x)} ${f(yy)} ${f(w)} ${f(h)} re f 0 g`);
  const GELB = "1 0.95 0", GRUEN = "0.56 0.75 0.3";
  const namB = 165, gesB = 62, mB = (voll - namB - gesB) / 12, mx = (m) => R + namB + (m + 1) * mB - 4, gx = W - R - 4;
  const titel = (t) => {
    y -= 16 * k; text(t, R, y, 16, 1);
    text(`Stand ${new Date().toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" })}`, R + breite(t, 16 * k, 1) + 12, y, 9);
    y -= 10 * k;
  };
  titel("Kostenteilung");
  const zeile = (h, malen, x1 = R, x2 = W - R) => { y -= h * k; malen(y + 4 * k); linie(x1, x2, y); };
  b.fehler.forEach((t) => { y -= 11 * k; text("Nicht mitgerechnet: " + t, R, y + 3 * k, 8); });
  zeile(15, (u) => { text("Eintrag", R + 4, u, 8.5, 1); MONATE.forEach((m, i) => text(m, mx(i), u, 8.5, 1, true)); text("Gesamt", gx, u, 8.5, 1, true); });
  gruppen.forEach((g) => {
    zeile(19, (u) => text(g.t, R + 4, u, 9.5, 1));
    g.l.forEach((x) => zeile(14, (u) => {
      text(kurz(x.name, 8.5 * k, 0, namB - 8), R + 4, u);
      if (x.monate) x.monate.forEach((m, i) => m && text(euro(m), mx(i), u, 8.5, 0, true));
      else text(`${x.takt} ${euro(x.preis)}, erste Abbuchung nicht eingetragen`, R + namB + 20, u);
      if (personen.includes(g.n)) flaeche(W - R - gesB + 4, y, gesB - 4, 14 * k, x.monatlich ? GELB : GRUEN);
      text(euro(x.jahr), gx, u, 8.5, 1, true);
    }));
    zeile(14, (u) => {
      text("Summe", R + 4, u, 8.5, 1);
      if (g.l.every((x) => x.monate)) MONATE.forEach((_, i) => text(euro(g.l.reduce((s, x) => s + x.monate[i], 0)), mx(i), u, 8.5, 1, true));
      text(euro(g.l.reduce((s, x) => s + x.jahr, 0)), gx, u, 8.5, 1, true);
    });
  });
  [["Alles zusammen", b.jahr, 19], ["Pro Monat", b.jahr / 12, 14], ...b.sollZeilen.map(([t, v]) => [t, v, 14])].forEach(([t, v, h]) => zeile(h, (u) => { text(t, R + 4, u, 8.5, 1); text(euro(v), gx, u, 8.5, 1, true); }));
  y -= 12 * k;
  flaeche(R, y - 2 * k, 9 * k, 9 * k, GELB); text("wird jeden Monat abgebucht", R + 12 * k, y, 7.5);
  flaeche(R + 125 * k, y - 2 * k, 9 * k, 9 * k, GRUEN); text("wird auf den Monat umgelegt", R + 137 * k, y, 7.5);
  b.ausnahmen.forEach((t) => { y -= 10 * k; text(kurz("* Eigene Aufteilung: " + t, 7.5 * k, 0, voll), R, y, 7.5); });
  if (zwei) { z = []; seiten.push(z); y = H - R; k = Math.min(1, platz / (32 + je)); titel("Überweisungen im Monat"); }
  y -= 6 * k;
  b.je.forEach((x, i) => {
    const sp = i % proReihe, x0 = R + sp * (bB + 10), oben = y - Math.floor(i / proReihe) * (boxH + 6) * k, rand = x0 + bB - (b.mehr ? 8 : 118 * k);
    z.push(`0.6 G 0.8 w ${f(x0)} ${f(oben - boxH * k)} ${f(bB)} ${f(boxH * k)} re S`);
    let u = oben - 17 * k;
    text(kurz(b.gleich ? x.name : `${x.name} (${prozent(x.teil)})`, 12 * k, 1, rand - x0 - 8), x0 + 8, u, 12, 1);
    const paar = (t, v, g = 8.5, fett = 0) => { u -= (g > 9 ? 17 : 12.5) * k; if (g > 9) linie(x0 + 8, rand, u + 12 * k); text(kurz(t, g * k, fett, rand - x0 - 12 - breite(v, g * k, fett)), x0 + 8, u, g, fett); text(v, rand, u, g, fett, true); };
    paar("Monatliche Abbuchungen", euro(x.direkt)); paar("Umgelegte Beträge", euro(x.umgelegt)); paar("Zahlt selbst im Monat", euro(x.summe)); paar("Soll im Monat", euro(x.soll));
    ueberweisungen(b, x).forEach(([t, v, dick]) => (dick ? paar(t, euro(v), 10.5, 1) : paar(t, euro(v))));
    paar("Zahlt selbst im Jahr", euro(x.jahr)); paar("Anteil im Jahr", euro(x.soll * 12));
    x.ziele.map((w) => ziel(x, w)).filter(Boolean).forEach((d, nr) => {
      const q = giroCode(d), n = q.getModuleCount(), s = 100 * k / n;
      const qx = b.mehr ? x0 + 8 + (nr % jeZeile) * (bB - 12) / jeZeile : x0 + bB - 108 * k;
      const qy = b.mehr ? oben - (textH + Math.floor(nr / jeZeile) * 124) * k : oben - 7 * k;
      z.push("0 g");
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) { let e = c; while (e + 1 < n && q.isDark(r, e + 1)) e++; z.push(`${(qx + c * s).toFixed(3)} ${(qy - (r + 1) * s).toFixed(3)} ${((e - c + 1) * s).toFixed(3)} ${s.toFixed(3)} re`); c = e; }
      z.push("f");
      const mitte = (t, unten, fett = 0) => { const u1 = kurz(t, 6.5 * k, fett, 104 * k); text(u1, qx + 50 * k - breite(u1, 6.5 * k, fett) / 2, qy - unten * k, 6.5, fett); };
      if (b.mehr) mitte(`${d.konto}: ${euro(d.betrag)}`, 108, 1);
      const ende = `, …${d.iban.slice(-4)}`;
      mitte(kurz(`An ${d.name}`, 6.5 * k, 0, 102 * k - breite(ende, 6.5 * k, 0)) + ende, b.mehr ? 116 : 110);
    });
  });
  const teile = ["<</Type/Catalog/Pages 2 0 R/Lang(de-DE)>>", `<</Type/Pages/Kids[${seiten.map((_, i) => `${6 + 2 * i} 0 R`).join(" ")}]/Count ${seiten.length}>>`, ...["Helvetica", "Helvetica-Bold"].map((n) => `<</Type/Font/Subtype/Type1/BaseFont/${n}/Encoding/WinAnsiEncoding>>`), "<</Title(Kostenteilung)>>"];
  seiten.forEach((l, i) => {
    const inhalt = l.join("\n");
    teile.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${W} ${H}]/Contents ${7 + 2 * i} 0 R/Resources<</Font<</F1 3 0 R/F2 4 0 R>>>>>>`, `<</Length ${inhalt.length}>>stream\n${inhalt}\nendstream`);
  });
  let aus = "%PDF-1.4\n";
  const pos = teile.map((t, i) => { const p = aus.length; aus += `${i + 1} 0 obj\n${t}\nendobj\n`; return p; });
  const xref = aus.length;
  aus += `xref\n0 ${teile.length + 1}\n0000000000 65535 f \n${pos.map((p) => String(p).padStart(10, "0") + " 00000 n \n").join("")}trailer<</Size ${teile.length + 1}/Root 1 0 R/Info 5 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(aus);
}

const CSS = `
ha-card{display:flex;align-items:center;gap:12px;padding:10px 12px;cursor:pointer;min-height:56px;box-sizing:border-box}
ha-card:focus-visible{outline:2px solid var(--primary-color)}
.ic{width:36px;height:36px;border-radius:50%;display:grid;place-items:center;color:var(--primary-color);background:rgba(var(--rgb-primary-color,3,169,244),.18);flex:none}
.t{font-weight:500;font-size:14px}.s{font-size:12px;color:var(--secondary-text-color)}
dialog{width:min(1500px,96vw);max-width:none;max-height:94vh;padding:0;border:none;border-radius:16px;background:var(--ha-dialog-surface-background,var(--primary-background-color,#fff));color:var(--primary-text-color);box-shadow:0 8px 40px rgba(0,0,0,.45)}
dialog::backdrop{background:rgba(0,0,0,.6)}
.kopf{position:sticky;top:0;left:0;z-index:4;display:flex;align-items:center;justify-content:space-between;padding:14px 20px;background:inherit;border-bottom:1px solid var(--divider-color)}
.kopf h2{margin:0;font-size:20px;font-weight:500}.inh{padding:16px 20px 24px}
button{font:inherit;font-size:14px;padding:8px 14px;border:1px solid var(--divider-color);border-radius:8px;background:transparent;color:var(--primary-text-color);cursor:pointer}
button.p{background:var(--primary-color);border-color:var(--primary-color);color:var(--text-primary-color,#fff)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px;font-variant-numeric:tabular-nums}
th,td{padding:6px 8px;text-align:right;white-space:nowrap;border-bottom:1px solid var(--divider-color)}
th:first-child,td:first-child{text-align:left;position:sticky;left:0;background:var(--ha-dialog-surface-background,var(--primary-background-color,#fff));max-width:220px;overflow:hidden;text-overflow:ellipsis}
tr.g td{font-weight:700;font-size:14px;padding-top:14px}tr.sum td{font-weight:700}.fix,.uml{font-weight:600;color:#111}.fix{background:#fff200}.uml{background:#8fbf4d}
.leg{font-size:12px;color:var(--secondary-text-color);margin:8px 0 20px}.leg b{padding:1px 6px;border-radius:4px;color:#111}
.pers{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px}
.box{border:1px solid var(--divider-color);border-radius:12px;padding:16px}.box h3{margin:0 0 8px;font-size:17px}.box h3 small{font-weight:400;color:var(--secondary-text-color)}
.z{display:flex;justify-content:space-between;gap:12px;padding:4px 0;font-size:14px;font-variant-numeric:tabular-nums}.z.gr{font-size:17px;font-weight:700;border-top:1px solid var(--divider-color);margin-top:6px;padding-top:10px}
.qr{display:block;width:220px;max-width:100%;margin:14px auto 6px;border-radius:8px}.hint{font-size:12px;color:var(--secondary-text-color);text-align:center}
.qrs{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px 16px;margin-top:14px}.qrs figure{margin:0;text-align:center}.qrs figcaption{font-size:14px;font-weight:600}.qrs .qr{width:190px;margin:6px auto}
.klein section{border:1px solid var(--divider-color);border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:12px}.klein section h3{margin:0;font-size:15px;font-weight:500;display:flex;justify-content:space-between;align-items:center;gap:8px}
.warn{border-left:4px solid var(--warning-color,#ffa600);padding:8px 12px;margin:0 0 16px;font-size:13px}
.kn{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end}
.klein{width:min(440px,94vw)}.klein form{display:flex;flex-direction:column;gap:14px;padding:20px}.klein h2{margin:0;font-size:19px;font-weight:500}.klein p{margin:0;font-size:13px;color:var(--secondary-text-color)}
.klein label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--secondary-text-color)}
.klein input{font:inherit;font-size:16px;padding:10px;border:1px solid var(--divider-color);border-radius:8px;background:transparent;color:var(--primary-text-color)}
.klein:has(.mail){width:min(680px,96vw)}.klein textarea{font:inherit;font-size:14px;padding:10px;border:1px solid var(--divider-color);border-radius:8px;background:transparent;color:var(--primary-text-color);resize:vertical}
.klein fieldset{border:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:6px 18px}.klein legend{font-size:12px;color:var(--secondary-text-color);padding:0 0 4px}.klein .wahl{flex-direction:row;align-items:center;gap:8px;font-size:15px;color:var(--primary-text-color);min-height:32px}.wahl input{width:20px;height:20px;margin:0}
.klein iframe{width:100%;height:320px;border:1px solid var(--divider-color);border-radius:8px}.klein label span{font-size:14px;color:var(--primary-text-color)}button:disabled{opacity:.6}
.breit{width:100%}.breit+p{margin-top:5px}
.err{color:var(--error-color,#c62828);font-size:13px}.err:empty{display:none}
@media(max-width:600px){dialog:not(.klein){width:100vw;max-height:100vh;border-radius:0}.inh{padding:12px}}`;

const DRUCK = `@page{size:A4 landscape;margin:10mm}*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
html,body{margin:0;background:#fff;color:#000;font-family:Arial,Helvetica,sans-serif}h1{font-size:15pt;margin:0 0 2mm}h1 small{font-size:9pt;font-weight:400;margin-left:3mm}
table{border-collapse:collapse;width:100%;font-size:8.5pt;font-variant-numeric:tabular-nums}th,td{padding:.9mm 1.4mm;text-align:right;white-space:nowrap;border-bottom:.2mm solid #bbb}th:first-child,td:first-child{text-align:left}
tr.g td{font-weight:700;padding-top:2mm}tr.sum td,th{font-weight:700}.fix{background:#fff200;font-weight:700}.uml{background:#8fbf4d;font-weight:700}
.leg{font-size:7.5pt;margin:1.5mm 0 3mm}.leg b{padding:0 1mm}.warn{font-size:8pt;border-left:1mm solid #f90;padding-left:2mm;margin-bottom:2mm}
.pers{display:grid;grid-template-columns:repeat(auto-fit,minmax(110mm,1fr));gap:4mm}.box{position:relative;border:.3mm solid #999;border-radius:2mm;padding:3mm 45mm 3mm 3mm;min-height:46mm}.box h3{margin:0 0 1mm;font-size:11pt}
.z{display:flex;justify-content:space-between;font-size:8.5pt;padding:.5mm 0}.z.gr{font-size:10.5pt;font-weight:700;border-top:.2mm solid #999;margin-top:.5mm;padding-top:1mm}
.qr{position:absolute;right:3mm;top:2mm;width:38mm}.hint{position:absolute;right:3mm;top:40mm;width:38mm;font-size:6pt;text-align:center;line-height:1.1}.hint button,.hint .lang{display:none}
.box.mehr{padding:3mm}.qrs{display:flex;flex-wrap:wrap;gap:2mm 5mm;margin-top:2mm}.qrs figure{margin:0;width:36mm;text-align:center}.qrs figcaption{font-size:7pt;font-weight:700}.qrs .qr,.qrs .hint{position:static;width:36mm}`;

class AboVertraegeKostenteilungCard extends HTMLElement {
  static getStubConfig(hass) {
    const e = Object.keys(hass.states).find((id) => id.startsWith("todo.") && hass.states[id].attributes.abo_vertraege);
    return { entity: e || "todo.abos_vertrage" };
  }
  setConfig(c) {
    if (!c.entity) throw new Error("entity fehlt (todo-Liste von Abos & Verträge)");
    if (this._c && this._c.entity !== c.entity) this._abmelden();
    this._c = c;
    this._konto = { inhaber: "", iban: "", zweck: "", weitere: [] };
    this._items = null;
    if (!this.shadowRoot) {
      this.attachShadow({ mode: "open" }).innerHTML = `<style>${CSS}</style><ha-card role="button" tabindex="0"></ha-card><dialog><div class="kopf"><h2>Kostenteilung</h2><div class="kn"><button data-p>Drucken</button><button data-s>PDF und E-Mail</button><button data-k>Kontodaten</button><button data-x>Schließen</button></div></div><div class="inh"></div></dialog><dialog class="klein"></dialog>`;
      this._karte = this.shadowRoot.querySelector("ha-card");
      this._dlg = this.shadowRoot.querySelector("dialog");
      this._inh = this.shadowRoot.querySelector(".inh");
      this._karte.addEventListener("click", () => this._auf());
      this._karte.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this._auf(); } });
      this.shadowRoot.querySelector("[data-x]").addEventListener("click", () => this._dlg.close());
      this._dlg.addEventListener("click", (e) => { if (e.target === this._dlg) this._dlg.close(); });
      this._kto = this.shadowRoot.querySelector(".klein");
      this.shadowRoot.querySelector("[data-p]").addEventListener("click", () => this._drucken());
      this.shadowRoot.querySelector("[data-s]").addEventListener("click", () => this._pdfAuf());
      this.shadowRoot.querySelector("[data-k]").addEventListener("click", () => this._ktoAuf());
      this._inh.addEventListener("click", (e) => { if (e.target.closest("[data-k]")) this._ktoAuf(); });
      this._kto.addEventListener("submit", (e) => { e.preventDefault(); if (e.target.elements.iban) this._speichern(e); else if (e.target.elements.betreff) this._senden(e.target); });
      this._kto.addEventListener("close", () => { if (this._url) { URL.revokeObjectURL(this._url); this._url = null; } });
      this._kto.addEventListener("click", (e) => { if (e.target === this._kto || e.target.closest("[data-ab]")) this._kto.close(); else if (e.target.closest("[data-neu]")) this._kontoNeu(); else if (e.target.closest("[data-weg]")) e.target.closest("section").remove(); else if (e.target.closest("[data-sp]")) { this._sichern(this._datei()); this._kto.close(); } else if (e.target.closest("[data-en]")) { this._entwurf(); this._kto.close(); } else if (e.target.closest("[data-ha]")) this._mailAuf(); else if (e.target.closest("[data-an]")) this._sichern(this._anhang); else if (e.target.closest("[data-ma]")) this._mail(); });
    }
    this._malen();
  }
  set hass(h) {
    const alt = this._hass;
    this._hass = h;
    const st = (x) => x && x.states[this._c.entity];
    // Nach dem Neuladen der Integration (z. B. Einstellungen geändert) gilt das alte Abonnement nicht mehr
    const da = !!st(h) && st(h).state !== "unavailable";
    if (this._da === false && da) this._abmelden();
    this._da = da;
    if (!this._sub) this._abo();
    if (!alt || JSON.stringify(st(alt) && st(alt).attributes.kostenteilung) !== JSON.stringify(st(h) && st(h).attributes.kostenteilung)) this._malen();
  }
  // { anteile: { Name: Zahl }, konto: "Name" } oder null, wenn in der Integration ausgeschaltet
  get _teilung() {
    const s = this._hass && this._hass.states[this._c.entity], t = s && s.attributes.kostenteilung;
    return t && Object.keys(t.anteile || {}).length > 1 ? t : null;
  }
  _abmelden() { if (this._sub) { this._sub.then((u) => u()).catch(() => {}); this._sub = null; } }
  connectedCallback() { if (this._hass && !this._sub) this._abo(); }
  disconnectedCallback() {
    this._abmelden();
    if (this._rahmen) { this._rahmen.remove(); this._rahmen = null; }
    if (this._kto && this._kto.open) this._kto.close();
    if (this._dlg && this._dlg.open) this._dlg.close();
  }
  _abo() {
    if (!this.isConnected) return;
    this._sub = this._hass.connection.subscribeMessage((m) => { this._items = m.items || []; this._malen(); }, { type: "todo/item/subscribe", entity_id: this._c.entity });
    this._sub.catch(() => { this._karte.textContent = "Liste konnte nicht geladen werden"; });
  }
  _ws(befehl, daten) { return this._hass.callWS({ type: `abo_vertraege/${befehl}`, ...daten }); }
  async _auf() {
    if (!this._items || !this._teilung) return;
    this._malen(true);
    this._dlg.showModal();
    try { this._konto = await this._ws("konto/lesen", { entity_id: this._c.entity }); this._malen(); } catch (_) { /* ohne Kontodaten nur kein QR-Code */ }
    try { this._ziele = await this._ws("mail/ziele"); } catch (_) { this._ziele = []; }
  }
  async _speichern(e) {
    e.preventDefault();
    const err = this._kto.querySelector(".err"), knopf = this._kto.querySelector("button.p");
    const lesen = (s) => {
      const w = (n) => s.querySelector(`[name=${n}]`).value.trim();
      return { inhaber: w("inhaber"), iban: w("iban").replace(/\s/g, "").toUpperCase(), zweck: w("zweck") };
    };
    const [erste, ...rest] = this._kto.querySelectorAll("section");
    const haupt = lesen(erste);
    const weitere = rest.map((s) => ({ id: s.dataset.id, name: s.querySelector("[name=name]").value.trim(), ...lesen(s), ueberweiser: [...s.querySelectorAll("[name=wer]:checked")].map((x) => x.value) }));
    const falsch = [{ name: this._teilung.konto, ...haupt }, ...weitere].find((k) => k.iban && !ibanOk(k.iban));
    err.textContent = weitere.some((k) => !k.name) ? "Bitte jedem Konto einen Namen geben."
      : falsch ? `Die IBAN von „${falsch.name}“ stimmt nicht, bitte noch einmal prüfen.`
      : weitere.some((k) => !k.ueberweiser.length) ? "Bitte bei jedem Konto mindestens eine Person auswählen, die überweist." : "";
    if (err.textContent) { err.scrollIntoView({ block: "nearest" }); return; }
    knopf.disabled = true;
    try {
      this._konto = await this._ws("konten/speichern", { entity_id: this._c.entity, haupt, weitere });
      this._kto.close();
      this._malen(true);
    } catch (x) { err.textContent = x.message || String(x); err.scrollIntoView({ block: "nearest" }); }
    knopf.disabled = false;
  }
  _rechnen() {
    const n = new Date(), p2 = (v) => String(v).padStart(2, "0");
    return berechne(this._items, this._teilung, `${n.getFullYear()}-${p2(n.getMonth() + 1)}-${p2(n.getDate())}`);
  }
  // Eigene Druckseite in einem unsichtbaren Rahmen, auf eine A4-Seite quer verkleinert
  _drucken() {
    const app = window.externalApp || window.externalAppV2 || (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.externalBus);
    if (app) {
      if (!this._inh.querySelector("[data-app]")) this._inh.insertAdjacentHTML("afterbegin", `<div class="warn" data-app>Drucken geht nicht in der Home-Assistant-App. Öffne die Seite bitte im Browser.</div>`);
      this._dlg.scrollTop = 0;
      return;
    }
    if (this._rahmen) this._rahmen.remove();
    const b = this._rechnen(), f = document.createElement("iframe");
    f.setAttribute("aria-hidden", "true");
    f.tabIndex = -1;
    f.style.cssText = "position:fixed;left:-400mm;top:0;width:277mm;height:190mm;border:0";
    f.srcdoc = `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Kostenteilung</title><style>${DRUCK}</style></head><body><div id="s"><h1>Kostenteilung <small>Stand ${new Date().toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" })}</small></h1>${this._tabelle(b)}<div id="u">${this._abrechnung(b)}</div></div></body></html>`;
    f.addEventListener("load", () => {
      const d = f.contentDocument, max = 188 * 96 / 25.4, breit = 276 * 96 / 25.4;
      const einpassen = (s) => {
        let z = 1;
        for (let i = 0; i < 12; i++) {
          s.style.zoom = z;
          s.style.width = breit / z + "px";
          const m = s.getBoundingClientRect(), faktor = Math.min(1, max / m.height, breit / Math.max(breit, s.scrollWidth * z));
          if (faktor > 0.999) break;
          z *= faktor * 0.995;
        }
        return z;
      };
      // Mit mehreren Konten würde eine Seite zu klein: Überweisungen auf eine zweite Seite
      if (einpassen(d.getElementById("s")) < 0.8 && b.mehr) {
        const u = d.getElementById("u");
        u.style.breakBefore = "page";
        d.body.append(u);
        einpassen(d.getElementById("s"));
        einpassen(u);
      }
      f.contentWindow.focus();
      f.contentWindow.print();
    });
    this._rahmen = f;
    document.body.append(f);
  }
  _malen(immer) {
    if (!this._karte) return;
    const icon = `<div class="ic"><svg viewBox="0 0 24 24" width="22" height="22"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20m1 2.07A8 8 0 0 1 19.93 11H13zM4 12a8 8 0 0 1 7-7.93v8.34l5.9 5.9A8 8 0 0 1 4 12m14.3 4.9L14.42 13h5.51a8 8 0 0 1-1.63 3.9"/></svg></div>`;
    if (!this._items) { this._karte.innerHTML = `${icon}<div><div class="t">Kostenteilung</div><div class="s">Wird geladen …</div></div>`; return; }
    if (!this._teilung) {
      this._karte.innerHTML = `${icon}<div><div class="t">Kostenteilung</div><div class="s">Ausgeschaltet. Einschalten unter Geräte &amp; Dienste → Abos &amp; Verträge → Konfigurieren</div></div>`;
      if (this._dlg.open) this._dlg.close();
      return;
    }
    const b = this._rechnen();
    this._karte.innerHTML = `${icon}<div><div class="t">Kostenteilung</div><div class="s">${[b.zeilen.length ? b.je.map((x) => `${esc(x.name)} ${x.gesamt < 0 ? `bekommt ${euro(-x.gesamt)}` : euro(x.gesamt)}`).join(" · ") + " im Monat" : "", b.fehler.length ? `${b.fehler.length} nicht mitgerechnet` : ""].filter(Boolean).join(" · ") || "Noch keine geteilten Einträge"}</div></div>`;
    if (!immer && !this._dlg.open) return;
    this._inh.innerHTML = this._tabelle(b) + this._abrechnung(b);
  }
  _tabelle(b) {
    const gruppe = (name, titel) => {
      const l = b.zeilen.filter((z) => z.zahlt === name).sort((x, y) => x.name.localeCompare(y.name, "de"));
      if (!l.length) return "";
      const rows = l.map((z) => `<tr><td title="${esc(z.name)}">${esc(z.name)}</td>${z.monate ? z.monate.map((m) => `<td>${m ? euro(m) : ""}</td>`).join("") : `<td colspan="12" style="text-align:center">${esc(z.takt)} ${euro(z.preis)}, erste Abbuchung nicht eingetragen</td>`}<td class="${!b.personen.includes(name) ? "" : z.monatlich ? "fix" : "uml"}">${euro(z.jahr)}</td></tr>`).join("");
      const voll = l.every((z) => z.monate);
      const ms = MONATE.map((_, m) => l.reduce((s, z) => s + (z.monate ? z.monate[m] : 0), 0));
      return `<tr class="g"><td colspan="14">${esc(titel)}</td></tr>${rows}<tr class="sum"><td>Summe</td>${ms.map((m) => `<td>${voll ? euro(m) : ""}</td>`).join("")}<td>${euro(l.reduce((s, z) => s + z.jahr, 0))}</td></tr>`;
    };
    const warn = b.fehler.length ? `<div class="warn">Nicht mitgerechnet:<br>${b.fehler.map(esc).join("<br>")}</div>` : "";
    if (!b.zeilen.length) return `${warn}<p>Noch keine Einträge mit Kostenteilung. Stelle sie in der Liste über „Ändern“ ein.</p>`;
    return `${warn}<div class="scroll"><table><thead><tr><th>Eintrag</th>${MONATE.map((m) => `<th>${m}</th>`).join("")}<th>Gesamt</th></tr></thead><tbody>${b.gruppen.map((n) => gruppe(n, `${n} zahlt`)).join("")}
      <tr class="g sum"><td>Alles zusammen</td><td colspan="12"></td><td>${euro(b.jahr)}</td></tr><tr class="sum"><td>Pro Monat</td><td colspan="12"></td><td>${euro(b.jahr / 12)}</td></tr>${b.sollZeilen.map(([t, v]) => `<tr class="sum"><td>${esc(t)}</td><td colspan="12"></td><td>${euro(v)}</td></tr>`).join("")}</tbody></table></div>
      <div class="leg"><b class="fix">Gelb</b> wird jeden Monat abgebucht, <b class="uml">Grün</b> wird auf den Monat umgelegt.${b.ausnahmen.length ? `<br>* Eigene Aufteilung: ${b.ausnahmen.map(esc).join("; ")}` : ""}</div>`;
  }
  _abrechnung(b) {
    if (!b.zeilen.length) return "";
    return `<div class="pers">${b.je.map((x) => {
      const daten = x.ziele.map((w) => this._ziel(x, w)), hinweis = (d) => `An ${esc(d.name)}, IBAN endet auf ${esc(d.iban.slice(-4))}`;
      const lang = "Mit der Banking-App scannen, am besten als Dauerauftrag anlegen";
      let qr = "";
      if (!b.mehr && daten[0]) qr = giro(daten[0]) + `<div class="hint">${hinweis(daten[0])}<span class="lang"><br>${lang}</span></div>`;
      else if (daten.some(Boolean)) qr = `<div class="qrs">${daten.filter(Boolean).map((d) => `<figure><figcaption>${esc(d.konto)}: ${euro(d.betrag)}</figcaption>${giro(d)}<div class="hint">${hinweis(d)}</div></figure>`).join("")}</div><div class="hint"><span class="lang">${lang}</span></div>`;
      if (daten.some((d) => !d)) qr += `<div class="hint" style="margin-top:14px"><button class="p" data-k>Kontodaten für QR-Code eingeben</button></div>`;
      const z = (t, v, k = "") => `<div class="z ${k}"><span>${t}</span><span>${v}</span></div>`;
      return `<div class="box${b.mehr ? " mehr" : ""}"><h3>${esc(x.name)}${b.gleich ? "" : ` <small>${prozent(x.teil)}</small>`}</h3>${z("Monatliche Abbuchungen", euro(x.direkt))}${z("Umgelegte Beträge", euro(x.umgelegt))}${z("Zahlt selbst im Monat", euro(x.summe))}${z("Soll im Monat", euro(x.soll))}${ueberweisungen(b, x).map(([t, v, dick]) => z(esc(t), euro(v), dick ? "gr" : "")).join("")}${z("Zahlt selbst im Jahr", euro(x.jahr))}${z("Anteil im Jahr", euro(x.soll * 12))}${qr}</div>`;
    }).join("")}</div>`;
  }
  _ziel(x, w) {
    const k = w.konto === this._teilung.konto ? this._konto : (this._konto.weitere || []).find((y) => y.name === w.konto);
    return k && k.inhaber && ibanOk(k.iban) ? { konto: w.konto, name: k.inhaber, iban: k.iban, betrag: w.betrag, zweck: `${k.zweck || w.konto} ${x.name}` } : null;
  }
  _datei() {
    const n = new Date(), p2 = (v) => String(v).padStart(2, "0");
    return new File([pdf(this._rechnen(), (x, w) => this._ziel(x, w))], `Kostenteilung_${n.getFullYear()}-${p2(n.getMonth() + 1)}-${p2(n.getDate())}.pdf`, { type: "application/pdf" });
  }
  _teilbar() { try { return !!(navigator.canShare && navigator.canShare({ files: [new File(["x"], "x.pdf", { type: "application/pdf" })] })); } catch (_) { return false; } }
  _pdfAuf() {
    const ha = (this._ziele || []).length > 0, teilbar = this._teilbar(), handy = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
    const knopf = (attr, titel, hinweis, haupt) => `<div><button type="button" class="breit ${haupt ? "p" : ""}" ${attr}>${titel}</button><p>${hinweis}</p></div>`;
    this._kto.innerHTML = `<form><h2>PDF und E-Mail</h2>${ha ? knopf("data-ha", "Über Home Assistant senden", "Die PDF hängt automatisch an. Du siehst vorher alles und kannst es ändern.", true) : ""}${handy ? "" : knopf("data-en", "Outlook-Entwurf mit PDF", "Lädt einen Entwurf herunter. Öffne ihn per Klick auf den Download: Text und PDF sind schon drin, du trägst nur den Empfänger ein.", !ha)}${teilbar ? knopf("data-ma", "Teilen", "Öffnet das Teilen-Menü des Geräts mit der PDF.", handy && !ha) : knopf("data-ma", "Anderes E-Mail-Programm", "Speichert die PDF und öffnet eine neue E-Mail. Die PDF hängst du selbst an.", handy && !ha)}${knopf("data-sp", "Nur PDF speichern", "Tabelle, Abrechnung und QR-Codes im Format A4.")}<div class="kn"><button type="button" data-ab>Abbrechen</button></div></form>`;
    this._kto.showModal();
  }
  // Vorschau vor dem Versand über die SMTP-Integration; gesendet wird erst mit "Jetzt senden"
  _mailAuf() {
    this._anhang = this._datei();
    this._url = URL.createObjectURL(this._anhang);
    const einer = this._ziele.length === 1;
    this._kto.innerHTML = `<form class="mail"><h2>E-Mail prüfen und senden</h2><fieldset><legend>An</legend>${this._ziele.map((z) => `<label class="wahl"><input type="checkbox" name="an" value="${esc(z.entity_id)}" ${einer ? "checked" : ""}>${esc(z.name)}</label>`).join("")}</fieldset><label>Betreff<input name="betreff" maxlength="200" value="Kostenteilung"></label><label>Text<textarea name="text" rows="${Math.min(16, this._mailtext().split("\n").length)}" maxlength="10000">${esc(this._mailtext())}</textarea></label><label>Anhang<span>${esc(this._anhang.name)}</span></label>${navigator.pdfViewerEnabled ? `<iframe title="Vorschau der PDF" src="${this._url}#toolbar=0&view=FitH"></iframe>` : `<button type="button" data-an>PDF ansehen</button>`}<div class="err" role="alert"></div><div class="kn"><button type="button" data-ab>Abbrechen</button><button class="p">Jetzt senden</button></div></form>`;
  }
  async _senden(form) {
    const err = form.querySelector(".err"), knopf = form.querySelector("button.p");
    const empfaenger = [...form.querySelectorAll("[name=an]:checked")].map((x) => x.value), betreff = form.elements.betreff.value.trim();
    err.textContent = !empfaenger.length ? "Bitte mindestens einen Empfänger auswählen." : !betreff ? "Bitte einen Betreff eintragen." : "";
    if (err.textContent || knopf.disabled) return;
    knopf.disabled = true;
    knopf.textContent = "Wird gesendet …";
    try {
      let t = "";
      for (const n of new Uint8Array(await this._anhang.arrayBuffer())) t += String.fromCharCode(n);
      const e = await this._ws("mail/senden", { entity_id: this._c.entity, empfaenger, betreff, text: form.elements.text.value, dateiname: this._anhang.name, pdf: btoa(t) });
      if (!form.isConnected) return;
      form.innerHTML = `<h2>${e.gesendet.length ? "E-Mail gesendet" : "E-Mail nicht gesendet"}</h2>${e.gesendet.length ? `<p>An ${esc(e.gesendet.join(", "))}</p>` : ""}${e.fehler.map((f) => `<div class="err">${esc(f.name)}: ${esc(f.meldung)}</div>`).join("")}<div class="kn"><button type="button" class="p" data-ab>Schließen</button></div>`;
    } catch (x) {
      err.textContent = "Senden fehlgeschlagen: " + (x.message || x);
      knopf.disabled = false;
      knopf.textContent = "Jetzt senden";
    }
  }
  _mailtext() {
    const b = this._rechnen();
    const zeilen = b.je.map((x) => (b.mehr
      ? `${x.name}:\n${ueberweisungen(b, x).map(([t, v]) => `- ${t}: ${euro(v)}`).join("\n")}\n`
      : x.rest >= 0 ? `${x.name} überweist ${euro(x.rest)} im Monat` : `${x.name} bekommt ${euro(-x.rest)} im Monat zurück`));
    return `Hallo,\n\nanbei die aktuelle Kostenteilung.\n\n${zeilen.join("\n")}\n`;
  }
  // E-Mail-Entwurf als .eml; "X-Unsent: 1" lässt Outlook ihn als neue, noch nicht gesendete E-Mail öffnen
  async _entwurf() {
    const datei = this._datei();
    const b64 = (bytes) => { let t = ""; for (const n of bytes) t += String.fromCharCode(n); return btoa(t).replace(/(.{76})(?=.)/g, "$1\r\n"); };
    const text = b64(new TextEncoder().encode(this._mailtext().replace(/\n/g, "\r\n")));
    const anhang = b64(new Uint8Array(await datei.arrayBuffer())), g = "=_kostenteilung_" + Date.now();
    const eml = ["X-Unsent: 1", "To: ", "Subject: Kostenteilung", "MIME-Version: 1.0", `Content-Type: multipart/mixed; boundary="${g}"`, "", `--${g}`, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", text, `--${g}`, `Content-Type: application/pdf; name="${datei.name}"`, "Content-Transfer-Encoding: base64", `Content-Disposition: attachment; filename="${datei.name}"`, "", anhang, `--${g}--`, ""].join("\r\n");
    this._sichern(new File([eml], datei.name.replace(/\.pdf$/, ".eml"), { type: "message/rfc822" }));
  }
  _sichern(datei) {
    const a = document.createElement("a"), url = URL.createObjectURL(datei);
    a.href = url;
    a.download = datei.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  async _mail() {
    const datei = this._datei(), titel = "Kostenteilung", text = this._mailtext();
    if (this._teilbar()) {
      try { await navigator.share({ files: [datei], title: titel, text }); this._kto.close(); return; }
      catch (e) { if (e.name === "AbortError") return; }
    }
    this._sichern(datei);
    const l = document.createElement("a");
    l.href = `mailto:?subject=${encodeURIComponent(titel)}&body=${encodeURIComponent(text.replace(/\n/g, "\r\n"))}`;
    setTimeout(() => l.click(), 400);
    this._kto.close();
  }
  _kontoFelder(k) {
    const feld = (t, n, m, w, h = "") => `<label>${t}<input name="${n}" maxlength="${m}" autocomplete="off" value="${esc(w)}">${h}</label>`;
    return `${feld("Kontoinhaber", "inhaber", 70, k.inhaber)}${feld("IBAN", "iban", 42, k.iban.replace(/(.{4})(?=.)/g, "$1 "))}${feld("Verwendungszweck", "zweck", 100, k.zweck, "<span>Der Name der Person wird angehängt.</span>")}`;
  }
  _kontoWeiteres(k) {
    const wer = Object.keys(this._teilung.anteile), an = (k.ueberweiser || []).filter((p) => wer.includes(p));
    return `<section data-id="${esc(k.id)}"><h3>Weiteres Konto<button type="button" data-weg>Entfernen</button></h3><label>Name<input name="name" maxlength="50" autocomplete="off" placeholder="z. B. Hausverwaltung" value="${esc(k.name)}"></label>${this._kontoFelder(k)}<fieldset><legend>Wer überweist dorthin?</legend>${wer.map((p) => `<label class="wahl"><input type="checkbox" name="wer" value="${esc(p)}" ${!an.length || an.includes(p) ? "checked" : ""}>${esc(p)}</label>`).join("")}</fieldset><p>Sind alle ausgewählt, überweist jeder seinen Anteil. Überweist nur eine Person, wird das über das Hauptkonto ausgeglichen.</p></section>`;
  }
  _kontoNeu() {
    this._kto.querySelector("[data-neu]").insertAdjacentHTML("beforebegin", this._kontoWeiteres({ id: "", name: "", inhaber: "", iban: "", zweck: "", ueberweiser: [] }));
    const s = [...this._kto.querySelectorAll("section")].pop();
    s.querySelector("[name=name]").focus();
    s.scrollIntoView({ block: "nearest" });
  }
  _ktoAuf() {
    this._kto.innerHTML = `<form><h2>Kontodaten</h2><p>Auf diese Konten gehen die Überweisungen aus den QR-Codes.</p><section><h3>${esc(this._teilung.konto)} (Hauptkonto)</h3>${this._kontoFelder(this._konto)}</section>${(this._konto.weitere || []).map((k) => this._kontoWeiteres(k)).join("")}<button type="button" data-neu>Konto hinzufügen</button><div class="err" role="alert"></div><div class="kn"><button type="button" data-ab>Abbrechen</button><button class="p" type="submit">Speichern</button></div></form>`;
    this._kto.showModal();
  }
  getCardSize() { return 1; }
  getGridOptions() { return { columns: "full", rows: "auto" }; }
}
// Home Assistant ersetzt beim Start die Registrierung für eigene Elemente. Wer sich vorher anmeldet,
// geht verloren ("Konfigurationsfehler") – deshalb warten, bis die Oberfläche bereit ist.
const anmelden = () => {
  if (!customElements.get("abo-vertraege-kostenteilung-card")) customElements.define("abo-vertraege-kostenteilung-card", AboVertraegeKostenteilungCard);
};
Promise.race([customElements.whenDefined("home-assistant"), new Promise((r) => setTimeout(r, 10000))]).then(anmelden);
window.customCards = window.customCards || [];
window.customCards.push({ type: "abo-vertraege-kostenteilung-card", name: "Kostenteilung (Abos & Verträge)", description: "Wer zahlt was: Tabelle, Abrechnung je Person, QR-Code, Druck, PDF und E-Mail", preview: false });
