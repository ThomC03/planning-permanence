"use strict";

// ====== Version ======
const VERSION = "TC3";

// ====== Compte admin intégré ======
// Hash PBKDF2 impossible à précalculer sans le mot de passe : l'admin reste
// vérifié en SHA-256 legacy (mot de passe à 2 chiffres, voir README).
const ADMIN_NOM = "admin";
const ADMIN_SALT = "planning-permanence-admin";
const ADMIN_HASH = "bd6e8b2c58f3a9344cd65ee2f337b9358eb9707ee5c0a060785422c829460d06";
const ADMIN_ID = "__admin__";

const sb = (typeof SUPABASE_URL !== "undefined" && SUPABASE_URL && typeof SUPABASE_ANON_KEY !== "undefined" && SUPABASE_ANON_KEY)
  ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;
const MODE = sb ? "partagé (Supabase)" : "local (ce navigateur)";
const LS_DATA = "planning_permanence_v4";
const LS_SESSION = "planning_permanence_session";

const DOW = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"];

let currentUser = null;
let cache = { users: [], dispos: [], besoins: {}, plannings: {}, planningDates: {}, verrous: [] };
let dispoSet = new Set();
let state = { mois: new Date().toISOString().slice(0, 7), dispoTab: 0, planningMois: null, dispoEdit: false };
let lastRes = null;
let busy = false;

// ====== Utilitaires ======
const PBKDF2_ITER = 100000;
async function hashPassword(password, salt) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: enc.encode(salt), iterations: PBKDF2_ITER, hash: "SHA-256" }, key, 256);
  return Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, "0")).join("");
}
// Ancien algorithme (SHA-256(salt::mdp)) : lu uniquement pour migrer les comptes existants.
async function legacyHash(password, salt) {
  const data = new TextEncoder().encode(salt + "::" + password);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}
function randomSalt() { return crypto.getRandomValues(new Uint32Array(4)).join("-"); }
function uid() { return crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random().toString(36).slice(2); }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function toast(text, isErr) {
  const c = document.getElementById("toasts");
  const t = document.createElement("div");
  t.className = "toast" + (isErr ? " err" : "");
  t.textContent = text;
  c.appendChild(t);
  setTimeout(() => t.classList.add("show"), 10);
  setTimeout(() => { t.classList.remove("show"); setTimeout(() => t.remove(), 300); }, 5000);
}
function showMsg(el, text, isErr) {
  el.textContent = text;
  el.className = "msg " + (isErr ? "err" : "ok");
  setTimeout(() => { el.className = "msg"; }, 6000);
}
function iso(d) { return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }
function daysOfMonth(ym) {
  const [y, m] = ym.split("-").map(Number);
  const days = [];
  let d = new Date(y, m - 1, 1);
  while (d.getFullYear() === y && d.getMonth() === m - 1) { days.push(new Date(d)); d = new Date(y, m - 1, d.getDate() + 1); }
  return days;
}
function moisLabel(ym) {
  const [y, m] = ym.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
}
function shiftMonth(ym, delta) {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}
function rebuildDispoSet() {
  dispoSet = new Set(cache.dispos.map(d => d.permanent_id + "|" + d.date));
}
function hasDispo(pid, date) { return dispoSet.has(pid + "|" + date); }

// ====== Stockage ======
function loadLocal() {
  try {
    const s = JSON.parse(localStorage.getItem(LS_DATA));
    if (s) {
      cache.users = s.users || []; cache.dispos = s.dispos || [];
      cache.besoins = s.besoins || {}; cache.plannings = s.plannings || {};
      cache.planningDates = s.planningDates || {};
      cache.verrous = s.verrous || [];
    }
  } catch (e) {}
}
function saveLocal() {
  localStorage.setItem(LS_DATA, JSON.stringify(cache));
}
async function loadAll() {
  const spin = document.getElementById("loadSpin");
  spin.style.display = "";
  try {
    if (sb) {
      const [u, d, b, p, v] = await Promise.all([
        sb.from("permanents").select("id, nom, admin, no_we, only_we, min_we, paired, max_days, commentaire"),
        sb.from("dispos").select("id, permanent_id, date"),
        sb.from("besoins").select("date, valeur"),
        sb.from("plannings").select("mois, contenu, updated_at"),
        sb.from("verrous").select("permanent_id, mois")
      ]);
      const err = u.error || d.error || b.error || p.error || v.error;
      if (err) { toast("Erreur de lecture : " + err.message, true); return; }
      cache.users = u.data;
      cache.dispos = d.data;
      cache.besoins = {};
      for (const r of b.data) cache.besoins[r.date] = r.valeur;
      cache.plannings = {};
      cache.planningDates = {};
      for (const r of p.data) { cache.plannings[r.mois] = r.contenu; cache.planningDates[r.mois] = r.updated_at; }
      cache.verrous = v.data;
    } else {
      loadLocal();
    }
    rebuildDispoSet();
  } finally {
    spin.style.display = "none";
  }
}

