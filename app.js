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
let cache = { users: [], dispos: [], blocages: [], commentaires: {}, besoins: {}, plannings: {}, planningDates: {}, verrous: [] };
let dispoSet = new Set();
let blocageSet = new Set();
let state = { mois: new Date().toISOString().slice(0, 7), dispoTab: 0, planningMois: null, dispoEdit: false, dispoBlock: false, planningEdit: false, planningDraft: null };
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
function showOverlay(text) {
  const o = document.getElementById("overlay");
  document.getElementById("overlayText").textContent = text || "Chargement…";
  o.style.display = "flex";
}
function hideOverlay() { document.getElementById("overlay").style.display = "none"; }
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
function rebuildBlocageSet() {
  blocageSet = new Set((cache.blocages || []).map(b => b.permanent_id + "|" + b.date));
}
function hasDispo(pid, date) { return dispoSet.has(pid + "|" + date); }
function hasBlocked(pid, date) { return blocageSet.has(pid + "|" + date); }
function permanentsList() { return cache.users.filter(u => u.id !== ADMIN_ID); }
function comOf(pid, mois) { return cache.commentaires[pid + "|" + mois] || ""; }

// ====== Stockage ======
function loadLocal() {
  try {
    const s = JSON.parse(localStorage.getItem(LS_DATA));
    if (s) {
      cache.users = s.users || []; cache.dispos = s.dispos || []; cache.blocages = s.blocages || [];
      cache.commentaires = s.commentaires || {};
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
      const [u, d, bl, c, b, p, v] = await Promise.all([
        sb.from("permanents").select("id, nom, admin, no_we, only_we, min_we, paired, max_days, days_quota"),
        sb.from("dispos").select("id, permanent_id, date"),
        sb.from("blocages").select("permanent_id, date"),
        sb.from("commentaires").select("permanent_id, mois, texte"),
        sb.from("besoins").select("date, valeur"),
        sb.from("plannings").select("mois, contenu, updated_at"),
        sb.from("verrous").select("permanent_id, mois")
      ]);
      const err = u.error || d.error || bl.error || c.error || b.error || p.error || v.error;
      if (err) { toast("Erreur de lecture : " + err.message, true); return; }
      cache.users = u.data;
      cache.dispos = d.data;
      cache.blocages = bl.data;
      cache.commentaires = {};
      for (const r of c.data) cache.commentaires[r.permanent_id + "|" + r.mois] = r.texte;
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
    rebuildBlocageSet();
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
    const c = { no_we: false, only_we: false, min_we: false, paired: false, max_days: 0, days_quota: 0 };
    if (sb) {
      const res = await sb.from("permanents").insert({ nom, mdp_hash: hash, salt, admin: false, ...c }).select("id, nom, admin, no_we, only_we, min_we, paired, max_days, days_quota").single();
      if (res.error) throw new Error(res.error.message);
      currentUser = res.data;
    } else {
      currentUser = { id: uid(), nom, mdp_hash: hash, salt, admin: false, ...c };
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
    const res = await sb.from("permanents").select("id, nom, admin, no_we, only_we, min_we, paired, max_days, days_quota").eq("id", id).maybeSingle();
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
  document.getElementById("tabSuivi").style.display = adm ? "" : "none";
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
  if (adm) {
    renderCal(document.getElementById("calBoutique"), days, "boutique");
    renderContraintes();
    renderSuivi();
    renderAlertes(document.getElementById("alertesBoutique"), state.mois);
    renderAlertes(document.getElementById("alertesRes"), state.mois);
  }
  renderDispoPanel(adm, days);
  renderPlanningTab();
}
function renderDispoPanel(adm, days) {
  const list = adm ? cache.users : [currentUser];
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
    ? '<p class="legend">Disponibilités de <b>' + esc(who ? who.nom : "") + '</b> — ' + esc(moisLabel(state.mois)) + '.</p>'
    : '<p class="legend">Vos jours disponibles — ' + esc(moisLabel(state.mois)) + ' : cliquez pour cocher / décocher.</p>';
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
        b.textContent = "🔒 Verrouiller " + moisLabel(state.mois);
        b.onclick = () => lockMonth(currentUser.id, state.mois);
        verrouZone.appendChild(b);
      }
    } else {
      const bEdit = document.createElement("button");
      bEdit.className = "secondaire";
      bEdit.textContent = state.dispoEdit ? "🔒 Quitter le mode édition" : "✏️ Modifier les dispos de " + who.nom;
      bEdit.onclick = () => {
        if (!state.dispoEdit && !confirm("Activer le mode édition sur les disponibilités de " + who.nom + " pour " + moisLabel(state.mois) + " ?\nChaque clic sur un jour modifiera ses disponibilités.")) return;
        state.dispoEdit = !state.dispoEdit;
        state.dispoBlock = false;
        renderAll();
      };
      verrouZone.appendChild(bEdit);
      const bBlock = document.createElement("button");
      bBlock.className = "secondaire";
      bBlock.textContent = state.dispoBlock ? "🔒 Quitter le mode obligatoire" : "⭐ Jours obligatoires de " + who.nom;
      bBlock.onclick = () => {
        state.dispoBlock = !state.dispoBlock;
        state.dispoEdit = false;
        renderAll();
      };
      verrouZone.appendChild(bBlock);
      const h = document.createElement("span");
      h.className = "legend";
      h.textContent = state.dispoBlock ? "Mode obligatoire : clic = rendre le jour obligatoire / normal."
        : state.dispoEdit ? "Mode édition : clic = modifier les dispos." : "";
      verrouZone.appendChild(h);
      const joursDispo = days.filter(d => hasDispo(who.id, iso(d)));
      const weDispo = joursDispo.filter(d => d.getDay() >= 6).length;
      const nbBloques = days.filter(d => hasBlocked(who.id, iso(d))).length;
      const cpt = document.createElement("span");
      cpt.className = "compteur";
      cpt.textContent = "✔ " + joursDispo.length + " dispo (dont " + weDispo + " we)" + (nbBloques ? " · ⭐ " + nbBloques + " obligatoire(s)" : "");
      verrouZone.appendChild(cpt);
    }
    renderCal(document.getElementById("calDispo"), days, "dispo", who, adm ? (!state.dispoEdit && !state.dispoBlock) : locked);
    document.getElementById("zoneCom").style.display = "";
    const txt = document.getElementById("txtCom");
    if (document.activeElement !== txt) txt.value = comOf(who.id, state.mois);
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
  const users = permanentsList();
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

async function resetMonth(ym) {
  if (!confirm("Réinitialiser " + moisLabel(ym) + " ?\n\nSupprime pour ce mois : disponibilités, jours obligatoires, verrous et commentaires.\nComptes et planning publié sont conservés.")) return;
  if (busy) return;
  busy = true;
  showOverlay("Réinitialisation du mois…");
  try {
    const next = shiftMonth(ym, 1) + "-01";
    if (sb) {
      const r1 = await sb.from("dispos").delete().gte("date", ym + "-01").lt("date", next);
      const r2 = await sb.from("blocages").delete().gte("date", ym + "-01").lt("date", next);
      const r3 = await sb.from("verrous").delete().eq("mois", ym);
      const r4 = await sb.from("commentaires").delete().eq("mois", ym);
      const err = r1.error || r2.error || r3.error || r4.error;
      if (err) throw new Error(err.message);
    }
    cache.dispos = cache.dispos.filter(d => d.date.slice(0, 7) !== ym);
    cache.blocages = cache.blocages.filter(b => b.date.slice(0, 7) !== ym);
    cache.verrous = cache.verrous.filter(v => v.mois !== ym);
    for (const k of Object.keys(cache.commentaires)) if (k.endsWith("|" + ym)) delete cache.commentaires[k];
    rebuildDispoSet();
    rebuildBlocageSet();
    if (!sb) saveLocal();
    renderAll();
    toast("Mois " + moisLabel(ym) + " réinitialisé ✔ (comptes conservés)");
  } catch (e) { toast("Erreur : " + e.message, true); }
  finally { hideOverlay(); busy = false; }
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
      const blockMode = !!(currentUser && currentUser.admin && state.dispoBlock);
      const blocked = hasBlocked(person.id, key);
      const dispo = hasDispo(person.id, key);
      const badge = document.createElement("span"); badge.className = "badge";
      badge.textContent = blocked ? "Oblig." : dispo ? "Dispo" : "Indispo";
      if (blocked) cell.classList.add("oblig");
      else if (dispo) cell.classList.add("dispo-on");
      else cell.classList.add("dispo-off");
      cell.appendChild(badge);
      const bb = document.createElement("span"); bb.className = "badge besoin";
      bb.textContent = b === 0 ? "Fermé" : b === 2 ? "2 pers." : "1 pers.";
      cell.appendChild(bb);
      if (locked) { cell.style.cursor = "not-allowed"; }
      else bindCellActivation(cell, () => blockMode ? toggleBlocage(person, key) : toggleDispo(person, key));
    }
    container.appendChild(cell);
  });
}
function renderPlanningCal(container, days, assign, onCellClick) {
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
      if (onCellClick) {
        cell.classList.add("editable");
        bindCellActivation(cell, () => onCellClick(key));
      }
    }
    container.appendChild(cell);
  });
}