// ====== Authentification ======
async function findUserByName(nom) {
  if (sb) {
    const res = await sb.from("permanents").select("*").eq("nom", nom).maybeSingle();
    if (res.error) throw new Error(res.error.message);
    return res.data;
  }
  return cache.users.find(u => u.nom === nom) || null;
}
async function doLogin() {
  const nom = document.getElementById("loginName").value.trim();
  const pass = document.getElementById("loginPass").value;
  const msg = document.getElementById("loginMsg");
  if (!nom || !pass) return showMsg(msg, "Saisissez votre nom et votre mot de passe.", true);
  try {
    if (nom.toLowerCase() === ADMIN_NOM) {
      if (await legacyHash(pass, ADMIN_SALT) !== ADMIN_HASH) return showMsg(msg, "Nom ou mot de passe incorrect.", true);
      currentUser = { id: ADMIN_ID, nom: ADMIN_NOM, admin: true };
      return finishLogin();
    }
    const user = await findUserByName(nom);
    if (!user) return showMsg(msg, "Nom ou mot de passe incorrect.", true);
    let ok = await hashPassword(pass, user.salt) === user.mdp_hash;
    if (!ok && await legacyHash(pass, user.salt) === user.mdp_hash) {
      // Migration transparente de l'ancien hash SHA-256 vers PBKDF2
      const newSalt = randomSalt();
      const newHash = await hashPassword(pass, newSalt);
      if (sb) {
        await sb.from("permanents").update({ mdp_hash: newHash, salt: newSalt }).eq("id", user.id);
      } else {
        user.mdp_hash = newHash; user.salt = newSalt; saveLocal();
      }
      user.mdp_hash = newHash; user.salt = newSalt;
      ok = true;
    }
    if (!ok) return showMsg(msg, "Nom ou mot de passe incorrect.", true);
    currentUser = user;
    finishLogin();
  } catch (e) { showMsg(msg, "Erreur : " + e.message, true); }
}
async function doRegister() {
  const nom = document.getElementById("regName").value.trim();
  const p1 = document.getElementById("regPass").value;
  const p2 = document.getElementById("regPass2").value;
  const msg = document.getElementById("registerMsg");
  if (nom.toLowerCase() === ADMIN_NOM) return showMsg(msg, "Ce nom est réservé.", true);
  if (nom.length < 2) return showMsg(msg, "Le nom doit contenir au moins 2 caractères.", true);
  if (!/^\d{2}$/.test(p1)) return showMsg(msg, "Le mot de passe doit être composé de 2 chiffres.", true);
  if (p1 !== p2) return showMsg(msg, "Les deux mots de passe ne correspondent pas.", true);
  try {
    if (await findUserByName(nom)) return showMsg(msg, "Ce nom est déjà pris.", true);
    const salt = randomSalt();
    const hash = await hashPassword(p1, salt);
    const c = { no_we: false, only_we: false, min_we: false, paired: false, max_days: 0 };
    if (sb) {
      const res = await sb.from("permanents").insert({ nom, mdp_hash: hash, salt, admin: false, ...c }).select("id, nom, admin, no_we, only_we, min_we, paired, max_days, commentaire").single();
      if (res.error) throw new Error(res.error.message);
      currentUser = res.data;
    } else {
      currentUser = { id: uid(), nom, mdp_hash: hash, salt, admin: false, ...c, commentaire: "" };
      cache.users.push(currentUser);
      saveLocal();
    }
    finishLogin();
  } catch (e) { showMsg(msg, "Erreur : " + e.message, true); }
}
function finishLogin() {
  localStorage.setItem(LS_SESSION, currentUser.id);
  enterApp();
}
async function tryRestoreSession() {
  const id = localStorage.getItem(LS_SESSION);
  if (!id) return false;
  if (id === ADMIN_ID) { currentUser = { id: ADMIN_ID, nom: ADMIN_NOM, admin: true }; enterApp(); return true; }
  if (sb) {
    const res = await sb.from("permanents").select("id, nom, admin, no_we, only_we, min_we, paired, max_days, commentaire").eq("id", id).maybeSingle();
    if (res.error || !res.data) return false;
    currentUser = res.data;
  } else {
    loadLocal();
    currentUser = cache.users.find(u => u.id === id) || null;
    if (!currentUser) return false;
  }
  enterApp();
  return true;
}
function logout() {
  localStorage.removeItem(LS_SESSION);
  location.reload();
}

// ====== Interface ======
function enterApp() {
  document.getElementById("authView").style.display = "none";
  document.getElementById("appView").style.display = "";
  document.getElementById("btnLogout").style.display = "";
  document.getElementById("btnRefresh").style.display = "";
  document.getElementById("userBadge").textContent = currentUser.nom + (currentUser.admin ? " (admin)" : "");
  const adm = !!currentUser.admin;
  document.getElementById("lblMois").style.display = "";
  document.getElementById("zoneAdmin").style.display = adm ? "" : "none";
  document.getElementById("tabBoutique").style.display = adm ? "" : "none";
  document.getElementById("tabContraintes").style.display = adm ? "" : "none";
  document.getElementById("tabResultat").style.display = adm ? "" : "none";
  document.getElementById("tabPlanning").style.display = "";
  document.getElementById("btnRegen").style.display = adm ? "" : "none";
  document.getElementById("mois").value = state.mois;
  showTab("dispos");
  refresh();
}
function showTab(name) {
  document.querySelectorAll("#navTabs button").forEach(x => x.classList.toggle("active", x.dataset.tab === name));
  document.querySelectorAll(".panel").forEach(x => x.classList.toggle("active", x.id === "panel-" + name));
}
async function refresh() {
  await loadAll();
  renderAll();
}
function renderAll() {
  const adm = !!currentUser.admin;
  const days = daysOfMonth(state.mois);
  document.getElementById("btnMoisLabel").textContent = moisLabel(state.mois);
  if (adm) renderCal(document.getElementById("calBoutique"), days, "boutique");
  renderDispoPanel(adm, days);
  if (adm) renderContraintes();
  renderPlanningTab();
}
function renderDispoPanel(adm, days) {
  const list = adm ? cache.users.filter(u => u.id !== ADMIN_ID) : [currentUser];
  const tabs = document.getElementById("dispoTabs");
  tabs.innerHTML = "";
  if (adm) {
    const lbl = document.createElement("span");
    lbl.className = "legend";
    lbl.textContent = "Permanents : ";
    tabs.appendChild(lbl);
  }
  list.forEach((p, i) => {
    const b = document.createElement("button");
    b.textContent = p.nom;
    if (i === state.dispoTab) b.classList.add("active");
    b.onclick = () => { state.dispoTab = i; state.dispoEdit = false; renderAll(); };
    tabs.appendChild(b);
  });
  const who = list[state.dispoTab] || list[0];
  const verrouZone = document.getElementById("zoneVerrou");
  verrouZone.innerHTML = "";
  document.getElementById("dispoIntro").innerHTML = adm
    ? '<p class="legend">Disponibilités de <b>' + esc(who ? who.nom : "") + '</b> pour ' + esc(moisLabel(state.mois)) + '.</p>'
    : '<p class="legend">Cliquez sur vos jours <b>disponibles</b> pour ' + esc(moisLabel(state.mois)) + ' (par défaut : aucun). Un second clic annule.</p>';
  if (who) {
    const locked = isLocked(who.id, state.mois);
    if (!adm) {
      if (locked) {
        const s = document.createElement("span");
        s.className = "verrou";
        s.textContent = "🔒 Disponibilités verrouillées pour " + moisLabel(state.mois);
        verrouZone.appendChild(s);
      } else {
        const b = document.createElement("button");
        b.className = "secondaire";
        b.textContent = "🔒 Verrouiller mes disponibilités de " + moisLabel(state.mois);
        b.onclick = () => lockMonth(currentUser.id, state.mois);
        verrouZone.appendChild(b);
        const h = document.createElement("span");
        h.className = "legend";
        h.textContent = "Une fois verrouillé, vous ne pourrez plus modifier ce mois.";
        verrouZone.appendChild(h);
      }
    } else {
      const bEdit = document.createElement("button");
      bEdit.className = "secondaire";
      bEdit.textContent = state.dispoEdit ? "🔒 Quitter le mode édition" : "✏️ Modifier les dispos de " + who.nom;
      bEdit.onclick = () => {
        if (!state.dispoEdit && !confirm("Activer le mode édition sur les disponibilités de " + who.nom + " pour " + moisLabel(state.mois) + " ?\nChaque clic sur un jour modifiera ses disponibilités.")) return;
        state.dispoEdit = !state.dispoEdit;
        renderAll();
      };
      verrouZone.appendChild(bEdit);
      const h = document.createElement("span");
      h.className = "legend";
      h.textContent = state.dispoEdit
        ? "Mode édition actif : les clics modifient les disponibilités de " + who.nom + "."
        : "Mode lecture seule (garde-fou anti-misclick) : cliquez sur « Modifier » pour éditer.";
      verrouZone.appendChild(h);
    }
    renderCal(document.getElementById("calDispo"), days, "dispo", who, adm ? !state.dispoEdit : locked);
    document.getElementById("zoneCom").style.display = "";
    const txt = document.getElementById("txtCom");
    if (document.activeElement !== txt) txt.value = who.commentaire || "";
    txt.readOnly = adm;
  } else {
    document.getElementById("calDispo").innerHTML = "<p class='legend'>Aucun permanent inscrit pour le moment.</p>";
    document.getElementById("zoneCom").style.display = "none";
  }
}

// ====== Verrous ======
function isLocked(personId, mois) {
  return cache.verrous.some(v => v.permanent_id === personId && v.mois === mois);
}
async function lockMonth(personId, mois) {
  if (!confirm("Verrouiller définitivement vos disponibilités de " + moisLabel(mois) + " ? Vous ne pourrez plus les modifier (seul l'admin le peut).")) return;
  await setLock(personId, mois, true);
}
async function setLock(personId, mois, locked) {
  if (busy) return;
  busy = true;
  try {
    if (sb) {
      if (locked) {
        const res = await sb.from("verrous").upsert({ permanent_id: personId, mois }, { onConflict: "permanent_id,mois" });
        if (res.error) throw new Error(res.error.message);
      } else {
        const res = await sb.from("verrous").delete().eq("permanent_id", personId).eq("mois", mois);
        if (res.error) throw new Error(res.error.message);
      }
    }
    if (locked) { if (!isLocked(personId, mois)) cache.verrous.push({ permanent_id: personId, mois }); }
    else cache.verrous = cache.verrous.filter(v => !(v.permanent_id === personId && v.mois === mois));
    if (!sb) saveLocal();
    renderAll();
  } catch (e) { toast("Erreur : " + e.message, true); }
  finally { busy = false; }
}
async function setLockAll(mois, locked) {
  const users = cache.users.filter(u => u.id !== ADMIN_ID);
  if (!users.length) return;
  if (!confirm((locked ? "Verrouiller" : "Déverrouiller") + " les disponibilités de " + users.length + " permanent(s) pour " + moisLabel(mois) + " ?")) return;
  if (busy) return;
  busy = true;
  try {
    if (sb) {
      if (locked) {
        const rows = users.map(u => ({ permanent_id: u.id, mois }));
        const res = await sb.from("verrous").upsert(rows, { onConflict: "permanent_id,mois" });
        if (res.error) throw new Error(res.error.message);
      } else {
        const res = await sb.from("verrous").delete().eq("mois", mois);
        if (res.error) throw new Error(res.error.message);
      }
    }
    if (locked) for (const u of users) if (!isLocked(u.id, mois)) cache.verrous.push({ permanent_id: u.id, mois });
    else cache.verrous = cache.verrous.filter(v => v.mois !== mois);
    if (!sb) saveLocal();
    renderAll();
  } catch (e) { toast("Erreur : " + e.message, true); }
  finally { busy = false; }
}