// ====== Édition manuelle & statistiques ======
function eligibleFor(p, key, d) {
  if (hasBlocked(p.id, key)) return true;
  if (!hasDispo(p.id, key)) return false;
  const we = d.getDay() >= 6;
  if (p.no_we && we) return false;
  if (p.only_we && !we) return false;
  return true;
}
function computeStats(assign, personnes, ym) {
  const days = daysOfMonth(ym);
  const stats = personnes.map(() => ({ jours: 0, weekends: 0 }));
  for (const d of days) {
    const names = (assign && assign[iso(d)]) || [];
    const we = d.getDay() >= 6;
    for (const n of names) {
      const i = personnes.findIndex(p => p.nom === n);
      if (i >= 0) { stats[i].jours++; if (we) stats[i].weekends++; }
    }
  }
  return stats;
}
function renderStatsTable(el, personnes, stats) {
  el.innerHTML = "<tr><th>Permanent</th><th>Jours</th><th>Quota</th><th>Week-ends</th></tr>" +
    personnes.map((p, i) => `<tr><td>${esc(p.nom)}</td><td>${stats[i].jours}</td><td>${p.days_quota > 0 ? p.days_quota : "—"}</td><td>${stats[i].weekends}</td></tr>`).join("");
}
function computeAlertes(ym) {
  const days = daysOfMonth(ym);
  const personnes = permanentsList();
  const alertes = [];
  for (const d of days) {
    const key = iso(d);
    const b = cache.besoins[key] === undefined ? 1 : cache.besoins[key];
    if (b === 0) continue;
    const elig = personnes.filter(p => eligibleFor(p, key, d));
    if (elig.length < b) {
      alertes.push(d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" }) +
        " : besoin de " + b + " pers., seulement " + elig.length + " disponible(s)");
    }
  }
  return alertes;
}
function renderAlertes(el, ym) {
  const a = computeAlertes(ym);
  if (!a.length) { el.innerHTML = ""; return; }
  el.innerHTML = `<div class="alerte">⚠️ <b>${a.length} jour(s) où le besoin n'est pas couvert par les disponibilités :</b><ul>` +
    a.map(x => `<li>${esc(x)}</li>`).join("") + `</ul></div>`;
}
function openEditJour(dateKey, ctx) {
  const pop = document.getElementById("editPop");
  if (!pop) return;
  const d = new Date(dateKey + "T00:00:00");
  const besoin = ctx.besoins[dateKey] === undefined ? 1 : ctx.besoins[dateKey];
  if (besoin === 0) { pop.style.display = "none"; return; }
  const current = ctx.assign[dateKey] || [];
  let html = `<h3>✏️ ${d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })} — ${besoin} personne(s) requise(s)</h3>`;
  html += `<p class="legend">Cochez ${besoin} permanent(s) disponible(s) :</p>`;
  ctx.personnes.forEach((p, i) => {
    const ok = eligibleFor(p, dateKey, d);
    const checked = current.includes(p.nom);
    html += `<label class="${ok ? "" : "ko"}"><input type="checkbox" value="${i}" ${checked ? "checked" : ""} ${ok ? "" : "disabled"}> ${esc(p.nom)}${ok ? "" : " — indispo"}</label>`;
  });
  html += `<div class="barre"><button class="action" id="editValider">Valider</button><button class="secondaire" id="editAnnuler">Annuler</button><span class="legend" id="editErr"></span></div>`;
  pop.innerHTML = html;
  pop.style.display = "";
  pop.scrollIntoView({ behavior: "smooth", block: "nearest" });
  pop.querySelector("#editAnnuler").onclick = () => { pop.style.display = "none"; };
  pop.querySelector("#editValider").onclick = () => {
    const sel = Array.from(pop.querySelectorAll("input:checked")).map(inp => parseInt(inp.value, 10));
    if (sel.length !== besoin) {
      pop.querySelector("#editErr").textContent = "Sélectionnez exactement " + besoin + " personne(s) (" + sel.length + " cochée(s)).";
      return;
    }
    ctx.assign[dateKey] = sel.map(i => ctx.personnes[i].nom);
    pop.style.display = "none";
    ctx.onValide();
  };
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

async function toggleBlocage(person, date) {
  if (busy) return;
  busy = true;
  try {
    const has = hasBlocked(person.id, date);
    if (sb) {
      if (has) {
        const res = await sb.from("blocages").delete().eq("permanent_id", person.id).eq("date", date);
        if (res.error) throw new Error(res.error.message);
      } else {
        const res = await sb.from("blocages").upsert({ permanent_id: person.id, date }, { onConflict: "permanent_id,date" });
        if (res.error) throw new Error(res.error.message);
      }
    }
    if (has) {
      cache.blocages = cache.blocages.filter(x => !(x.permanent_id === person.id && x.date === date));
      blocageSet.delete(person.id + "|" + date);
    } else {
      cache.blocages.push({ permanent_id: person.id, date });
      blocageSet.add(person.id + "|" + date);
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
    <button class="secondaire warn" id="btnResetMois">🧹 Réinitialiser ${esc(moisLabel(state.mois))}</button>
    <span class="legend">${permanentsList().filter(u => isLocked(u.id, state.mois)).length}/${permanentsList().length} verrouillé(s).</span>`;
  lc.appendChild(barre);
  const grid = document.createElement("div");
  grid.className = "cartes";
  permanentsList().forEach((p, i) => {
    const card = document.createElement("div"); card.className = "carte";
    card.innerHTML = `<div class="carte-titre"><span>${esc(p.nom)}</span>
      <span class="legend">${isLocked(p.id, state.mois) ? "🔒" : "🔓"}</span></div>
      <div class="cart-contraintes">
      <label><input type="checkbox" ${p.no_we ? "checked" : ""} data-i="${i}" data-k="no_we"> Pas de week-end</label>
      <label><input type="checkbox" ${p.only_we ? "checked" : ""} data-i="${i}" data-k="only_we"> Uniquement week-end</label>
      <label><input type="checkbox" ${p.min_we ? "checked" : ""} data-i="${i}" data-k="min_we"> Au moins 1 week-end</label>
      <label><input type="checkbox" ${p.paired ? "checked" : ""} data-i="${i}" data-k="paired"> 2 jours consécutifs</label>
      <label>Max/mois <input type="number" min="0" max="31" value="${p.max_days || 0}" data-i="${i}" data-k="max_days" style="width:50px"> j.</label>
      <label>Quota exact <input type="number" min="0" max="31" value="${p.days_quota || 0}" data-i="${i}" data-k="days_quota" style="width:50px"> j.</label>
      </div>
      <div class="btns">
        <button class="secondaire" data-rename="${i}">✏️ Renommer</button>
        <button class="secondaire" data-pass="${i}">🔑 Mot de passe</button>
        <button class="secondaire" data-lock="${i}">${isLocked(p.id, state.mois) ? "🔓" : "🔒"}</button>
        <button class="secondaire warn" data-del="${i}">🗑</button>
      </div>`;
    const com = comOf(p.id, state.mois);
    if (com) {
      const c = document.createElement("div");
      c.className = "com";
      c.textContent = "💬 " + com;
      card.appendChild(c);
    }
    grid.appendChild(card);
  });
  lc.appendChild(grid);
  lc.querySelectorAll("input").forEach(inp => inp.onchange = () => {
    const p = cache.users[inp.dataset.i];
    const k = inp.dataset.k;
    const val = (k === "max_days" || k === "days_quota") ? (parseInt(inp.value, 10) || 0) : inp.checked;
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
    showOverlay("Suppression du compte…");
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
        await sb.from("blocages").delete().eq("permanent_id", p.id);
      }
      cache.users = cache.users.filter(x => x.id !== p.id);
      cache.dispos = cache.dispos.filter(x => x.permanent_id !== p.id);
      cache.blocages = cache.blocages.filter(x => x.permanent_id !== p.id);
      cache.verrous = cache.verrous.filter(x => x.permanent_id !== p.id);
      rebuildDispoSet();
      rebuildBlocageSet();
      if (!sb) saveLocal();
      state.dispoTab = 0;
      state.dispoEdit = false;
      renderAll();
      toast("Compte de " + p.nom + " supprimé ✔");
    } catch (e) { toast("Erreur : " + e.message, true); }
    finally { hideOverlay(); busy = false; }
  });
  lc.querySelector("#btnLockAll").onclick = () => setLockAll(state.mois, true);
  lc.querySelector("#btnUnlockAll").onclick = () => setLockAll(state.mois, false);
  lc.querySelector("#btnResetMois").onclick = () => resetMonth(state.mois);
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
  const personnes = cache.users.filter(p => p.id !== ADMIN_ID);
  const P = personnes.length;
  if (!P) return { err: "Ajoutez au moins un permanent." };
  const pIndex = {}; personnes.forEach((p, i) => pIndex[p.id] = i);
  const obl = {};
  for (const b of (cache.blocages || [])) {
    if (b.date.slice(0, 7) !== ym) continue;
    if (!(b.permanent_id in pIndex)) continue;
    (obl[b.date] = obl[b.date] || []).push(b.permanent_id);
  }
  const oblKeys = Object.keys(obl);
  for (const key of oblKeys) {
    const d = new Date(key + "T00:00:00");
    if (besoin(key) === 0)
      return { err: "Jour obligatoire le " + d.toLocaleDateString("fr-FR") + " mais la boutique est fermée ce jour-là." };
    if (obl[key].length > besoin(key))
      return { err: "Trop de permanents obligatoires le " + d.toLocaleDateString("fr-FR") + " (besoin : " + besoin(key) + " pers.)." };
  }
  const restNeed = i => { const k = iso(days[i]); return Math.max(0, besoin(k) - (obl[k] ? obl[k].length : 0)); };
  const open = [];
  for (let i = 0; i < n; i++) if (besoin(iso(days[i])) !== 0 && restNeed(i) > 0) open.push(i);
  const need = i => restNeed(i);
  if (!open.length && !oblKeys.length) return { err: "Tous les jours de " + ym + " sont marqués fermés : aucune permanence à planifier." };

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
  const mandCount = pi => oblKeys.reduce((s, k) => s + (obl[k].includes(personnes[pi].id) ? 1 : 0), 0);
  const mandDayIdx = pi => oblKeys.filter(k => obl[k].includes(personnes[pi].id)).map(k => days.findIndex(d => iso(d) === k));
  for (let pi = 0; pi < P; pi++) {
    if (!elig[pi].length && !mandCount(pi)) return { err: personnes[pi].nom + " n'a aucun jour disponible compatible avec ses contraintes." };
    if (personnes[pi].min_we) {
      const hasWe = elig[pi].some(i => days[i].getDay() >= 6) || mandDayIdx(pi).some(i => i >= 0 && days[i].getDay() >= 6);
      if (!hasWe) return { err: personnes[pi].nom + " doit faire au moins 1 week-end mais n'a aucun week-end disponible." };
    }
    if (personnes[pi].paired) {
      const e = new Set(elig[pi]);
      const anchored = new Set(mandDayIdx(pi).filter(i => i >= 0));
      let okPair = false;
      for (const i of elig[pi]) if (e.has(i - 1) || e.has(i + 1) || anchored.has(i - 1) || anchored.has(i + 1)) { okPair = true; break; }
      if (!okPair && !anchored.size) return { err: personnes[pi].nom + " a la contrainte « 2 jours consécutifs » mais aucune paire de jours consécutifs disponible (ni jour obligatoire voisin)." };
    }
  }
  for (const i of open) {
    if (elig.filter(e => e.includes(i)).length < need(i))
      return { err: "Pas assez de permanents disponibles le " + days[i].toLocaleDateString("fr-FR") + "." };
  }

  // Optimisations : jours les plus rares d'abord + sommes suffixes pour le pruning
  const eligSet = elig.map(e => new Set(e));
  const candCount = i => eligSet.reduce((s, e) => s + (e.has(i) ? 1 : 0), 0);
  open.sort((a, b) => candCount(a) - candCount(b));
  const K = open.length;
  const suffNeed = new Array(K + 1).fill(0);
  for (let k = K - 1; k >= 0; k--) suffNeed[k] = suffNeed[k + 1] + need(open[k]);
  const suffElig = personnes.map(() => new Array(K + 1).fill(0));
  const suffWe = personnes.map(() => new Array(K + 1).fill(0));
  const mandSets = personnes.map((_, pi) => new Set(mandDayIdx(pi).filter(i => i >= 0)));
  for (let p = 0; p < P; p++) {
    for (let k = K - 1; k >= 0; k--) {
      const i = open[k], inc = eligSet[p].has(i) ? 1 : 0;
      suffElig[p][k] = suffElig[p][k + 1] + inc;
      suffWe[p][k] = suffWe[p][k + 1] + (inc && days[i].getDay() >= 6 ? 1 : 0);
    }
  }

  let totalSlots = 0;
  for (let i = 0; i < n; i++) if (besoin(iso(days[i])) !== 0) totalSlots += besoin(iso(days[i]));
  let quotaSum = 0, quotaCount = 0;
  for (let pi = 0; pi < P; pi++) {
    const q = personnes[pi].days_quota || 0;
    if (q > 0) {
      quotaCount++;
      quotaSum += q;
      if (q > elig[pi].length + mandCount(pi))
        return { err: personnes[pi].nom + " doit faire exactement " + q + " jour(s) mais n'a que " + (elig[pi].length + mandCount(pi)) + " jour(s) disponible(s) ou obligatoire(s)." };
    }
  }
  if (quotaSum + (P - quotaCount) > totalSlots)
    return { err: "Quotas exacts impossibles : " + quotaSum + " jour(s) exigés au total (+ " + (P - quotaCount) + " minimum pour les autres) pour seulement " + totalSlots + " permanence(s) à assurer ce mois-ci." };
  const openPos = new Array(n).fill(-1);
  open.forEach((d, k) => { openPos[d] = k; });
  function pairOK(p, di, k) {
    if (!personnes[p].paired) return true;
    const nom = personnes[p].nom;
    for (const j of [di - 1, di + 1]) {
      if (j < 0 || j >= n) continue;
      const a = assign[iso(days[j])];
      if (a && a.includes(nom)) return true;
      if (openPos[j] > k && eligSet[p].has(j)) {
        const b = assign[iso(days[j])];
        if (!b || b.length < besoin(iso(days[j]))) return true;
      }
    }
    return false;
  }
  const load = new Array(P).fill(0);
  const weLoad = new Array(P).fill(0);
  const assign = {};
  const solutions = [];
  let cap = 0;
  function applyMandatory() {
    load.fill(0); weLoad.fill(0);
    for (const k of Object.keys(assign)) assign[k] = undefined;
    for (const key of oblKeys) {
      const d = new Date(key + "T00:00:00");
      assign[key] = obl[key].map(pid => personnes[pIndex[pid]].nom);
      for (const pid of obl[key]) { const pi = pIndex[pid]; load[pi]++; if (d.getDay() >= 6) weLoad[pi]++; }
    }
  }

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
    for (let i = 0; i < n; i++) {
      if (!estLa(i)) continue;
      const left = i > 0 && estLa(i - 1);
      const right = i < n - 1 && estLa(i + 1);
      if (!left && !right) return false;
    }
    return true;
  }
  let nodeBudget = 0, aborted = false;
  function rec(k) {
    if (solutions.length >= collect) return;
    if (++nodeBudget > 1000000) { aborted = true; return; }
    let capSum = 0;
    for (let p = 0; p < P; p++) {
      const fe = suffElig[p][k];
      capSum += Math.min(cap - load[p], fe);
      if (load[p] === 0 && fe === 0) return;
      if (personnes[p].days_quota > 0 && load[p] + fe < personnes[p].days_quota) return;
      if (personnes[p].min_we && weLoad[p] + suffWe[p][k] < 1) return;
    }
    if (capSum < suffNeed[k]) return;
    if (k === open.length) {
      for (let p = 0; p < P; p++) {
        if (load[p] < 1) return;
        if (personnes[p].min_we && weLoad[p] < 1) return;
        if (personnes[p].max_days > 0 && load[p] > personnes[p].max_days) return;
        if (personnes[p].days_quota > 0 && load[p] !== personnes[p].days_quota) return;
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
      if (c.some(p => !pairOK(p, di, k))) continue;
      if (c.some(p => load[p] + 1 > cap)) continue;
      if (c.some(p => personnes[p].max_days > 0 && load[p] + 1 > personnes[p].max_days)) continue;
      if (c.some(p => personnes[p].days_quota > 0 && load[p] + 1 > personnes[p].days_quota)) continue;
      for (const p of c) { load[p]++; if (d.getDay() >= 6) weLoad[p]++; }
      assign[iso(d)] = c.map(p => personnes[p].nom);
      let doomed = false;
      for (const j of [di - 1, di + 1]) {
        if (j < 0 || j >= n) continue;
        const aj = assign[iso(days[j])];
        if (!aj) continue;
        for (const nom of aj) {
          const pj = personnes.findIndex(q => q.nom === nom);
          if (pj < 0 || !personnes[pj].paired) continue;
          const okL = j > 0 && assign[iso(days[j - 1])] && assign[iso(days[j - 1])].includes(nom);
          const okR = j < n - 1 && assign[iso(days[j + 1])] && assign[iso(days[j + 1])].includes(nom);
          if (okL || okR) continue;
          let futur = false;
          for (const jj of [j - 1, j + 1]) {
            if (jj < 0 || jj >= n || jj === di) continue;
            if (openPos[jj] > k && eligSet[pj].has(jj)) {
              const b = assign[iso(days[jj])];
              if (!b || b.length < besoin(iso(days[jj]))) { futur = true; break; }
            }
          }
          if (!futur) { doomed = true; break; }
        }
        if (doomed) break;
      }
      if (!doomed) rec(k + 1);
      for (const p of c) { load[p]--; if (d.getDay() >= 6) weLoad[p]--; }
      assign[iso(d)] = undefined;
    }
  }
  const collect = Math.max(10, maxAlt * 3);
  const baseCap = Math.ceil(totalSlots / P);
  for (let slack = 0; slack <= 3; slack++) {
    cap = baseCap + slack;
    nodeBudget = 0; aborted = false;
    applyMandatory();
    rec(0);
    if (solutions.length) break;
  }
  if (!solutions.length) return { err: aborted
    ? "Recherche trop volumineuse sans trouver de solution : essayez d'augmenter le nombre d'alternatives demandé, d'ajouter des disponibilités ou d'assouplir les contraintes (quotas, jours obligatoires, week-ends…)."
    : "Aucune solution : les contraintes sont incompatibles (vérifiez les quotas exacts « jours à faire », les jours obligatoires, max/mois, week-ends…). Assouplissez une contrainte ou ajoutez des disponibilités." };
  solutions.sort((a, b) => a.score - b.score);
  return { solutions: solutions.slice(0, maxAlt), personnes };
}

function makeSolverWorker() {
  const src = `
    let cache = null;
    const ADMIN_ID = "__admin__";
    ${iso.toString()}
    ${daysOfMonth.toString()}
    function hasDispo(pid, date) { return cache.dispos.some(d => d.permanent_id === pid && d.date === date); }
    ${solve.toString()}
    onmessage = e => {
      cache = e.data.cache;
      postMessage(solve(e.data.ym, e.data.maxAlt));
    };
  `;
  return new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
}
function runSolver(payload) {
  return new Promise((resolve, reject) => {
    let w;
    try { w = makeSolverWorker(); } catch (e) { return reject(e); }
    w.onmessage = e => { w.terminate(); resolve(e.data); };
    w.onerror = e => { w.terminate(); reject(new Error(e.message || "worker")); };
    w.postMessage(payload);
  });
}
async function generate() {
  if (busy) return;
  busy = true;
  const btn = document.getElementById("btnGen");
  btn.disabled = true;
  showOverlay("Génération du planning en cours…");
  await new Promise(r => setTimeout(r, 30));
  let res;
  try {
    const maxAlt = Math.max(2, parseInt(document.getElementById("nbAlt").value, 10) || 3);
    const payload = {
      cache: { users: cache.users, dispos: cache.dispos, blocages: cache.blocages, besoins: cache.besoins },
      ym: state.mois, maxAlt
    };
    try {
      res = await runSolver(payload);
    } catch (we) {
      res = solve(state.mois, maxAlt);
    }
  } finally {
    hideOverlay();
    btn.disabled = false;
    busy = false;
  }
  const zone = document.getElementById("zoneResultat");
  if (res.err) {
    zone.innerHTML = `<div class="msg err">${esc(res.err)}</div>`;
    document.getElementById("zoneSave").style.display = "none";
    return;
  }
  lastRes = { ...res, alt: 0, mois: state.mois };
  const nbFermes = daysOfMonth(state.mois).filter(d => (cache.besoins[iso(d)] === undefined ? 1 : cache.besoins[iso(d)]) === 0).length;
  let html = `<div class="msg ok">${res.solutions.length} solution(s), de la plus équitable à la moins.` + (nbFermes ? ` ${nbFermes} jour(s) fermé(s).` : "") + `</div>`;
  html += `<div class="alt-btns">` + res.solutions.map((s, i) =>
    `<button data-alt="${i}" class="${i === 0 ? "active" : ""}">Solution ${i + 1}</button>`).join("") + `</div>`;
  html += `<div class="cal" id="calRes"></div><table id="tabStats"></table>`;
  zone.innerHTML = html;
  document.getElementById("zoneSave").style.display = "";
  document.getElementById("saveHint").textContent = cache.plannings[state.mois]
    ? "Un planning est déjà enregistré pour ce mois : l'enregistrement le remplacera."
    : "";
  const adm = !!currentUser.admin;
  const showAlt = i => {
    lastRes.alt = i;
    lastRes.dirty = false;
    const sol = res.solutions[i];
    const render = () => {
      renderPlanningCal(document.getElementById("calRes"), daysOfMonth(state.mois), sol.assign,
        adm ? key => openEditJour(key, {
          assign: sol.assign, personnes: res.personnes, besoins: cache.besoins,
          onValide: () => {
            const st = computeStats(sol.assign, res.personnes, state.mois);
            sol.load = st.map(s => s.jours);
            sol.weLoad = st.map(s => s.weekends);
            lastRes.dirty = true;
            render();
          }
        }) : null);
      renderStatsTable(document.getElementById("tabStats"), res.personnes, computeStats(sol.assign, res.personnes, state.mois));
      const dh = document.getElementById("dirtyHint");
      if (dh) dh.textContent = lastRes.dirty ? "✏️ Retouché manuellement (clic sur un jour)." : "";
    };
    render();
    zone.querySelectorAll(".alt-btns button").forEach((b, bi) => b.classList.toggle("active", bi === i));
  };
  zone.querySelectorAll(".alt-btns button").forEach(b => b.onclick = () => showAlt(parseInt(b.dataset.alt, 10)));
  showAlt(0);
  showTab("resultat");
}

// ====== Suivi (admin) ======
function renderSuivi() {
  const zone = document.getElementById("zoneSuivi");
  const personnes = permanentsList();
  const moisList = Object.keys(cache.plannings).sort();
  if (!personnes.length || !moisList.length) {
    zone.innerHTML = "<p class='legend'>" + (!moisList.length ? "Aucun planning enregistré." : "Aucun permanent.") + "</p>";
    return;
  }
  let html = "<table class='tab-suivi'><tr><th>Permanent</th>";
  moisList.forEach(m => html += "<th>" + esc(moisLabel(m)) + "</th>");
  html += "<th>Total</th></tr>";
  let totJ = 0, totW = 0;
  personnes.forEach(p => {
    html += "<tr><td>" + esc(p.nom) + "</td>";
    let tj = 0, tw = 0;
    moisList.forEach(m => {
      const contenu = cache.plannings[m];
      const st = contenu && contenu.assign ? computeStats(contenu.assign, personnes, m) : personnes.map(() => ({ jours: 0, weekends: 0 }));
      const i = personnes.findIndex(x => x.id === p.id);
      const s = st[i] || { jours: 0, weekends: 0 };
      tj += s.jours; tw += s.weekends;
      html += "<td>" + s.jours + " (" + s.weekends + ")</td>";
    });
    totJ += tj; totW += tw;
    html += "<td><b>" + tj + " (" + tw + ")</b></td></tr>";
  });
  html += "<tr><td><b>Total</b></td>";
  moisList.forEach(m => {
    const st = computeStats(cache.plannings[m].assign, personnes, m);
    const j = st.reduce((s, x) => s + x.jours, 0), w = st.reduce((s, x) => s + x.weekends, 0);
    html += "<td><b>" + j + " (" + w + ")</b></td>";
  });
  html += "<td><b>" + totJ + " (" + totW + ")</b></td></tr></table>";
  zone.innerHTML = html;
}

// ====== Plannings persistants ======
async function savePlanning() {
  if (!lastRes || busy) return;
  busy = true;
  const btn = document.getElementById("btnSavePlanning");
  btn.disabled = true;
  showOverlay("Enregistrement du planning…");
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
  finally { hideOverlay(); busy = false; btn.disabled = false; }
}

function renderPlanningTab() {
  const sel = document.getElementById("selPlanning");
  const moisList = Object.keys(cache.plannings).sort();
  const prev = state.planningMois;
  sel.innerHTML = "";
  const adm = !!(currentUser && currentUser.admin);
  const hide = ["btnDelPlanning", "btnEditPlanning", "btnSaveEdit", "btnCancelEdit"];
  hide.forEach(id => { document.getElementById(id).style.display = "none"; });
  document.getElementById("tabPlanningStats").innerHTML = "";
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
  const personnes = permanentsList();
  const editing = adm && state.planningEdit && state.planningDraft;
  const assign = editing ? state.planningDraft : contenu.assign;
  renderPlanningCal(document.getElementById("calPlanning"), daysOfMonth(state.planningMois), assign,
    editing ? key => openEditJour(key, {
      assign: state.planningDraft, personnes, besoins: cache.besoins,
      onValide: () => renderPlanningTab()
    }) : null);
  if (adm) renderStatsTable(document.getElementById("tabPlanningStats"), personnes, computeStats(assign, personnes, state.planningMois));
  const pub = cache.planningDates[state.planningMois];
  document.getElementById("planningInfo").textContent =
    "Planning de " + moisLabel(state.planningMois) + (editing ? " — ✏️ mode édition" : "") +
    (pub ? " · publié le " + new Date(pub).toLocaleString("fr-FR") : "") + ".";
  if (adm && !editing) {
    document.getElementById("btnDelPlanning").style.display = "";
    document.getElementById("btnEditPlanning").style.display = "";
  }
  if (editing) {
    document.getElementById("btnSaveEdit").style.display = "";
    document.getElementById("btnCancelEdit").style.display = "";
  }
}

// ====== Impression / PDF (via le navigateur, zéro dépendance) ======
function printPlanning() {
  if (!state.planningMois || !cache.plannings[state.planningMois]) return;
  showTab("planning");
  setTimeout(() => window.print(), 50);
}

// ====== Événements ======
document.querySelectorAll("#navTabs button").forEach(b => b.onclick = () => showTab(b.dataset.tab));
function setMois(ym) { state.mois = ym; state.dispoEdit = false; state.dispoBlock = false; document.getElementById("mois").value = ym; renderAll(); }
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
  state.planningEdit = false;
  state.planningDraft = null;
  renderPlanningTab();
};
document.getElementById("btnEditPlanning").onclick = () => {
  if (!state.planningMois || !cache.plannings[state.planningMois]) return;
  state.planningDraft = JSON.parse(JSON.stringify(cache.plannings[state.planningMois].assign));
  state.planningEdit = true;
  renderPlanningTab();
};
document.getElementById("btnCancelEdit").onclick = () => {
  state.planningEdit = false;
  state.planningDraft = null;
  renderPlanningTab();
};
document.getElementById("btnSaveEdit").onclick = async () => {
  const ym = state.planningMois;
  if (!ym || !state.planningDraft || busy) return;
  busy = true;
  showOverlay("Enregistrement des modifications…");
  try {
    const personnes = permanentsList();
    const st = computeStats(state.planningDraft, personnes, ym);
    const contenu = {
      assign: state.planningDraft,
      suivi: personnes.map((p, i) => ({ nom: p.nom, jours: st[i].jours, weekends: st[i].weekends }))
    };
    if (sb) {
      const res = await sb.from("plannings").upsert({ mois: ym, contenu }, { onConflict: "mois" });
      if (res.error) throw new Error(res.error.message);
    }
    cache.plannings[ym] = contenu;
    cache.planningDates[ym] = new Date().toISOString();
    if (!sb) saveLocal();
    state.planningEdit = false;
    state.planningDraft = null;
    renderAll();
    toast("Planning de " + moisLabel(ym) + " modifié et enregistré ✔ (les disponibilités ne sont pas touchées).");
  } catch (e) { toast("Erreur : " + e.message, true); }
  finally { hideOverlay(); busy = false; }
};
let comTimer = null;
async function saveComment(value) {
  const adm = !!currentUser.admin;
  const list = adm ? cache.users : [currentUser];
  const p = list[state.dispoTab] || list[0];
  if (!p) return;
  try {
    if (sb) {
      const res = await sb.from("commentaires").upsert({ permanent_id: p.id, mois: state.mois, texte: value }, { onConflict: "permanent_id,mois" });
      if (res.error) throw new Error(res.error.message);
    }
    cache.commentaires[p.id + "|" + state.mois] = value;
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