// ====== Calendrier ======
function makeCell(d, extraClass) {
  const cell = document.createElement("div");
  cell.className = "cell" + (extraClass ? " " + extraClass : "");
  cell.tabIndex = 0;
  cell.setAttribute("role", "button");
  const num = document.createElement("span");
  num.className = "num";
  num.textContent = d.getDate();
  cell.appendChild(num);
  return cell;
}
function bindCellActivation(cell, handler) {
  cell.onclick = handler;
  cell.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); handler(); } };
}
function renderCal(container, days, mode, person, locked) {
  container.innerHTML = "";
  DOW.forEach(w => { const e = document.createElement("div"); e.className = "dow"; e.textContent = w; container.appendChild(e); });
  const first = (days[0].getDay() + 6) % 7;
  for (let i = 0; i < first; i++) { const e = document.createElement("div"); e.className = "cell off"; container.appendChild(e); }
  const today = iso(new Date());
  days.forEach(d => {
    const cell = makeCell(d, (d.getDay() >= 6 ? "weekend " : "") + (iso(d) === today ? "today" : ""));
    const key = iso(d);
    if (mode === "boutique") {
      const b = cache.besoins[key] === undefined ? 1 : cache.besoins[key];
      const badge = document.createElement("span"); badge.className = "badge besoin";
      if (b === 0) { cell.classList.add("ferme"); badge.textContent = "Fermé"; }
      else if (b === 2) { cell.classList.add("deux"); badge.textContent = "2 pers."; }
      else badge.textContent = "1 pers.";
      cell.appendChild(badge);
      bindCellActivation(cell, () => toggleBesoin(key, b === 1 ? 2 : b === 2 ? 0 : 1));
    } else if (mode === "dispo") {
      const b = cache.besoins[key] === undefined ? 1 : cache.besoins[key];
      if (b === 0) cell.classList.add("ferme");
      else if (b === 2) cell.classList.add("deux");
      const dispo = hasDispo(person.id, key);
      const badge = document.createElement("span"); badge.className = "badge";
      badge.textContent = dispo ? "Dispo" : "Indispo";
      if (!dispo) cell.classList.add("dispo-off");
      cell.appendChild(badge);
      const bb = document.createElement("span"); bb.className = "badge besoin";
      bb.textContent = b === 0 ? "Fermé" : b === 2 ? "2 pers." : "1 pers.";
      cell.appendChild(bb);
      if (locked) { cell.style.cursor = "not-allowed"; }
      else bindCellActivation(cell, () => toggleDispo(person, key));
    }
    container.appendChild(cell);
  });
}
function renderPlanningCal(container, days, assign) {
  container.innerHTML = "";
  DOW.forEach(w => { const e = document.createElement("div"); e.className = "dow"; e.textContent = w; container.appendChild(e); });
  const first = (days[0].getDay() + 6) % 7;
  for (let i = 0; i < first; i++) { const e = document.createElement("div"); e.className = "cell off"; container.appendChild(e); }
  days.forEach(d => {
    const cell = makeCell(d, d.getDay() >= 6 ? "weekend" : "");
    const key = iso(d);
    const b = cache.besoins[key] === undefined ? 1 : cache.besoins[key];
    if (b === 0) {
      cell.classList.add("ferme");
      const bd = document.createElement("span"); bd.className = "badge besoin"; bd.textContent = "Fermé";
      cell.appendChild(bd);
    } else {
      if (b === 2) {
        cell.classList.add("deux");
        const bd = document.createElement("span"); bd.className = "badge besoin"; bd.textContent = "2 pers.";
        cell.appendChild(bd);
      }
      if (assign && assign[key]) {
        const nm = document.createElement("span"); nm.className = "names";
        nm.textContent = assign[key].join(", ");
        cell.appendChild(nm);
      }
    }
    container.appendChild(cell);
  });
}

async function toggleBesoin(date, valeur) {
  if (busy) return;
  busy = true;
  try {
    if (sb) {
      const res = await sb.from("besoins").upsert({ date, valeur }, { onConflict: "date" });
      if (res.error) throw new Error(res.error.message);
    }
    cache.besoins[date] = valeur;
    if (!sb) saveLocal();
    renderAll();
  } catch (e) { toast("Erreur : " + e.message, true); }
  finally { busy = false; }
}

async function toggleDispo(person, date) {
  const adm = !!currentUser.admin;
  if (adm && !state.dispoEdit) return;
  if (!adm && isLocked(person.id, date.slice(0, 7))) return;
  if (busy) return;
  busy = true;
  try {
    const has = hasDispo(person.id, date);
    if (has) {
      if (sb) {
        const res = await sb.from("dispos").delete().eq("permanent_id", person.id).eq("date", date);
        if (res.error) throw new Error(res.error.message);
      }
      cache.dispos = cache.dispos.filter(x => !(x.permanent_id === person.id && x.date === date));
      dispoSet.delete(person.id + "|" + date);
    } else {
      if (sb) {
        const res = await sb.from("dispos").insert({ permanent_id: person.id, date, creneau: "Journée", dispo: true, commentaire: "" });
        if (res.error) throw new Error(res.error.message);
      }
      const row = { id: uid(), permanent_id: person.id, date };
      cache.dispos.push(row);
      dispoSet.add(person.id + "|" + date);
    }
    if (!sb) saveLocal();
    renderAll();
  } catch (e) { toast("Erreur : " + e.message, true); }
  finally { busy = false; }
}

// ====== Contraintes & administration des comptes ======
function renderContraintes() {
  const lc = document.getElementById("listeContraintes");
  lc.innerHTML = "";
  const barre = document.createElement("div");
  barre.className = "barre";
  barre.innerHTML = `<button class="secondaire" id="btnLockAll">🔒 Tout verrouiller (${esc(moisLabel(state.mois))})</button>
    <button class="secondaire" id="btnUnlockAll">🔓 Tout déverrouiller (${esc(moisLabel(state.mois))})</button>
    <span class="legend">${cache.users.filter(u => isLocked(u.id, state.mois)).length}/${cache.users.length} permanent(s) verrouillé(s) pour ${esc(moisLabel(state.mois))}.</span>`;
  lc.appendChild(barre);
  cache.users.forEach((p, i) => {
    const row = document.createElement("div"); row.className = "ligne";
    row.innerHTML = `<span class="nom">${esc(p.nom)}</span>
      <span class="legend">${isLocked(p.id, state.mois) ? "🔒 verrouillé" : "🔓 ouvert"}</span>
      <label><input type="checkbox" ${p.no_we ? "checked" : ""} data-i="${i}" data-k="no_we"> Pas de week-end</label>
      <label><input type="checkbox" ${p.only_we ? "checked" : ""} data-i="${i}" data-k="only_we"> Uniquement week-end</label>
      <label><input type="checkbox" ${p.min_we ? "checked" : ""} data-i="${i}" data-k="min_we"> Au moins 1 week-end</label>
      <label><input type="checkbox" ${p.paired ? "checked" : ""} data-i="${i}" data-k="paired"> 2 jours consécutifs</label>
      <label>Max/mois <input type="number" min="0" max="31" value="${p.max_days || 0}" data-i="${i}" data-k="max_days" style="width:50px"> j.</label>
      <span class="btns">
        <button class="secondaire" data-rename="${i}">✏️ Renommer</button>
        <button class="secondaire" data-pass="${i}">🔑 Mot de passe</button>
        <button class="secondaire" data-lock="${i}">${isLocked(p.id, state.mois) ? "🔓 Déverrouiller" : "🔒 Verrouiller"}</button>
        <button class="secondaire warn" data-del="${i}">🗑 Supprimer</button>
      </span>`;
    if (p.commentaire) {
      const c = document.createElement("div");
      c.style.cssText = "width:100%;font-size:13px;color:#666";
      c.textContent = "Commentaire : " + p.commentaire;
      row.appendChild(c);
    }
    lc.appendChild(row);
  });
  lc.querySelectorAll("input").forEach(inp => inp.onchange = () => {
    const p = cache.users[inp.dataset.i];
    const k = inp.dataset.k;
    const val = k === "max_days" ? (parseInt(inp.value, 10) || 0) : inp.checked;
    saveContrainte(p, k, val);
  });
  lc.querySelectorAll("[data-rename]").forEach(b => b.onclick = async () => {
    const p = cache.users[parseInt(b.dataset.rename, 10)];
    const nom = prompt("Nouveau nom pour " + p.nom + " :", p.nom);
    if (!nom || nom.trim() === p.nom) return;
    await updateCompte(p, { nom: nom.trim() });
  });
  lc.querySelectorAll("[data-pass]").forEach(b => b.onclick = async () => {
    const p = cache.users[parseInt(b.dataset.pass, 10)];
    const pass = prompt("Nouveau mot de passe pour " + p.nom + " (2 chiffres) :", "");
    if (pass === null) return;
    if (!/^\d{2}$/.test(pass)) { alert("Le mot de passe doit être composé de 2 chiffres."); return; }
    const salt = randomSalt();
    const hash = await hashPassword(pass, salt);
    await updateCompte(p, { mdp_hash: hash, salt });
    toast("Mot de passe de " + p.nom + " mis à jour.");
  });
  lc.querySelectorAll("[data-lock]").forEach(b => b.onclick = () => {
    const p = cache.users[parseInt(b.dataset.lock, 10)];
    setLock(p.id, state.mois, !isLocked(p.id, state.mois));
  });
  lc.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
    const p = cache.users[parseInt(b.dataset.del, 10)];
    const saisie = prompt("Supprimer définitivement le compte de " + p.nom + " ?\nSes disponibilités et ses verrous seront supprimés aussi.\nTapez le nom « " + p.nom + " » pour confirmer :");
    if (saisie === null) return;
    if (saisie.trim() !== p.nom) { toast("Nom incorrect : suppression annulée.", true); return; }
    if (busy) return;
    busy = true;
    try {
      if (sb) {
        // .select("id") renvoie les lignes réellement supprimées : avec RLS,
        // un DELETE bloqué ne renvoie aucune erreur mais 0 ligne.
        const r2 = await sb.from("permanents").delete().eq("id", p.id).select("id");
        if (r2.error) throw new Error(r2.error.message);
        if (!r2.data || r2.data.length === 0) {
          throw new Error("Suppression bloquée par les policies RLS (0 ligne supprimée). Exécutez supabase/migrations/20261201000000_hardening.sql dans le SQL Editor de Supabase.");
        }
        await sb.from("dispos").delete().eq("permanent_id", p.id);
        await sb.from("verrous").delete().eq("permanent_id", p.id);
      }
      cache.users = cache.users.filter(x => x.id !== p.id);
      cache.dispos = cache.dispos.filter(x => x.permanent_id !== p.id);
      cache.verrous = cache.verrous.filter(x => x.permanent_id !== p.id);
      rebuildDispoSet();
      if (!sb) saveLocal();
      state.dispoTab = 0;
      state.dispoEdit = false;
      renderAll();
      toast("Compte de " + p.nom + " supprimé ✔");
    } catch (e) { toast("Erreur : " + e.message, true); }
    finally { busy = false; }
  });
  lc.querySelector("#btnLockAll").onclick = () => setLockAll(state.mois, true);
  lc.querySelector("#btnUnlockAll").onclick = () => setLockAll(state.mois, false);
}
async function saveContrainte(p, key, val) {
  await updateCompte(p, { [key]: val });
}
async function updateCompte(p, fields) {
  if (busy) return;
  busy = true;
  try {
    if (sb) {
      const res = await sb.from("permanents").update(fields).eq("id", p.id);
      if (res.error) throw new Error(res.error.message);
    }
    Object.assign(p, fields);
    if (!sb) saveLocal();
    renderAll();
  } catch (e) { toast("Erreur : " + e.message, true); }
  finally { busy = false; }
}

// ====== Solveur ======
function solve(ym, maxAlt) {
  const days = daysOfMonth(ym);
  const n = days.length;
  const besoin = k => cache.besoins[k] === undefined ? 1 : cache.besoins[k];
  const open = [];
  for (let i = 0; i < n; i++) if (besoin(iso(days[i])) !== 0) open.push(i);
  const need = i => besoin(iso(days[i]));
  const personnes = cache.users.filter(p => p.id !== ADMIN_ID);
  const P = personnes.length;
  if (!P) return { err: "Ajoutez au moins un permanent." };
  if (!open.length) return { err: "Tous les jours de " + ym + " sont marqués fermés : aucune permanence à planifier." };

  const elig = personnes.map(p => {
    const e = [];
    for (let i = 0; i < n; i++) {
      if (need(i) === 0) continue;
      if (!hasDispo(p.id, iso(days[i]))) continue;
      const we = days[i].getDay() >= 6;
      if (p.no_we && we) continue;
      if (p.only_we && !we) continue;
      e.push(i);
    }
    return e;
  });
  for (let pi = 0; pi < P; pi++) {
    if (!elig[pi].length) return { err: personnes[pi].nom + " n'a aucun jour disponible compatible avec ses contraintes." };
  }
  const openSet = new Set(open);
  for (const i of open) {
    if (elig.filter(e => e.includes(i)).length < need(i))
      return { err: "Pas assez de permanents disponibles le " + days[i].toLocaleDateString("fr-FR") + "." };
  }

  const totalSlots = open.reduce((s, i) => s + need(i), 0);
  const load = new Array(P).fill(0);
  const weLoad = new Array(P).fill(0);
  const assign = {};
  const solutions = [];
  let cap = 0;

  function combos(arr, k, start, cur, out) {
    if (cur.length === k) { out.push(cur.slice()); return; }
    for (let i = start; i <= arr.length - (k - cur.length); i++) {
      cur.push(arr[i]); combos(arr, k, i + 1, cur, out); cur.pop();
    }
  }
  function hasAssign(i) { return assign[iso(days[i])] && assign[iso(days[i])].length; }
  function checkPaired(pIdx) {
    if (!personnes[pIdx].paired) return true;
    const nom = personnes[pIdx].nom;
    const estLa = i => hasAssign(i) && assign[iso(days[i])].includes(nom);
    for (const i of open) {
      if (!estLa(i)) continue;
      const left = i > 0 && estLa(i - 1);
      const right = i < n - 1 && estLa(i + 1);
      if (!left && !right) return false;
    }
    return true;
  }
  function rec(k) {
    if (solutions.length >= maxAlt) return;
    if (k === open.length) {
      for (let p = 0; p < P; p++) {
        if (load[p] < 1) return;
        if (personnes[p].min_we && weLoad[p] < 1) return;
        if (personnes[p].max_days > 0 && load[p] > personnes[p].max_days) return;
        if (!checkPaired(p)) return;
      }
      const spread = Math.max(...load) - Math.min(...load);
      const ws = Math.max(...weLoad) - Math.min(...weLoad);
      solutions.push({ assign: JSON.parse(JSON.stringify(assign)), load: load.slice(), weLoad: weLoad.slice(), score: 100 * spread + ws });
      return;
    }
    const di = open[k];
    const d = days[di];
    const cand = [];
    for (let p = 0; p < P; p++) if (elig[p].includes(di)) cand.push(p);
    cand.sort((a, b) => load[a] - load[b]);
    const cs = [];
    combos(cand, need(di), 0, [], cs);
    for (const c of cs) {
      if (c.some(p => load[p] + 1 > cap)) continue;
      if (c.some(p => personnes[p].max_days > 0 && load[p] + 1 > personnes[p].max_days)) continue;
      for (const p of c) { load[p]++; if (d.getDay() >= 6) weLoad[p]++; }
      assign[iso(d)] = c.map(p => personnes[p].nom);
      let ok = true;
      for (let p = 0; p < P; p++) {
        if (load[p] > 0) continue;
        if (!elig[p].some(x => openSet.has(x) && open.indexOf(x) > k)) { ok = false; break; }
      }
      if (ok) rec(k + 1);
      for (const p of c) { load[p]--; if (d.getDay() >= 6) weLoad[p]--; }
      assign[iso(d)] = undefined;
    }
  }
  const baseCap = Math.ceil(totalSlots / P);
  for (let slack = 0; slack <= 3; slack++) {
    cap = baseCap + slack;
    load.fill(0); weLoad.fill(0);
    for (const k of Object.keys(assign)) assign[k] = undefined;
    rec(0);
    if (solutions.length) break;
  }
  if (!solutions.length) return { err: "Aucune solution : les contraintes sont incompatibles. Assouplissez une contrainte ou ajoutez des disponibilités." };
  solutions.sort((a, b) => a.score - b.score);
  return { solutions, personnes };
}

function generate() {
  const res = solve(state.mois, parseInt(document.getElementById("nbAlt").value, 10) || 3);
  const zone = document.getElementById("zoneResultat");
  if (res.err) {
    zone.innerHTML = `<div class="msg err">${esc(res.err)}</div>`;
    document.getElementById("zoneSave").style.display = "none";
    return;
  }
  lastRes = { ...res, alt: 0, mois: state.mois };
  const nbFermes = daysOfMonth(state.mois).filter(d => (cache.besoins[iso(d)] === undefined ? 1 : cache.besoins[iso(d)]) === 0).length;
  let html = `<div class="msg ok">${res.solutions.length} solution(s) trouvée(s), triées de la plus équitable à la moins équitable.` + (nbFermes ? ` ${nbFermes} jour(s) fermé(s) : aucune permanence ces jours-là.` : "") + `</div>`;
  html += `<div class="alt-btns">` + res.solutions.map((s, i) =>
    `<button data-alt="${i}" class="${i === 0 ? "active" : ""}">Solution ${i + 1}</button>`).join("") + `</div>`;
  html += `<div class="cal" id="calRes"></div><table id="tabStats"></table>`;
  zone.innerHTML = html;
  document.getElementById("zoneSave").style.display = "";
  document.getElementById("saveHint").textContent = cache.plannings[state.mois]
    ? "Un planning est déjà enregistré pour ce mois : l'enregistrement le remplacera."
    : "";
  const showAlt = i => {
    lastRes.alt = i;
    renderPlanningCal(document.getElementById("calRes"), daysOfMonth(state.mois), res.solutions[i].assign);
    document.getElementById("tabStats").innerHTML = "<tr><th>Permanent</th><th>Jours</th><th>Week-ends</th></tr>" +
      res.personnes.map((p, pi) => `<tr><td>${esc(p.nom)}</td><td>${res.solutions[i].load[pi]}</td><td>${res.solutions[i].weLoad[pi]}</td></tr>`).join("");
    zone.querySelectorAll(".alt-btns button").forEach((b, bi) => b.classList.toggle("active", bi === i));
  };
  zone.querySelectorAll(".alt-btns button").forEach(b => b.onclick = () => showAlt(parseInt(b.dataset.alt, 10)));
  showAlt(0);
  showTab("resultat");
}

// ====== Plannings persistants ======
async function savePlanning() {
  if (!lastRes || busy) return;
  busy = true;
  const btn = document.getElementById("btnSavePlanning");
  btn.disabled = true;
  try {
    const sol = lastRes.solutions[lastRes.alt];
    const contenu = {
      assign: sol.assign,
      suivi: lastRes.personnes.map((p, i) => ({ nom: p.nom, jours: sol.load[i], weekends: sol.weLoad[i] }))
    };
    if (sb) {
      const res = await sb.from("plannings").upsert({ mois: lastRes.mois, contenu }, { onConflict: "mois" });
      if (res.error) throw new Error(res.error.message);
    }
    cache.plannings[lastRes.mois] = contenu;
    cache.planningDates[lastRes.mois] = new Date().toISOString();
    if (!sb) saveLocal();
    state.planningMois = lastRes.mois;
    renderAll();
    showTab("planning");
    toast("Planning de " + moisLabel(lastRes.mois) + " enregistré ✔");
  } catch (e) { toast("Erreur : " + e.message, true); }
  finally { busy = false; btn.disabled = false; }
}

function renderPlanningTab() {
  const sel = document.getElementById("selPlanning");
  const moisList = Object.keys(cache.plannings).sort();
  const prev = state.planningMois;
  sel.innerHTML = "";
  document.getElementById("btnDelPlanning").style.display = "none";
  if (!moisList.length) {
    sel.innerHTML = "<option value=''>—</option>";
    document.getElementById("calPlanning").innerHTML = "";
    document.getElementById("planningInfo").textContent = "Aucun planning enregistré pour l'instant.";
    return;
  }
  moisList.forEach(m => {
    const o = document.createElement("option");
    o.value = m;
    o.textContent = moisLabel(m);
    sel.appendChild(o);
  });
  if (!prev || !moisList.includes(prev)) state.planningMois = moisList.includes(state.mois) ? state.mois : moisList[moisList.length - 1];
  sel.value = state.planningMois;
  const contenu = cache.plannings[state.planningMois];
  renderPlanningCal(document.getElementById("calPlanning"), daysOfMonth(state.planningMois), contenu.assign);
  const pub = cache.planningDates[state.planningMois];
  document.getElementById("planningInfo").textContent =
    "Planning officiel de " + moisLabel(state.planningMois) + " — lecture seule." +
    (pub ? " Publié le " + new Date(pub).toLocaleString("fr-FR") + "." : "");
  document.getElementById("btnDelPlanning").style.display = currentUser && currentUser.admin ? "" : "none";
}

// ====== Impression / PDF (via le navigateur, zéro dépendance) ======
function printPlanning() {
  if (!state.planningMois || !cache.plannings[state.planningMois]) return;
  showTab("planning");
  setTimeout(() => window.print(), 50);
}

// ====== Événements ======
document.querySelectorAll("#navTabs button").forEach(b => b.onclick = () => showTab(b.dataset.tab));
function setMois(ym) { state.mois = ym; state.dispoEdit = false; document.getElementById("mois").value = ym; renderAll(); }
document.getElementById("btnMoisPrev").onclick = () => setMois(shiftMonth(state.mois, -1));
document.getElementById("btnMoisNext").onclick = () => setMois(shiftMonth(state.mois, 1));
document.getElementById("btnMoisToday").onclick = () => setMois(new Date().toISOString().slice(0, 7));
document.getElementById("btnMoisLabel").onclick = () => {
  const i = document.getElementById("mois");
  i.style.display = i.style.display === "none" ? "" : "none";
  if (i.style.display !== "none") { try { i.showPicker(); } catch (e) {} }
};
document.getElementById("mois").onchange = e => { if (e.target.value) { e.target.style.display = "none"; setMois(e.target.value); } };
document.getElementById("btnRefresh").onclick = () => refresh();
document.getElementById("btnDelPlanning").onclick = async () => {
  const ym = state.planningMois;
  if (!ym || !cache.plannings[ym]) return;
  if (!confirm("Supprimer le planning enregistré de " + moisLabel(ym) + " ? Les permanents ne le verront plus.")) return;
  if (busy) return;
  busy = true;
  try {
    if (sb) {
      const res = await sb.from("plannings").delete().eq("mois", ym).select("mois");
      if (res.error) throw new Error(res.error.message);
      if (!res.data || res.data.length === 0) throw new Error("Suppression bloquée par les policies RLS : exécutez supabase/migrations/20261201000000_hardening.sql dans le SQL Editor.");
    }
    delete cache.plannings[ym];
    delete cache.planningDates[ym];
    if (!sb) saveLocal();
    state.planningMois = null;
    renderAll();
  } catch (e) { toast("Erreur : " + e.message, true); }
  finally { busy = false; }
};
document.getElementById("btnLogin").onclick = doLogin;
document.getElementById("btnRegister").onclick = doRegister;
document.getElementById("lnkRegister").onclick = e => { e.preventDefault();
  document.querySelector(".auth").style.display = "none"; document.getElementById("registerBox").style.display = ""; };
document.getElementById("lnkLogin").onclick = e => { e.preventDefault();
  document.getElementById("registerBox").style.display = "none"; document.querySelector(".auth").style.display = ""; };
document.getElementById("btnLogout").onclick = logout;
document.getElementById("btnGen").onclick = generate;
document.getElementById("btnSavePlanning").onclick = savePlanning;
document.getElementById("btnPrint").onclick = printPlanning;
document.getElementById("btnRegen").onclick = () => {
  if (!state.planningMois) return;
  state.mois = state.planningMois;
  document.getElementById("mois").value = state.mois;
  generate();
};
document.getElementById("selPlanning").onchange = e => {
  state.planningMois = e.target.value;
  renderPlanningTab();
};
let comTimer = null;
async function saveComment(value) {
  const adm = !!currentUser.admin;
  const list = adm ? cache.users : [currentUser];
  const p = list[state.dispoTab] || list[0];
  if (!p) return;
  try {
    if (sb) {
      const res = await sb.from("permanents").update({ commentaire: value }).eq("id", p.id);
      if (res.error) throw new Error(res.error.message);
    }
    p.commentaire = value;
    if (!sb) saveLocal();
  } catch (err) { toast("Erreur : " + err.message, true); }
}
document.getElementById("txtCom").oninput = e => {
  if (e.target.readOnly) return;
  clearTimeout(comTimer);
  comTimer = setTimeout(() => saveComment(e.target.value), 800);
};
document.getElementById("txtCom").onblur = e => {
  clearTimeout(comTimer);
  saveComment(e.target.value);
};

document.getElementById("modeBadge").textContent = "Mode " + MODE;
document.getElementById("versionTag").textContent = VERSION;
(async () => { if (!await tryRestoreSession()) loadLocal(); })();
