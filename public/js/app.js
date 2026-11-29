// Relic Vault — main UI.
import { SearchCancelled, cancelSearch, lastDiagnostics, searchCombos } from "./combo-client.js";
import { cachedSearch } from "./search-cache.js";
import { Color, EffectType, ItemType, RELIC_COLORS, createGameData, isSameGroup, isSameGroupAndEqualOrBetter } from "./game-data.js";
import { availableEffects as computeAvailableEffects, buildCharacter } from "./model.js";
import { archetypesOf } from "./archetypes.js";
import { emptyBuild, familyName, familyOf, fitStacks, fromStored, newAvoid, newCategory, newWanted, orBetterFamily, ownPriorities, perStrength, signature, summary, toStored, wantsAnything } from "./builds.js";
import { ATTACK_KINDS, ELEMENT_NAMES, METRICS, NO_RATE, STATUS_NAMES, WEAPON_KINDS, WEAPON_TYPES, WINDOW, attackRows, enemyList, enemyOf, explainAttack, rankRows, schoolNames, vitals } from "./combat.js";
import { CATEGORIES, SITUATIONAL, categoryById, categoryEffects, memberStrength } from "./categories.js";
import { DIMENSIONS, combine, effectValue } from "./effect-values.js";
import { MAX_RANK, clampRank, importanceOf, rankForImportance, weightForRank } from "./priority.js";
import { findCombos, needsCombatData } from "./balance.js";
import { aimResult, inSlice, sliceOf } from "./targets.js";
import { SaveParseError, parseSave } from "./save-parser.js";
import { $, banner, colorChip, effectPicker, esc, relicCard, timeAgo, toast } from "./ui.js";

// ---------------------------------------------------------------------------
// Persistence (per-browser conveniences only; everything works without it)
// ---------------------------------------------------------------------------
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(`relicvault:${key}`);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`relicvault:${key}`, JSON.stringify(value));
    } catch {
      // storage unavailable (private window etc.)
    }
  },
};

const COLOR_FILTERS = [
  { type: undefined, color: Color.Any },
  ...RELIC_COLORS.map((color) => ({ type: ItemType.Relic, color })),
  ...RELIC_COLORS.map((color) => ({ type: ItemType.DeepRelic, color })),
];
// Character-bound effects that upstream still lets every Nightfarer pick
const ALWAYS_SELECTABLE = new Set(["improvedPoiseNearTotemStela", "defeatingEnemiesNearTotemStelaRestoresHP"]);

// Optimizer knobs layered on top of upstream's scoring
const CURSE_PENALTY = { off: { value: 0, label: "Ignore" }, light: { value: 0.15, label: "Light" }, strong: { value: 0.4, label: "Strong" } };

const state = {
  gd: null,
  saves: [],
  saveId: null,
  source: null, // "live" | "file"
  fileName: "",
  mtimeMs: 0,
  characters: [],
  charIndex: 0,
  newKeys: new Set(),
  tab: store.get("tab", "relics"),
  browse: { search: "", filter: store.get("browse.filter", 0), sell: false, newOnly: false },
  combo: {
    nightfarer: store.get("combo.nightfarer", 0),
    build: null, // working copy of the selected build; every edit is saved right away
    ui: {}, // { creating | renaming | duplicating | confirmDelete }
    result: null,
    running: false,
    error: null,
  },
  liveConnected: false,
};

const character = () => state.characters[state.charIndex];
const effectsCache = new WeakMap();
const availableEffects = (c) => {
  if (!effectsCache.has(c)) effectsCache.set(c, computeAvailableEffects(c));
  return effectsCache.get(c);
};

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------
async function boot() {
  try {
    // Optional overlay with names for effects only the More Map Variations mod has
    const mmv = await fetch("data/mmv-names.json").then((r) => (r.ok ? r.json() : null), () => null);
    const stacking = await fetch("data/stacking.json").then((r) => (r.ok ? r.json() : null), () => null);
    state.gd = createGameData(await (await fetch("data/game-data.json")).json(), mmv, stacking);
    state.presets = await fetch("data/presets.json").then((r) => (r.ok ? r.json() : []), () => []);
  } catch (err) {
    return showFatal(`Could not load game data (data/game-data.json): ${err.message}`);
  }
  migrateOldSettings();
  wireGlobalEvents();
  try {
    const res = await fetch("api/saves", { cache: "no-store" });
    if (!res.ok) throw new Error(String(res.status));
    const { saves, root } = await res.json();
    state.saves = saves;
    state.saveRoot = root;
  } catch {
    state.saves = []; // served without server.mjs: file picker only
    state.noServer = true;
  }
  if (state.saves.length > 0) {
    await loadLive(state.saves[0].id);
    connectEvents();
  } else {
    renderWelcome();
  }
  setInterval(renderStatus, 30000);
}

async function loadLive(id, { announce = false } = {}) {
  const save = state.saves.find((s) => s.id === id);
  if (!save) return;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`api/saves/${encodeURIComponent(id)}/file`, { cache: "no-store" });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      await applySave(buf, { source: "live", saveId: id, fileName: save.path.split(/[\/]/).pop(), mtimeMs: Number(res.headers.get("X-Save-Mtime")) || Date.now(), announce });
      return;
    } catch (err) {
      // The game may be mid-write; give it a moment and retry.
      if (attempt === 3) {
        if (state.characters.length) toast(`Couldn't reload the save: ${err.message}`);
        else showFatal(`Couldn't read your save: ${err.message}`);
      } else {
        await new Promise((r) => setTimeout(r, 1200));
      }
    }
  }
}

async function loadFile(file) {
  try {
    await applySave(await file.arrayBuffer(), { source: "file", saveId: `file:${file.name}`, fileName: file.name, mtimeMs: file.lastModified });
  } catch (err) {
    toast(err instanceof SaveParseError ? err.message : `Couldn't read ${file.name}: ${err.message}`, 7000);
  }
}

async function applySave(buffer, { source, saveId, fileName, mtimeMs, announce }) {
  const parsed = await parseSave(buffer);
  const characters = parsed.slots.filter((s) => s.name).map((s) => buildCharacter(s, state.gd));
  if (characters.length === 0) throw new SaveParseError("No characters found in this save.");

  const prevChar = character();
  const sameSave = state.saveId === saveId;
  state.source = source;
  state.saveId = saveId;
  state.fileName = fileName;
  state.mtimeMs = mtimeMs;
  state.characters = characters;
  const remembered = store.get(`char:${saveId}`, null);
  const keep = sameSave && prevChar ? characters.findIndex((c) => c.index === prevChar.index) : characters.findIndex((c) => c.index === remembered);
  state.charIndex = keep >= 0 ? keep : 0;

  const before = sameSave && prevChar ? new Set(prevChar.relics.map((r) => r.key)) : null;
  updateNewRelics();
  if (!before) {
    banner("Relics Retrieved");
    toast(`Welcome to Relic Vault. ${character().name} carries ${character().relics.length} relics.`);
  }
  if (announce && before) {
    const added = character().relics.filter((r) => !before.has(r.key)).length;
    const now = new Set(character().relics.map((r) => r.key));
    const removed = [...before].filter((k) => !now.has(k)).length;
    // The game saves often mid-run; only speak up when the relic list actually changed
    if (added || removed) toast(`Save updated — ${added} new relic${added === 1 ? "" : "s"}${removed ? `, ${removed} sold or removed` : ""}`);
    if (added) banner(added === 1 ? "Relic Acquired" : `${added} Relics Acquired`);
  }
  renderAll();
}

/** "NEW" = relics not in the baseline the user last marked as seen for this save + character. */
function updateNewRelics() {
  const c = character();
  const key = `seen2:${state.saveId}:${c.index}`;
  const baseline = store.get(key, null);
  if (baseline === null) {
    store.set(key, c.relics.map((r) => r.key));
    state.newKeys = new Set();
  } else {
    const seen = new Set(baseline);
    state.newKeys = new Set(c.relics.filter((r) => !seen.has(r.key)).map((r) => r.key));
  }
  if (state.newKeys.size === 0) state.browse.newOnly = false;
}

function markAllSeen() {
  const c = character();
  store.set(`seen2:${state.saveId}:${c.index}`, c.relics.map((r) => r.key));
  state.newKeys = new Set();
  state.browse.newOnly = false;
  renderBrowse();
}

function connectEvents() {
  const es = new EventSource("api/events");
  let timer;
  es.onopen = () => { state.liveConnected = true; renderStatus(); };
  es.onerror = () => { state.liveConnected = false; renderStatus(); };
  es.addEventListener("save-changed", (ev) => {
    const { id } = JSON.parse(ev.data);
    if (state.source !== "live" || id !== state.saveId) return;
    // Let the game finish writing before reading.
    clearTimeout(timer);
    timer = setTimeout(() => loadLive(id, { announce: true }), 1500);
  });
}

// ---------------------------------------------------------------------------
// Rendering: shell
// ---------------------------------------------------------------------------
function showFatal(message) {
  $("#app").innerHTML = `<div class="error-box">${esc(message)}</div>`;
}

function renderWelcome() {
  $("#tabs").hidden = true;
  $("#character-picker").hidden = true;
  renderStatus();
  const where = state.saveRoot ? `<code>${esc(state.saveRoot)}\\&lt;SteamID&gt;\\NR0000.sl2</code>` : "<code>%APPDATA%\\Nightreign\\&lt;SteamID&gt;\\NR0000.sl2</code>";
  $("#app").innerHTML = `<section class="welcome">
    <p class="flourish">✦ ✦ ✦</p>
    <p class="lede">${state.noServer ? "Open your save file to get started." : "No Nightreign save was found automatically."} Your save lives at ${where}.</p>
    <div class="actions">
      <label class="btn btn-primary"><input type="file" accept=".sl2,.co2,.bak" hidden data-file /> Open save file…</label>
    </div>
    <p class="muted">…or drag and drop it anywhere on this page.</p>
    ${safetyNote()}
  </section>`;
}

const safetyNote = () => `<div class="safety stone">
  <h2>✓ Ban-safe by design</h2>
  <ul>
    <li>Reads a <b>copy of the save bytes</b> only. It never writes to, locks, or modifies your save.</li>
    <li>Never touches the game process, its memory or files, so Easy Anti-Cheat has nothing to see.</li>
    <li>Runs entirely on this PC (localhost). No uploads, no analytics.</li>
  </ul>
</div>`;

function renderAll() {
  $("#tabs").hidden = false;
  renderCharacterPicker();
  renderStatus();
  renderTabs();
  if (state.tab === "combo") {
    renderCombo();
    scheduleSearch(); // relics may have changed (live refresh) or the page was just restored
  } else {
    renderBrowse();
  }
}

function renderCharacterPicker() {
  const el = $("#character-picker");
  el.hidden = false;
  el.innerHTML = state.characters.length > 1
    ? `<select aria-label="Character">${state.characters.map((c, i) => `<option value="${i}" ${i === state.charIndex ? "selected" : ""}>${esc(c.name)} — ${c.relics.length} relics</option>`).join("")}</select>`
    : `<span class="muted">Character:</span> <b>${esc(character().name)}</b> <span class="muted">· ${character().relics.length} relics</span>`;
}

function renderStatus() {
  const el = $("#save-status");
  if (!state.source) {
    el.className = "save-status";
    el.innerHTML = "";
    return;
  }
  if (state.source === "live") {
    el.className = `save-status ${state.liveConnected ? "live" : ""}`;
    const picker = state.saves.length > 1
      ? `<select data-save-select aria-label="Save file">${state.saves.map((s) => `<option value="${esc(s.id)}" ${s.id === state.saveId ? "selected" : ""}>${esc(s.label)}</option>`).join("")}</select>`
      : "";
    el.innerHTML = `${picker}<span class="dot"></span><span title="Auto-refreshes when the game saves">${state.liveConnected ? "Live" : "Reconnecting…"} · saved ${timeAgo(state.mtimeMs)}</span>`;
  } else {
    el.className = "save-status file";
    el.innerHTML = `<span class="dot"></span><span>${esc(state.fileName)}</span>${state.saves.length ? ` <button class="btn btn-ghost" data-action="back-live" style="padding:2px 8px">Back to live save</button>` : ""}`;
  }
}

function renderTabs() {
  for (const b of document.querySelectorAll("#tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === state.tab));
}

// ---------------------------------------------------------------------------
// Relics tab
// ---------------------------------------------------------------------------
function browseMatches() {
  const { search, filter, sell, newOnly } = state.browse;
  const f = COLOR_FILTERS[filter] ?? COLOR_FILTERS[0];
  const term = search.trim().toLowerCase();
  return character().relics.filter((r) => {
    if (sell && !(r.redundant && r.sellable)) return false;
    if (newOnly && !state.newKeys.has(r.key)) return false;
    if (f.type === ItemType.DeepRelic && !r.isDeep) return false;
    if (f.type !== undefined && f.type !== ItemType.DeepRelic && r.isDeep) return false;
    if (f.color !== Color.Any && r.color !== f.color) return false;
    return !term || r.searchText.includes(term);
  });
}

function renderBrowse() {
  const c = character();
  const unknown = state.gd.unknownItems.size + state.gd.unknownEffects.size;
  $("#app").innerHTML = `
    <div class="toolbar">
      <div id="browse-search"></div>
      <div class="segmented" role="group" aria-label="Color filter">
        ${COLOR_FILTERS.map((f, i) => `${i === 5 ? '<span class="seg-label">Deep</span>' : ""}<button type="button" data-filter="${i}" aria-pressed="${i === state.browse.filter}" title="${f.color === Color.Any ? "All relics" : `${f.type === ItemType.DeepRelic ? "Deep" : "Normal"} ${["", "red", "blue", "yellow", "green"][f.color]} relics`}">${colorChip(f.color, f.type === ItemType.DeepRelic)}</button>`).join("")}
      </div>
      <label class="toggle" title="Duplicates and relics outclassed by another relic of the same color"><input type="checkbox" data-toggle="sell" ${state.browse.sell ? "checked" : ""}/> Sell candidates</label>
      ${state.newKeys.size ? `<label class="toggle"><input type="checkbox" data-toggle="newOnly" ${state.browse.newOnly ? "checked" : ""}/> New only (${state.newKeys.size})</label><button class="btn btn-ghost" data-action="mark-seen">Mark all seen</button>` : ""}
    </div>
    <div class="summary" id="browse-summary"></div>
    ${unknown ? `<div class="toolbar"><div class="warn-box">${state.gd.unknownItems.size} relic type(s) and ${state.gd.unknownEffects.size} effect(s) in your save aren't in the data tables yet (newer game patch?). Run <code>node scripts/update-data.mjs</code> to refresh.</div></div>` : ""}
    ${c.warning ? `<div class="toolbar"><div class="warn-box">${esc(c.warning)}</div></div>` : ""}
    <div class="content" id="browse-grid"></div>`;

  const picker = effectPicker($("#browse-search"), {
    placeholder: "Search relics by name or effect…",
    getOptions: () => availableEffects(c),
    onInput: (text) => {
      state.browse.search = text;
      scheduleGrid();
    },
  });
  picker.setValue(state.browse.search);
  renderBrowseGrid();
}

let gridTimer;
function scheduleGrid() {
  clearTimeout(gridTimer);
  gridTimer = setTimeout(renderBrowseGrid, 60);
}

function renderBrowseGrid() {
  const c = character();
  const matches = browseMatches();
  const f = COLOR_FILTERS[state.browse.filter] ?? COLOR_FILTERS[0];
  const byColor = f.color !== Color.Any;
  const search = state.browse.search.trim();
  const normal = matches.filter((r) => !r.isDeep);
  const deep = matches.filter((r) => r.isDeep);
  const total = c.relics.length;
  $("#browse-summary").innerHTML = matches.length === total
    ? `Showing all <b>${normal.length}</b> relics and <b>${deep.length}</b> deep relics on <b>${esc(c.name)}</b>, newest first (in-game "Order Found")`
    : `Showing <b>${normal.length}</b> matching relics and <b>${deep.length}</b> matching deep relics out of ${total} on <b>${esc(c.name)}</b>`;

  const section = (title, list, hint) => list.length === 0 ? "" : `
    <h2 class="group-title">${title} <small>${list.length} · ${hint}</small></h2>
    <div class="grid">${list.map((r) => relicCard(r, { search, byColor, isNew: state.newKeys.has(r.key) })).join("")}</div>`;
  const hint = byColor ? `rows/columns match the in-game ${["", "red", "blue", "yellow", "green"][f.color]} filter` : "rows of 8, like the in-game grid";
  $("#browse-grid").innerHTML = matches.length === 0
    ? `<div class="empty"><strong>No relics found</strong><span>${state.browse.sell ? "Nothing to sell with these filters. Nice." : "Try a different search or filter."}</span></div>`
    : section("Relics", normal, hint) + section("Deep Relics", deep, hint);
}

function openCompare(uid) {
  const relic = character().relics.find((r) => r.uid === uid);
  if (!relic?.redundant) return;
  const f = COLOR_FILTERS[state.browse.filter] ?? COLOR_FILTERS[0];
  const byColor = f.color !== Color.Any;
  $("#compare-reason").textContent = relic.redundant.outclassed
    ? "This relic is outclassed: the relic on the right has every one of its effects at an equal or higher level, plus more."
    : "This relic is a duplicate: the relic on the right has the same effects at the same level.";
  $("#compare-body").innerHTML = `
    <div><div class="label">Sell this one</div>${relicCard(relic, { byColor, showSell: false })}</div>
    <div><div class="label">Keep this one</div>${relicCard(relic.redundant.relic, { byColor, showSell: false })}</div>`;
  $("#compare-dialog").showModal();
}

// ---------------------------------------------------------------------------
// Combo Finder tab: Nightfarer -> build -> wanted and avoided effects. Every vessel of the
// Nightfarer is searched.
// ---------------------------------------------------------------------------
const nightfarer = () => state.gd.nightfarers.find((n) => n.id === state.combo.nightfarer) ?? state.gd.nightfarers[0];
const orBetter = (e) => e.stacks && !e.maxLevel;
const effectLabel = (e) => `${e.name}${orBetter(e) ? " (or better)" : ""}`;



/**
 * Every effect this Nightfarer can use: their own effects first, then A-Z with MMV-only ones last. Effects in none of
 * the character's relics are listed too (dimmed by the picker). MMV-only effects are offered
 * on modded saves, or when a relic has one. Effects already in the build are left out.
 */
/** Can this Nightfarer use `e` here? Their own and shared effects; MMV-only ones on modded saves or when owned. */
function usableHere(e) {
  const nf = state.combo.nightfarer;
  const modded = /\.co2$/i.test(state.fileName ?? "");
  return Boolean(e) && !e.unknown &&
    (!e.mmv || modded || availableEffects(character()).includes(e)) &&
    (e.nightfarer === undefined || e.nightfarer === nf || ALWAYS_SELECTABLE.has(e.slug));
}
function selectableEffects() {
  const nf = state.combo.nightfarer;
  const b = state.combo.build;
  const used = new Set(b ? [...b.wanted, ...b.avoid].map((e) => e.effectKey) : []);
  return state.gd.effectsByKey
    .filter((e) => usableHere(e) && !used.has(e.key))
    .sort((a, b) => (b.nightfarer === nf) - (a.nightfarer === nf) || Boolean(a.mmv) - Boolean(b.mmv) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}
/** Wanted-effect choices: one entry per strength family (its weakest level), none already in the build. */
function wantOptions() {
  const taken = new Set((state.combo.build?.wanted ?? []).map((w) => state.gd.effectByKey(w.effectKey)).filter((e) => familyOf(state.gd, e)).map((e) => e.group));
  const out = [];
  for (const e of selectableEffects()) {
    if (e.type === EffectType.Debuff) continue;
    const family = familyOf(state.gd, e);
    if (!family) { out.push(e); continue; }
    if (taken.has(e.group)) continue;
    taken.add(e.group);
    out.push(family[0]);
  }
  return out;
}
/** Picker label: families by their plain name, since strength is chosen on the card. */
const wantLabel = (e) => (familyOf(state.gd, e) ? familyName(state.gd, e) : effectLabel(e));

/** Text the picker searches: a family is found by any of its strengths ("Physical Attack Up +3"). */
const wantSearch = (e) => [wantLabel(e), ...(familyOf(state.gd, e) ?? []).map((m) => m.name)].join("\n");

/** This effect or (for a family) any stronger level, as the search counts it. */
const atLeast = (e) => (orBetterFamily(state.gd, e) ? familyOf(state.gd, e).filter((m) => m === e || m.level >= e.level) : [e]);
const owned = (e) => atLeast(e).some(inRelics);
// Curses first, then anything else a build might want to keep out
const avoidOptions = () => {
  const all = selectableEffects();
  return [...all.filter((e) => e.type === EffectType.Debuff), ...all.filter((e) => e.type !== EffectType.Debuff)];
};
const inRelics = (e) => availableEffects(character()).includes(e);
const notInRelicsHint = (e) => (owned(e) ? "" : "not in your relics");

// ---------------------------------------------------------------------------
// Effect categories (categories.js): one wanted entry that covers every matching effect, each weighed by
// its real strength where known (effect-values.js).
// ---------------------------------------------------------------------------
/** The category's effects this Nightfarer can use. */
const categoryMembers = (cat) => categoryEffects(state.gd, cat).filter(usableHere);
/** Members a build's category entry counts: not unticked, not on the Avoid list. */
function activeMembers(entry, build = state.combo.build) {
  const cat = categoryById(entry.id);
  if (!cat) return [];
  const avoided = new Set(build.avoid.map((a) => a.effectKey));
  return categoryMembers(cat).filter((e) => !entry.exclude.includes(e.key) && !avoided.has(e.key));
}
/** "+10.5% dmg" for a member's value in this category, "" when unknown. */
function memberValueText(cat, e) {
  const v = cat.dim && effectValue(e)?.[cat.dim];
  return typeof v === "number" ? DIMENSIONS[cat.dim].show(v) : "";
}

// ---------------------------------------------------------------------------
// Stacking, as the search counts it (data/stacking.json corrects the game data): every copy of an
// effect that stacks counts; an effect that doesn't stack counts once per different strength.
// ---------------------------------------------------------------------------
/** Does relic effect `e` count toward the wanted `effect` (itself, or a stronger level of its family)? */
const countsToward = (effect, e) => e === effect || (!perStrength(state.gd, effect) && (e.stacks || familyOf(state.gd, effect)) && isSameGroupAndEqualOrBetter(effect, e));

/** How many times `effects` (from one combo) count toward `effect`. */
function stackCount(effect, effects) {
  let n = 0;
  const once = new Set();
  for (const e of effects) {
    if (!countsToward(effect, e)) continue;
    if (e.stacks) n++;
    else if (!once.has(e)) { once.add(e); n++; }
  }
  return n;
}

/** "stacks", "only different strengths stack", or "doesn't stack", for the strengths that count. */
function stackRule(effect) {
  const levels = atLeast(effect);
  const stacking = levels.filter((e) => e.stacks).length;
  if (stacking === levels.length) return { tag: "stacks", count: true, title: "Every copy adds up" };
  if (stacking === 0) {
    return levels.length > 1
      ? { tag: "strengths stack", count: true, title: "A second copy of the same strength does nothing, but different strengths add up" }
      : { tag: "doesn't stack", count: false, title: "A second copy does nothing" };
  }
  return { tag: "partly stacks", count: true, title: `Copies of ${levels.filter((e) => e.stacks).map(strengthTick).join(", ")} add up; ${levels.filter((e) => !e.stacks).map(strengthTick).join(", ")} count once each` };
}

/** Most counts of `effect` one vessel could reach with this character's relics (greedy per slot). */
function maxStacksFor(effect) {
  if (!stackRule(effect).count) return 1;
  const c = character();
  const deepOff = !state.combo.build?.includeDeep;
  const nf = state.combo.nightfarer;
  const usable = (r) => r.effects.flat().filter((e) => (e.nightfarer === undefined || e.nightfarer === nf) && countsToward(effect, e));
  const normal = c.relics.filter((r) => !r.isDeep && usable(r).length);
  const deep = c.relics.filter((r) => r.isDeep && usable(r).length);
  let best = 0;
  for (const vessel of nightfarer().vessels) {
    const picked = [];
    vessel.slots.forEach((slot, i) => {
      if (i >= 3 && deepOff) return;
      const pool = (i >= 3 ? deep : normal).filter((r) => (slot === Color.Any || r.color === slot) && !picked.includes(r));
      const now = stackCount(effect, picked.flatMap(usable));
      let gain = 0, pick;
      for (const r of pool) {
        const g = stackCount(effect, [...picked, r].flatMap(usable)) - now;
        if (g > gain) { gain = g; pick = r; }
      }
      if (pick) picked.push(pick);
    });
    best = Math.max(best, stackCount(effect, picked.flatMap(usable)));
  }
  return best;
}

// ---------------------------------------------------------------------------
// Builds. data/presets.json builds are listed alongside the ones made here. The server never
// writes files, so editing a file build saves a copy in this browser under the same id, and
// deleting one hides it.
// ---------------------------------------------------------------------------
const userBuilds = () => store.get("builds", []);
const hiddenPresets = () => store.get("builds.hidden", []);

function storedBuilds() {
  const mine = userBuilds();
  const byId = new Map(mine.map((b) => [b.id, b]));
  const hidden = new Set(hiddenPresets());
  const presets = (state.presets ?? []).filter((b) => !hidden.has(b.id));
  const presetIds = new Set((state.presets ?? []).map((b) => b.id));
  return [...presets.map((b) => byId.get(b.id) ?? b), ...mine.filter((b) => !presetIds.has(b.id))];
}
const buildsFor = (nf) => storedBuilds().filter((b) => b.nightfarer === nf);
const newBuildId = () => `user-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

function selectBuild(id, { quiet = false } = {}) {
  const stored = storedBuilds().find((b) => b.id === id);
  if (!stored) return;
  const { build, missing } = fromStored(state.gd, stored);
  leaveBuild();
  state.combo.build = build;
  state.combo.nightfarer = build.nightfarer;
  state.combo.ui = {};
  store.set("combo.active", { ...store.get("combo.active", {}), [build.nightfarer]: id });
  saveNightfarer();
  if (quiet) return;
  const absent = build.wanted.filter((e) => !owned(state.gd.effectByKey(e.effectKey))).length;
  const notes = [
    absent && `${absent} wanted effect${absent === 1 ? " isn't" : "s aren't"} on ${character().name}'s relics`,
    missing && `${missing} unknown effect(s) skipped`,
  ].filter(Boolean);
  if (notes.length) toast(`${build.name}: ${notes.join(", ")}`);
}

/** Makes sure the working build belongs to the selected Nightfarer (last used, else their first). */
function ensureBuild() {
  const nf = state.combo.nightfarer;
  const b = state.combo.build;
  const list = buildsFor(nf);
  if (b && b.nightfarer === nf && list.some((s) => s.id === b.id)) return;
  const remembered = store.get("combo.active", {})[nf];
  const pick = list.find((s) => s.id === remembered) ?? list[0];
  state.combo.build = null;
  if (pick) selectBuild(pick.id, { quiet: true });
}

function persistBuild() {
  const b = state.combo.build;
  if (!b) return;
  const stored = toStored(state.gd, b);
  const mine = userBuilds();
  const i = mine.findIndex((x) => x.id === b.id);
  if (i >= 0) mine[i] = stored; else mine.push(stored);
  store.set("builds", mine);
}

function saveNightfarer() {
  store.set("combo.nightfarer", state.combo.nightfarer);
}

/** One-time move of the old per-Nightfarer working setup into a "Recovered build" when it isn't already a build. */
function migrateOldSettings() {
  if (store.get("builds.migrated", false)) return;
  const old = store.get("combo.settings", {});
  const known = new Set(storedBuilds().map((s) => signature(fromStored(state.gd, s).build)));
  const mine = userBuilds();
  for (const [nf, s] of Object.entries(old ?? {})) {
    if (!state.gd.nightfarers.some((n) => n.id === Number(nf)) || !s?.selectedEffects?.length) continue;
    const effects = s.selectedEffects
      .map((e) => ({ slug: state.gd.effectByKey(e.effectKey)?.slug, min: e.minStacks, max: e.maxStacks, ...(e.rank !== undefined ? { rank: e.rank } : { weight: e.weight }) }))
      .filter((e) => e.slug);
    const { build } = fromStored(state.gd, { id: newBuildId(), name: "Recovered build", nightfarer: Number(nf), excludeDeepEffects: s.excludeDeepEffects, cursePenalty: s.cursePenalty, effects });
    if (build.wanted.length + build.avoid.length === 0 || known.has(signature(build))) continue;
    mine.push(toStored(state.gd, build));
  }
  store.set("builds", mine);
  store.set("builds.migrated", true);
}

function createBuild(name, from = null) {
  const id = newBuildId();
  const build = from ? { ...structuredClone(from), id, name } : emptyBuild(id, name, state.combo.nightfarer);
  leaveBuild();
  state.combo.build = build;
  state.combo.ui = {};
  store.set("combo.active", { ...store.get("combo.active", {}), [build.nightfarer]: id });
  comboChanged();
  if (folded().has("3")) toggleFold("3"); // a new build is edited next
  if (!from) $("#want-picker input")?.focus();
}

function deleteBuild() {
  const b = state.combo.build;
  if (!b) return;
  store.set("builds", userBuilds().filter((x) => x.id !== b.id));
  if ((state.presets ?? []).some((x) => x.id === b.id)) store.set("builds.hidden", [...hiddenPresets(), b.id]);
  toast(`Deleted "${b.name}"`);
  leaveBuild();
  state.combo.build = null;
  state.combo.ui = {};
  renderCombo();
  scheduleSearch();
}

function confirmName() {
  const input = $("[data-build-name]");
  const name = input?.value.trim();
  if (!name) return input?.focus();
  const ui = state.combo.ui;
  if (ui.renaming) {
    state.combo.build.name = name;
    state.combo.ui = {};
    comboChanged({ search: false });
  } else {
    createBuild(name, ui.duplicating ? state.combo.build : null);
  }
}

function startNaming(mode) {
  state.combo.ui = { [mode]: true };
  renderCombo();
  const input = $("[data-build-name]");
  input?.focus();
  input?.select();
}

// ---------------------------------------------------------------------------
// Editing effects (every change is saved to the build right away)
// ---------------------------------------------------------------------------
function addWanted(effect, { rank, focus = true } = {}) {
  const b = state.combo.build;
  if (!b || b.wanted.some((e) => e.effectKey === effect.key)) return;
  // Another strength of a family that is one entry: move that entry to this strength, keeping its importance
  const same = orBetterFamily(state.gd, effect) && b.wanted.find((w) => isSameGroup(state.gd.effectByKey(w.effectKey), effect));
  if (same) {
    Object.assign(same, fitStacks(state.gd, { ...same, effectKey: effect.key }));
    return comboChanged();
  }
  // Same rules as upstream: a stackable effect replaces other levels of its group,
  // and only one "starting armament" bonus of each kind can apply.
  b.wanted = b.wanted.filter((entry) => {
    const e = state.gd.effectByKey(entry.effectKey);
    if (isSameGroup(e, effect) && e.stacks === true && effect.stacks === true) return false;
    if (e.startingBonus !== undefined && e.startingBonus === effect.startingBonus) return false;
    return true;
  });
  const entry = newWanted(state.gd, effect);
  if (rank !== undefined) entry.rank = clampRank(rank);
  b.wanted.push(entry);
  comboChanged();
  if (focus) $("#want-picker input")?.focus({ preventScroll: true }); // keep typing to add more
}

/** Makes a wanted effect one that every combo must have, or one that only counts by its importance. */
function setRequired(entry, required) {
  entry.minStacks = required ? Math.max(1, entry.minStacks) : 0;
  entry.maxStacks = Math.max(entry.maxStacks, entry.minStacks);
}

/** Runs a change made inside a trait card and keeps that card where it was on screen (cards above it may come or go). */
function keepInPlace(el, change) {
  const { cat } = el.closest("[data-cat]").dataset;
  const top = () => document.querySelector(`[data-cat="${CSS.escape(cat)}"]`)?.getBoundingClientRect().top;
  const before = top();
  change();
  $(".editor").scrollTop += (top() ?? before) - before;
  if (getComputedStyle($(".editor")).overflowY === "visible") window.scrollBy(0, (top() ?? before) - before);
}

function addAvoid(effect) {
  const b = state.combo.build;
  if (!b || b.avoid.some((e) => e.effectKey === effect.key)) return;
  b.avoid.push(newAvoid(effect));
  comboChanged();
  $("#avoid-picker input")?.focus();
}

function addCategory(cat) {
  const b = state.combo.build;
  if (!b) return;
  b.categories ??= [];
  if (b.categories.some((c) => c.id === cat.id)) return;
  b.categories.push(newCategory(cat));
  comboChanged();
}

function comboChanged({ rerender = true, search = true } = {}) {
  persistBuild();
  saveNightfarer();
  if (rerender) renderCombo();
  if (search) scheduleSearch();
}

let arrangeTimer;
/** While an importance slider moves: reorders what was found by the new mix. Letting go searches again. */
function rearrange() {
  const { result, running } = state.combo;
  if (!result?.arrange || running || arrangeTimer) return;
  arrangeTimer = setTimeout(() => {
    arrangeTimer = null;
    if (state.combo.result !== result || state.combo.running) return;
    Object.assign(result, result.arrange(state.combo.build));
    renderComboResults();
  }, 120);
}

let searchTimer;
function scheduleSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runComboSearch, 150);
}

// Results already found this visit, so going back to a build (or a live save refresh that left the
// relics as they were) shows them at once. Keyed by everything a search depends on: what the build asks
// for (signature), the relics themselves (not the parsed objects, which a refresh replaces) and
// which game's numbers apply. Oldest dropped first.
const SEARCH_CACHE_SIZE = 30;
const searchCache = new Map();
const relicPrints = new WeakMap();
function relicPrint(ch) {
  if (!relicPrints.has(ch)) relicPrints.set(ch, ch.relics.map((r) => `${r.key}@${r.coordinates.join(",")}`).join("|"));
  return relicPrints.get(ch);
}
const searchKey = (b) => `${/\.co2$/i.test(state.fileName ?? "") ? "mmv" : "vanilla"}\n${signature(b)}\n${relicPrint(character())}`;

/** Shows a found result for the build `b` (fresh or from the cache). */
function showFound(b, result, aims) {
  state.combo.aims = aims;
  state.combo.result = result;
  state.combo.running = false;
  state.combo.error = null;
  if (!result.around.some((p) => p.key === state.combo.onlyAround)) state.combo.onlyAround = null;
  for (const x of b.categories ?? []) refreshAimCard(x);
  renderComboResults();
}

let comboRun = 0;
async function runComboSearch() {
  const run = ++comboRun;
  const b = state.combo.build;
  if (!b || !wantsAnything(b)) {
    cancelSearch();
    Object.assign(state.combo, { result: null, running: false, error: null, aims: null });
    return renderComboResults();
  }
  const key = searchKey(b);
  const hit = searchCache.get(key);
  if (hit) {
    cancelSearch();
    searchCache.delete(key);
    searchCache.set(key, hit); // most recently used last
    Object.assign(hit.result, hit.result.arrange(b), { remembered: true }); // sliders moved since may have reordered it in place
    return showFound(b, hit.result, hit.aims);
  }
  state.combo.running = true;
  state.combo.error = null;
  renderComboResults();
  const current = () => { if (run !== comboRun) throw new SearchCancelled(); };
  try {
    const data = needsCombatData(b) ? facing(await combatReady(), b.enemy) : null;
    current();
    let fresh = 0; // searches not remembered from before
    const { aims, ...found } = await findCombos({
      gd: state.gd, data: data || null, build: b, relics: character().relics, vessels: nightfarer().vessels,
      situational: SITUATIONAL[b.situational]?.factor ?? 0.5,
      cursePenalty: CURSE_PENALTY[b.cursePenalty]?.value ?? 0,
      membersOf: (c) => activeMembers(c, b),
      tick: async () => { await new Promise((r) => setTimeout(r)); current(); },
      search: async (input) => {
        current();
        const res = await cachedSearch(input, searchCombos);
        if (!res.cached) fresh++;
        current();
        return res;
      },
    });
    current();
    const result = {
      ...found,
      situational: b.situational,
      nightfarer: b.nightfarer,
      entries: b.wanted.map((e) => ({ ...e, effect: state.gd.effectByKey(e.effectKey) })),
      avoided: b.avoid.map((x) => ({ ...x, effect: state.gd.effectByKey(x.effectKey) })),
      excludeDeep: !b.includeDeep,
      remembered: fresh === 0,
    };
    if (data || !needsCombatData(b)) { // without the combat numbers it needed, don't remember it
      searchCache.set(key, { result, aims });
      while (searchCache.size > SEARCH_CACHE_SIZE) searchCache.delete(searchCache.keys().next().value);
    }
    showFound(b, result, aims);
  } catch (err) {
    if (err instanceof SearchCancelled) return;
    Object.assign(state.combo, { running: false, error: err.message, result: null });
    renderComboResults();
  }
}

// ---------------------------------------------------------------------------
// Combo Finder rendering
// ---------------------------------------------------------------------------
function renderCombo() {
  ensureBuild();
  const nf = nightfarer();
  const b = state.combo.build;
  // Re-rendering replaces the columns; keep where each one was scrolled (the effects column only
  // while it still shows the same build) so removing or changing an effect doesn't jump to the top.
  const view = `${nf.id}:${b?.id ?? ""}`;
  const keep = [...document.querySelectorAll(".combo > section:not(.results)")].map((el, i) => (i < 2 || state.combo.view === view ? el.scrollTop : 0));
  // Each open trait's effect list scrolls on its own too
  const keepLists = new Map(state.combo.view === view
    ? [...document.querySelectorAll(".category-card")].map((el) => [el.dataset.cat, el.querySelector(".members ul").scrollTop])
    : []);
  const pageY = window.scrollY;
  state.combo.view = view;
  const folds = folded();
  const rail = (n, title, note) => `<button type="button" class="rail" data-fold="${n}" aria-label="Show ${esc(title)}" title="Show ${esc(title)}"><span class="rail-arrow">▸</span><span class="rail-text"><b>${esc(title)}</b>${note ? ` ${esc(note)}` : ""}</span></button>`;
  const head = (n, title) => `<h3>${title}<button type="button" class="fold-btn" data-fold="${n}" aria-label="Fold this column" title="Fold this column">◂</button></h3>`;
  const wants = b ? b.wanted.length + (b.categories?.length ?? 0) : 0;
  $("#app").innerHTML = `<div class="combo ${[1, 2, 3].filter((n) => folds.has(String(n))).map((n) => `fold-${n}`).join(" ")}">
    <section class="col-1">
      ${rail(1, "Nightfarer", nf.name)}
      <div class="col-body">${head(1, "I · Nightfarer")}
      <div class="nf-list">${state.gd.nightfarers.map((n) => {
        const count = buildsFor(n.id).length;
        return `<label><input type="radio" name="nf" value="${n.id}" ${n.id === nf.id ? "checked" : ""}/> ${esc(n.name)}${count ? `<span class="nf-count" title="${count} build${count === 1 ? "" : "s"}">${count}</span>` : ""}</label>`;
      }).join("")}</div></div>
    </section>
    <section class="col-2 build-col">
      ${rail(2, "Build", b?.name ?? "")}
      <div class="col-body">${head(2, "II · Build")}
      ${buildColumn(nf, b)}</div>
    </section>
    <section class="col-3 editor">
      ${rail(3, "Goals & effects", wants ? `${wants} in all` : "")}
      <div class="col-body">${head(3, "III · Goals & effects")}
      ${b ? effectsEditor(b) : `<div class="empty small"><strong>No build selected</strong><span>Create a ${esc(nf.name)} build to choose effects.</span></div>`}</div>
    </section>
    <section class="results" id="combo-results"></section>
  </div>`;

  if (b) {
    effectPicker($("#want-picker"), {
      placeholder: "Search relic effects to add…", getOptions: wantOptions, label: wantLabel, searchText: wantSearch,
      hint: notInRelicsHint, clearOnPick: true, onPick: addWanted,
    });
    effectPicker($("#avoid-picker"), { placeholder: "Add a curse to avoid…", getOptions: avoidOptions, hint: notInRelicsHint, clearOnPick: true, onPick: addAvoid });
  }
  renderComboResults();
  document.querySelectorAll(".category-card").forEach((el) => { el.querySelector(".members ul").scrollTop = keepLists.get(el.dataset.cat) ?? 0; });
  document.querySelectorAll(".combo > section:not(.results)").forEach((el, i) => { el.scrollTop = keep[i] ?? 0; });
  if (keep.length) window.scrollTo(0, pageY); // narrow screens scroll the page instead of the columns
}

/** Folded columns, remembered. The Nightfarer list starts folded: its rail names who is picked. */
const folded = () => new Set(store.get("combo.folded", ["1"]));
function toggleFold(which) {
  const now = folded();
  const all = ["1", "2", "3"];
  if (which === "all") {
    const full = all.every((n) => now.has(n));
    now.clear();
    if (full) now.add("1"); else all.forEach((n) => now.add(n));
  } else if (!now.delete(which)) now.add(which);
  store.set("combo.folded", [...now]);
  for (const n of all) $(".combo")?.classList.toggle(`fold-${n}`, now.has(n));
  const btn = $("[data-fold=all]");
  if (btn) btn.textContent = foldAllLabel();
}
const foldAllLabel = () => (["1", "2", "3"].every((n) => folded().has(n)) ? "◨ Show build" : "⛶ Full width");
const showRelics = () => (state.combo.showRelics ??= store.get("combo.showRelics", true));
const relicsLabel = () => (showRelics() ? "Hide relics" : "Show relics");

const nameForm = (value, label) => `<div class="name-row">
  <input class="text-input plain" data-build-name value="${esc(value)}" placeholder="Build name" maxlength="80" />
  <button class="btn btn-primary" data-build="confirm-name">${label}</button>
  <button class="btn btn-ghost" data-build="cancel">Cancel</button>
</div>`;

function buildColumn(nf, b) {
  const ui = state.combo.ui ?? {};
  const list = buildsFor(nf.id);
  const top = ui.creating
    ? nameForm("", "Create")
    : `<button type="button" class="btn new-build" data-build="new">+ New ${esc(nf.name)} build</button>`;
  const items = list.map((s) => {
    const active = b?.id === s.id;
    if (active && ui.renaming) return `<div class="build-item active">${nameForm(b.name, "Rename")}</div>`;
    const meta = summary(active ? b : fromStored(state.gd, s).build);
    return `<button type="button" class="build-item${active ? " active" : ""}" data-build-pick="${esc(s.id)}" aria-pressed="${active}">
      <span class="bname">${esc(active ? b.name : s.name)}</span><span class="bmeta">${meta}</span>
    </button>`;
  }).join("");
  const dup = ui.duplicating ? nameForm(`${b.name} (copy)`, "Duplicate") : "";
  const actions = b && !ui.renaming && !ui.duplicating ? `<div class="build-actions">
      <button class="btn btn-ghost" data-build="rename">Rename</button>
      <button class="btn btn-ghost" data-build="duplicate">Duplicate</button>
      ${ui.confirmDelete
        ? `<button class="btn btn-danger" data-build="confirm-delete">Delete it</button><button class="btn btn-ghost" data-build="cancel">Keep</button>`
        : `<button class="btn btn-ghost" data-build="delete">Delete</button>`}
    </div>` : "";
  const options = b ? `<div class="build-options">
      <label class="switch"><input type="checkbox" data-combo="include-deep" ${b.includeDeep ? "checked" : ""}/> Use deep relic slots</label>
      <p class="muted fine">Searches all ${nf.vessels.length} of ${esc(nf.name)}'s vessels.</p>
    </div>` : "";
  return `${top}
    <div class="build-list">${items || `<p class="muted fine">No ${esc(nf.name)} builds yet.</p>`}</div>
    ${dup}${actions}${options}`;
}

/** Is a foldable editor section open? As last left, else the given default (open only while it is of use). */
const edOpen = (name, fallback) => state.combo.edOpen?.[name] ?? fallback;
function effectsEditor(b) {
  const nameOf = (k) => state.gd.effectByKey(k).name;
  // One list, most important first (required = 0): goals and single effects side by side, goals first on ties. Cards then stay
  // where they are while their sliders move; new ones join at the end.
  const place = (entry) => (entry.minStacks > 0 ? 0 : entry.rank);
  const order = (x, y) => place(x) - place(y) || nameOf(x.effectKey).localeCompare(nameOf(y.effectKey));
  const cards = (b.categories ?? []).map((c) => ({ key: `goal ${c.id}`, at: c.rank, html: categoryCard(c) }));
  // Strengths of a per-strength family share one card, placed by its most important strength
  const familyCards = new Set();
  for (const entry of [...b.wanted].sort(order)) {
    const e = state.gd.effectByKey(entry.effectKey);
    if (!perStrength(state.gd, e)) { cards.push({ key: `effect ${entry.effectKey}`, at: place(entry), html: wantedRow(entry) }); continue; }
    if (familyCards.has(e.group)) continue;
    familyCards.add(e.group);
    cards.push({ key: `family ${e.group}`, at: place(entry), html: familyCard(e) });
  }
  cards.sort((x, y) => x.at - y.at);
  if (state.combo.cardOrder?.build !== b.id) state.combo.cardOrder = { build: b.id, keys: cards.map((c) => c.key) };
  const { keys } = state.combo.cardOrder;
  for (const c of cards) if (!keys.includes(c.key)) keys.push(c.key);
  cards.sort((x, y) => keys.indexOf(x.key) - keys.indexOf(y.key));
  const avoid = [...b.avoid].sort((x, y) =>
    y.block - x.block || (x.block ? 0 : x.rank - y.rank) || nameOf(x.effectKey).localeCompare(nameOf(y.effectKey)));
  const required = b.wanted.filter((e) => e.minStacks > 0).length;
  const blocked = b.avoid.filter((a) => a.block).length;
  const cats = b.categories ?? [];
  const count = [
    cats.length && `${cats.length} goal${cats.length === 1 ? "" : "s"}`,
    b.wanted.length && `${b.wanted.length} effect${b.wanted.length === 1 ? "" : "s"}${required ? ` (${required} required)` : ""}`,
  ].filter(Boolean).join(" · ");
  const data = cats.length ? combatData() : null;
  const bosses = data ? enemyList(data).sort((x, y) => x.n.localeCompare(y.n)) : [];
  const chosen = bosses.length ? enemyOf(facing(data, b.enemy)) : null;
  const res = (e) => [0, 1].map((k) => `${STATUS_NAMES[k].toLowerCase()} ${e.r[k] >= 999 ? "immune" : e.r[k]}`).join(", ");
  const situational = cats.length ? `<div class="opt-row" title="Effects that only work in some situations: after defeating an invader, against afflicted enemies, while a buff is up …">
      <span>Situational boosts</span>
      <div class="segmented small">${Object.entries(SITUATIONAL).map(([k, v]) => `<button type="button" data-situational="${k}" aria-pressed="${(b.situational ?? "half") === k}" title="${esc(v.title)}">${v.label}</button>`).join("")}</div>
    </div>${chosen ? `<div class="opt-row" title="Poison and scarlet rot are measured on this boss over a fight: an attack that inflicts them counts its 'facing poisoned / rotting enemy' boosts for as long as they are on, plus the damage they deal. Its resistance grows after each time, as in the game.">
      <span>Ailments on</span>
      <select data-enemy>${bosses.map((e) => `<option value="${e.id}" ${e.id === chosen.id ? "selected" : ""}>${esc(e.n)} · ${res(e)}</option>`).join("")}</select>
    </div>` : ""}` : "";
  return `
    <div class="ed-block wanted-block">
      <div id="want-picker"></div>
      <h4 class="ed-title">What the build is made of <small>${count || "nothing yet"}</small></h4>
      <div data-make-up>${makeUp(b)}</div>
      ${situational}
      ${cards.length
        ? `<ul class="picked">${cards.map((c) => c.html).join("")}</ul>`
        : `<p class="muted fine ed-help">Pick goals below (DPS, Max HP, Ult spam …) or search for a relic effect above, and set how important each is with its slider. Results are ordered by how well they match that mix. A damage goal finds the weapon, skill or spell that ends up strongest with your relics; other goals count every relic effect that adds to them by its real strength. An <b>effect</b> has its own importance, even when a goal covers it too.</p>`}
    </div>
    <details class="ed-block traits-block" data-ed="traits" ${edOpen("traits", !cards.length) ? "open" : ""}>
      <summary class="ed-title">${cards.length ? "Add another goal" : "What is this build about?"} <small>damage, big hits, ult spam, pots, tank …</small></summary>
      ${cards.length ? "" : playstyles(b)}
      ${traitBoard(b)}
    </details>
    <details class="ed-block avoid-block" data-ed="avoid" ${edOpen("avoid", b.avoid.length > 0) ? "open" : ""}>
      <summary class="ed-title">Avoid <small>${b.avoid.length ? `${blocked} blocked · ${b.avoid.length - blocked} ranked` : "none yet"}</small></summary>
      <div id="avoid-picker"></div>
      ${b.avoid.length
        ? `<ul class="avoid-list">${avoid.map(avoidRow).join("")}</ul>`
        : `<p class="muted fine ed-help"><b>Block</b> a curse to rule out every relic that carries it, or set how much it counts against a combo.</p>`}
      <div class="opt-row" title="How much curses that are not on this list count against a combo">
        <span>Other curses</span>
        <div class="segmented small">${Object.entries(CURSE_PENALTY).map(([k, v]) => `<button type="button" data-curse="${k}" aria-pressed="${b.cursePenalty === k}">${v.label}</button>`).join("")}</div>
      </div>
      ${b.includeDeep ? "" : `<p class="muted fine">Deep relic slots are off, so no curses can show up.</p>`}
    </details>`;
}

/** A slider for how important something is. `attr`: what it belongs to; `note`: what that comes to, shown next to it. */
function slider(attr, rank, label, note = "") {
  const at = importanceOf(rank);
  return `<input type="range" class="imp" min="1" max="${MAX_RANK}" step="1" value="${at}" ${attr} style="--at:${((at - 1) / (MAX_RANK - 1)) * 100}%" aria-label="${esc(label)}" aria-valuetext="${at} of ${MAX_RANK}" />${note === null ? "" : `<output class="imp-note">${note}</output>`}`;
}

/** Each goal's part of the build: its importance among all goals. */
function goalParts(b) {
  const cats = (b.categories ?? []).filter((c) => categoryById(c.id));
  const total = cats.reduce((x, c) => x + weightForRank(c.rank), 0);
  return new Map(cats.map((c) => [c.id, weightForRank(c.rank) / total]));
}
const percent = (x) => `${Math.round(x * 100)}%`;
/** The bar that shows what the build is made of, biggest part first. */
function makeUp(b) {
  const parts = [...goalParts(b)].sort((x, y) => y[1] - x[1]);
  if (!parts.length) return "";
  return `<div class="make-up" role="img" aria-label="${esc(parts.map(([id, x]) => `${categoryById(id).name} ${percent(x)}`).join(", "))}">${parts.map(([id, x], i) => `<span style="flex:${x} 1 0;--shade:${Math.max(18, 62 - i * 13)}%" title="${esc(categoryById(id).name)}: ${percent(x)} of the goals"><em>${esc(categoryById(id).name)}</em> <b>${percent(x)}</b></span>`).join("")}</div>`;
}
/** What a single effect's slider comes to: how much of the main goal it is worth giving up for it. */
function effectNote(entry) {
  if (entry.minStacks > 0) return "in every combo";
  const main = [...(state.combo.build.categories ?? [])].filter((c) => categoryById(c.id)).sort((x, y) => x.rank - y.rank)[0];
  if (!main) return "";
  const worth = weightForRank(entry.rank) / weightForRank(main.rank);
  const { name } = categoryById(main.id);
  return sliceOf(main.id) && !sliceOf(main.id).items
    ? `worth about ${Math.max(1, Math.round((1.05 ** worth - 1) * 100))}% ${esc(name)}`
    : `worth about ${Math.round(worth * 10) / 10} ${esc(name)} effect${worth === 1 ? "" : "s"}`;
}
/** Redraws what depends on the sliders, in place (a slider being dragged must stay where it is). */
function refreshImportance() {
  const b = state.combo.build;
  const bar = $("[data-make-up]");
  if (bar) bar.innerHTML = makeUp(b);
  const parts = goalParts(b);
  for (const el of document.querySelectorAll(".category-card")) el.querySelector(".imp-note").textContent = percent(parts.get(el.dataset.cat) ?? 0);
  for (const el of document.querySelectorAll("[data-entry] .imp-note")) el.innerHTML = effectNote(b.wanted.find((w) => w.effectKey === Number(el.closest("[data-entry]").dataset.entry)));
}

const mustButton = (attr, on) => `<button type="button" class="must" ${attr} aria-pressed="${on}" title="${on ? "Every combo has this. Click to only count it by importance" : "Only show combos that have this"}">Must have</button>`;
function effectControl(entry) {
  const required = entry.minStacks > 0;
  const e = state.gd.effectByKey(entry.effectKey);
  return `<div class="prio"><div class="imp-row">
      ${required ? `<output class="imp-note wide">in every combo</output>` : slider("data-want-imp", entry.rank, `Importance of ${wantLabel(e)}`, effectNote(entry))}
      ${mustButton("data-want-must", required)}
    </div>${stackTag(e)}</div>`;
}

/** Ways to play the Nightfarer that a new build can start from. */
function playstyles(b) {
  const list = archetypesOf(b.nightfarer);
  const chip = (a, i) => `<button type="button" class="trait-chip style" data-style="${i}" title="${esc(a.goals.map(([id, rank]) => `${categoryById(id).name}, importance ${importanceOf(rank)} of ${MAX_RANK}`).join("\n"))}">${esc(a.name)}</button>`;
  const row = (title, shared) => `<div class="trait-sec"><span class="sec">${esc(title)}</span><div class="chips">${list.map((a, i) => (Boolean(a.shared) === shared ? chip(a, i) : "")).join("")}</div></div>`;
  return `<div class="styles">${row(`Ways to play ${nightfarer().name}`, false)}${row("For any Nightfarer", true)}<p class="muted fine">Fills in the goals; change them as you like.</p></div>`;
}

/** Every trait not yet wanted, by section, as buttons. Traits none of your relics have are dimmed. */
function traitBoard(b) {
  const chosen = new Set((b.categories ?? []).map((c) => c.id));
  const filter = (state.combo.traitFilter ?? "").trim().toLowerCase();
  const sections = new Map();
  for (const cat of CATEGORIES) {
    if (chosen.has(cat.id)) continue;
    const all = categoryMembers(cat);
    if (!all.length) continue;
    const own = all.filter(inRelics).length;
    const hidden = filter && !`${cat.name} ${cat.also ?? ""} ${cat.section}`.toLowerCase().includes(filter);
    const chip = `<button type="button" class="trait-chip${own ? "" : " none"}" data-add-cat="${esc(cat.id)}" data-search="${esc(`${cat.name} ${cat.also ?? ""} ${cat.section}`.toLowerCase())}"${hidden ? " hidden" : ""} title="${all.length} effects, ${own} on your relics">+ ${esc(cat.name)}<span class="n">${own}</span></button>`;
    if (!sections.has(cat.section)) sections.set(cat.section, []);
    sections.get(cat.section).push(chip);
  }
  return `<div class="trait-board">
    <input type="search" class="text-input trait-filter" data-trait-filter placeholder="Find a goal (fire, bleed, ult, pots, katana…)" value="${esc(state.combo.traitFilter ?? "")}" autocomplete="off" spellcheck="false" />
    ${[...sections].map(([name, chips]) => `<div class="trait-sec"><span class="sec">${esc(name)}</span><div class="chips">${chips.join("")}</div></div>`).join("")}
  </div>`;
}

/** What a damage trait is built around: an attack picked by hand, or what was found. */
function aimText(c) {
  if (c.target) return `Built for <b>${esc(c.target.name)}</b> <button type="button" class="btn btn-ghost" data-unaim="${esc(c.id)}">Anything suitable instead</button>`;
  const names = [...new Set((state.combo.result?.combos ?? []).map((x) => x.targets?.get(c.id)?.label).filter(Boolean))];
  if (!names.length) return c.id === "attack" ? `Built for whatever ends up strongest` : "Built for the best attacks it covers";
  return `Built for <b>${names.slice(0, 3).map(esc).join("</b>, <b>")}</b>${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;
}
/** After a search, redraws a damage trait's card in place (its list depends on the attack found). */
function refreshAimCard(c) {
  const el = document.querySelector(`.category-card[data-cat="${CSS.escape(c.id)}"]`);
  if (!el || !sliceOf(c.id)) return;
  const at = el.querySelector(".members ul").scrollTop;
  const fresh = document.createElement("ul");
  fresh.innerHTML = categoryCard(c);
  el.replaceWith(fresh.firstElementChild);
  const now = document.querySelector(`.category-card[data-cat="${CSS.escape(c.id)}"] .members ul`);
  if (now) now.scrollTop = at;
}

/** A goal: its importance, and its member effects (owned first, strongest first) to untick. */
function categoryCard(c) {
  const cat = categoryById(c.id);
  if (!cat) return "";
  const aim = sliceOf(c.id) ? state.combo.aims?.get(c.id) : null;
  // A damage trait lists what really changes its attack; the rest of its name-matched effects do nothing for it
  const all = aim ? [...aim.strengths.keys()].filter(usableHere) : categoryMembers(cat);
  const avoided = new Set(state.combo.build.avoid.map((a) => a.effectKey));
  const ownRank = ownPriorities(state.gd, state.combo.build.wanted);
  const on = all.filter((e) => !c.exclude.includes(e.key) && !avoided.has(e.key) && !ownRank.has(e.key));
  const apart = all.filter((e) => ownRank.has(e.key)).length;
  const own = on.filter(inRelics).length;
  const strength = (e) => (aim ? aim.strengths.get(e) : memberStrength(cat, e) ?? 1);
  const sorted = [...all].sort((x, y) => inRelics(y) - inRelics(x) || strength(y) - strength(x) || x.name.localeCompare(y.name, undefined, { numeric: true }));
  const rows = sorted.map((e) => {
    const val = aim ? signed(1.05 ** aim.strengths.get(e)) : memberValueText(cat, e);
    const sit = effectValue(e)?.cond;
    const isAvoided = avoided.has(e.key);
    const entry = ownRank.get(e.key);
    const mine = entry
      ? `<button type="button" class="own-btn on" data-with-trait="${e.key}" title="It has its own importance${entry.effectKey !== e.key ? ` (from ${esc(wantLabel(state.gd.effectByKey(entry.effectKey)))})` : ""}: count it with the goal again" aria-label="Count ${esc(e.name)} with the goal again">↩</button>`
      : isAvoided ? "" : `<button type="button" class="own-btn" data-own-effect="${e.key}" title="Give it its own importance, outside this goal" aria-label="Give ${esc(e.name)} its own importance">+</button>`;
    return `<li class="${inRelics(e) ? "own" : "dim"}${entry ? " apart" : ""}">
      <label title="${esc(e.name)}${inRelics(e) ? "" : " (not on your relics)"}${isAvoided ? " (on your Avoid list)" : ""}">
        ${entry ? `<span class="mark" title="Has its own importance">◆</span>` : `<input type="checkbox" data-cat-member="${e.key}" ${c.exclude.includes(e.key) || isAvoided ? "" : "checked"} ${isAvoided ? "disabled" : ""}/>`}
        <span class="mname">${esc(e.name)}</span>
      </label>
      ${val ? `<span class="mval${sit ? " sit" : ""}${aim && aim.strengths.get(e) < 0 ? " worse" : ""}" title="${sit ? "Situational: only works in some situations" : "Always on"}">${esc(val)}${sit ? " · sit." : ""}</span>` : `<span class="mval none" title="Strength unknown: counts like a typical effect">—</span>`}
      ${mine}
    </li>`;
  }).join("");
  const open = state.combo.openCats?.has(c.id);
  const valued = aim ? !aim.rows.length ? `what each adds to max ${unitOf(aim.metric)}` : `what each adds to ${esc(aim.rows.length > 1 ? aim.label.replace(" in general", "").toLowerCase() : aim.label)}${{ poise: " (poise damage)", best: " (biggest hit)", sustained: " (over a fight)", burst: " (whole combo)", perFp: " (per FP)" }[sliceOf(c.id).metric] ?? ""}` : cat.dim ? `weighed by ${DIMENSIONS[cat.dim].label}` : categoryMembers(cat).some((e) => effectValue(e)?.worth?.[cat.id] !== undefined) ? "weighed by how much each gives (estimated)" : "each counts the same";
  return `<li class="category-card" data-cat="${esc(c.id)}">
    <div class="row"><span class="name">▣ ${esc(cat.name)}</span><span class="note cat">goal</span><button class="icon-btn" data-remove-cat="${esc(c.id)}" aria-label="Remove ${esc(cat.name)}">✕</button></div>
    <div class="imp-row">${slider("data-cat-imp", c.rank, `Importance of ${cat.name}`, percent(goalParts(state.combo.build).get(c.id) ?? 0))}</div>
    ${sliceOf(c.id) && !sliceOf(c.id).vital ? `<div class="aim" data-aim>${aimText(c)}</div>` : ""}
    <details class="members"${open ? " open" : ""} data-cat-details>
      <summary>${on.length} of ${all.length} effects${apart ? ` · ${apart} on their own` : ""} · ${own} on your relics <span class="muted">· ${valued}</span></summary>
      <div class="member-actions"><button type="button" class="btn btn-ghost" data-cat-all="1">All</button><button type="button" class="btn btn-ghost" data-cat-all="own">Only mine</button><button type="button" class="btn btn-ghost" data-cat-all="0">None</button></div>
      <ul>${rows}</ul>
    </details>
  </li>`;
}

/** One card for a family whose strengths each add up but never stack with themselves: an importance per strength. */
function familyCard(effect) {
  const family = familyOf(state.gd, effect);
  const b = state.combo.build;
  const name = familyName(state.gd, effect);
  const anyRequired = family.some((m) => b.wanted.some((w) => w.effectKey === m.key && w.minStacks > 0));
  const rows = family.map((m) => {
    const entry = b.wanted.find((w) => w.effectKey === m.key);
    const must = entry?.minStacks > 0;
    return `<div class="level-row${entry ? "" : " off"}${must ? " required" : ""}" data-level="${m.key}">
      <span class="tick${inRelics(m) ? " own" : ""}" title="${esc(m.name)}${inRelics(m) ? "" : " (not on your relics)"}">${strengthTick(m)}</span>
      ${!entry ? `<button type="button" class="btn btn-ghost" data-level-on>Count it too</button>`
        : `${must ? `<output class="imp-note wide">in every combo</output>` : slider("data-level-imp", entry.rank, `Importance of ${m.name}`, null)}${mustButton("data-level-must", must)}<button type="button" class="icon-btn" data-level-off aria-label="Leave out ${esc(m.name)}">✕</button>`}
    </div>`;
  }).join("");
  const missing = family.some(inRelics) ? "" : `<span class="note" title="None of ${esc(character().name)}'s relics have this">not owned</span>`;
  return `<li class="family${anyRequired ? " required" : ""}" data-family="${effect.group}">
    <div class="row"><span class="name">◆ ${esc(name)}</span><span class="note">effect</span>${missing}<button class="icon-btn" data-remove-family="${effect.group}" aria-label="Remove ${esc(name)}">✕</button></div>
    <div class="opt-row"><span>Importance per strength</span><span class="stack-tag" title="Each strength is its own bonus: different strengths add up, a second copy of the same one does nothing">strengths stack</span></div>
    <div class="level-rows">${rows}</div>
  </li>`;
}

function wantedRow(entry) {
  const e = state.gd.effectByKey(entry.effectKey);
  const missing = owned(e) ? "" : `<span class="note" title="None of ${esc(character().name)}'s relics have this">not owned</span>`;
  return `<li data-entry="${e.key}" class="${entry.minStacks > 0 ? "required" : ""}">
    <div class="row"><span class="name">◆ ${esc(wantLabel(e))}</span><span class="note">effect</span>${missing}<button class="icon-btn" data-remove="${e.key}" aria-label="Remove ${esc(e.name)}">✕</button></div>
    ${effectControl(entry)}
    ${orBetterFamily(state.gd, e) ? strengthControl(e) : ""}
    ${stackRule(e).count ? stackRange(entry, e) : ""}
  </li>`;
}

const stackTag = (e) => { const r = stackRule(e); return `<span class="stack-tag${r.count ? "" : " no"}" title="${esc(r.title)}">${r.tag}</span>`; };
const strengthTick = (m) => m.name.match(/\+\d+$/)?.[0] ?? "base";

/** Minimum strength for a family: this level and every stronger one count. Ticks you own are lit. */
function strengthControl(e) {
  const family = familyOf(state.gd, e);
  const at = family.indexOf(e);
  const ownedTicks = family.filter(inRelics).map(strengthTick);
  const label = at === 0 ? "any" : `${strengthTick(e)} or stronger`;
  return `<div class="strength">
    <div class="opt-row"><span>Strength</span><b class="lvl">${label}</b></div>
    <div class="step-range" title="${esc(ownedTicks.length ? `On your relics: ${ownedTicks.join(", ")}` : "None of your relics have this")}">
      <input type="range" min="0" max="${family.length - 1}" step="1" value="${at}" data-strength aria-label="Minimum strength" />
      <div class="ticks">${family.map((m, i) => `<span class="${inRelics(m) ? "own" : ""}${i >= at ? " in" : ""}">${strengthTick(m)}</span>`).join("")}</div>
    </div>
  </div>`;
}

function stackRange(entry, e) {
  const max = maxStacksFor(e);
  const lo = Math.min(entry.minStacks, max);
  const hi = Math.min(entry.maxStacks, max);
  const pct = (v) => (max === 0 ? 0 : (v / max) * 100);
  const reach = `<span class="muted">(you can reach ${max})</span>`;
  // Effects that only stack across strengths count different strengths, not copies
  const unit = stackRule(e).tag === "strengths stack" ? "Strengths" : "Stacks";
  const desc = max === 0 ? "None of your relics have this."
    : entry.minStacks > 0 ? `${unit}: at least <b>${lo}</b>${hi > lo ? `, up to <b>${hi}</b>` : ""} ${reach}`
    : `${unit}: up to <b>${hi}</b> ${reach}`;
  return `<div class="dual-range" style="--max:${max}">
      <div class="track"></div>
      <div class="fill" style="left:calc(8px + (100% - 16px) * ${pct(lo) / 100});width:calc((100% - 16px) * ${(pct(hi) - pct(lo)) / 100})"></div>
      <input type="range" min="0" max="${max}" step="1" value="${lo}" data-range="min" aria-label="Minimum stacks (above 0 makes it required)" style="z-index:${lo >= max ? 3 : 1}" ${max === 0 ? "disabled" : ""}/>
      <input type="range" min="0" max="${max}" step="1" value="${hi}" data-range="max" aria-label="Maximum stacks" style="z-index:2" ${max === 0 ? "disabled" : ""}/>
      <div class="ticks">${Array.from({ length: max + 1 }, (_, i) => `<span>${i}</span>`).join("")}</div>
    </div>
    <div class="range-label">${desc}</div>`;
}

function avoidRow(a) {
  const e = state.gd.effectByKey(a.effectKey);
  const capped = !a.block && a.max > 0;
  const title = a.block ? "Blocked: relics with this are never used" : `Counts against a combo, once per copy${capped ? `; never more than ${a.max}` : ""}`;
  // A cap only means something for curses whose copies add up (one that doesn't stack counts once anyway)
  const cap = !a.block && e.stacks
    ? `<button type="button" class="must" data-avoid-cap aria-pressed="${capped}" title="${capped ? "At most one copy. Click to allow any number" : "Allow at most one copy in a combo"}">Max 1</button>` : "";
  return `<li data-avoid="${e.key}" class="${a.block ? "blocked" : "soft"}" title="${esc(title)}">
    <span class="mark" aria-hidden="true">${a.block ? "⊘" : "▽"}</span>
    <span class="name${e.type === EffectType.Debuff ? " curse" : ""}">${esc(e.name)}</span>
    <span class="avoid-how">${a.block ? "" : slider("data-avoid-imp", a.rank, `How much to avoid ${e.name}`, null)}${cap}<button type="button" class="must" data-avoid-block aria-pressed="${a.block}" title="${a.block ? "Never used. Click to only count it against combos" : "Never use relics with this"}">Block</button></span>
    <button class="icon-btn" data-remove-avoid="${e.key}" aria-label="Stop avoiding ${esc(e.name)}">✕</button>
  </li>`;
}

const debugButton = `<button class="btn" data-action="copy-debug">Copy debug report</button>`;

/** Plain-text report for bug reports: browser, search size and worker diagnostics. No save data. */
function debugReport() {
  const c = state.combo;
  return JSON.stringify({
    app: "Relic Vault",
    page: location.href,
    userAgent: navigator.userAgent,
    cores: navigator.hardwareConcurrency,
    deviceMemoryGB: navigator.deviceMemory,
    jsHeapLimitMB: performance.memory ? Math.round(performance.memory.jsHeapSizeLimit / 1048576) : undefined,
    crossOriginIsolated: self.crossOriginIsolated,
    moduleWorkers: typeof Worker === "function",
    nightfarer: c.nightfarer,
    build: c.build ? toStored(state.gd, c.build) : null,
    error: c.error,
    search: lastDiagnostics,
  }, null, 2);
}

async function copyDebugReport() {
  const text = debugReport();
  console.info("[Relic Vault] debug report\n" + text);
  try {
    await navigator.clipboard.writeText(text);
    toast("Debug report copied. Paste it into a GitHub issue.");
  } catch {
    // Clipboard blocked: show it so it can be copied by hand
    const w = window.open("", "_blank");
    if (w) w.document.body.innerHTML = `<pre>${esc(text)}</pre>`;
    else toast("Copy failed; the report is in the browser console (F12).");
  }
}

function renderComboResults() {
  const el = $("#combo-results");
  if (!el) return;
  const b = state.combo.build;
  const { result, running, error } = state.combo;
  let html = `<h3>IV · Results<button type="button" class="btn btn-ghost fold-all" data-fold="all">${foldAllLabel()}</button></h3>`;
  if (!b) {
    html += `<p class="muted">Pick or create a build.</p>`;
  } else if (!wantsAnything(b)) {
    html += `<p class="muted">Results appear here as soon as the build has a goal or an effect.</p>`;
  } else {
    html += `<div class="progress ${running ? "running" : ""}"><div></div></div>`;
    if (error) html += `<div class="error-box">Search failed: ${esc(error)} ${debugButton}</div>`;
    if (result && !running) {
      html += `<p class="muted">Checked ${result.checked.toLocaleString()} combinations in ${result.ms.toLocaleString()} ms${result.remembered ? " (found before, nothing it uses changed since)" : ""}.</p>`;
      if (result.workerError) html += `<p class="muted">Ran without background workers (${esc(result.workerError)}). ${debugButton}</p>`;
    } else if (running) {
      html += `<p class="rs-loading stone">Loading - please wait.</p>`;
    }
    if (result) {
      html += result.combos.length === 0
        ? `<div class="empty"><strong>No combination found</strong><span>None of your relics can satisfy every requirement at once. Make an effect optional, loosen a stack range, or unblock a curse.</span></div>`
        : `${combatData() ? perfBar(combatData()) : ""}${aroundBar(result)}` + result.combos.map((combo, i) => (shownAround(combo, result) ? comboCard(combo, i, result) : "")).join("");
    }
  }
  const focused = document.activeElement?.matches?.("[data-perf-text]") ? document.activeElement.selectionStart : null;
  el.innerHTML = html;
  if (focused !== null) { const t = $("[data-perf-text]"); t?.focus({ preventScroll: true }); t?.setSelectionRange(focused, focused); }
  fillPerf();
}

// ---------------------------------------------------------------------------
// What a build can do at level 15 (combat.js): one filter for every result, the best attacks on each card
// ---------------------------------------------------------------------------
const PERF_DEFAULTS = { kind: "all", element: "all", type: "all", text: "" };
// Not remembered: an old filter would hide another build's best attacks
const perfFilter = () => {
  state.combo.perf ??= { ...PERF_DEFAULTS };
  return state.combo.perf;
};
/** Another build or Nightfarer: drop everything that belongs to the one before, a search under way included. */
function leaveBuild() {
  comboRun++;
  cancelSearch();
  Object.assign(state.combo, { result: null, running: false, error: null, aims: null, onlyAround: null, perfOpen: null, perfDetail: null, cardOrder: null });
  state.combo.perf = { ...PERF_DEFAULTS };
}
const PERF_ROWS = 30;

/** Game numbers for the open save: the MMV ones for a modded save. null until loaded, false when missing. */
function combatData() {
  const which = /\.co2$/i.test(state.fileName ?? "") ? "mmv" : "vanilla";
  state.combat ??= {};
  if (state.combat[which] === undefined) combatReady().then(() => renderComboResults());
  return facing(state.combat[which], state.combo?.build?.enemy);
}
/** "poisons in 3.2s, on 86% of a 60s fight" for an attack's ailment on the chosen boss. */
function ailmentText(a) {
  const word = STATUS_NAMES[a.status].toLowerCase();
  return a.procs ? `${word} on ${Math.round(a.uptime * 100)}% of a fight (first after ${a.first.toFixed(1)}s, ${a.procs}×)` : `${word} never procs on ${a.enemy}`;
}
/** Combat data with the boss poison and rot are measured on (one copy per boss, so per-data caches keep working). */
const facingCache = new WeakMap();
function facing(data, enemy) {
  if (!data || !enemy) return data;
  if (!facingCache.has(data)) facingCache.set(data, new Map());
  const copies = facingCache.get(data);
  if (!copies.has(enemy)) copies.set(enemy, { ...data, enemy });
  return copies.get(enemy);
}
/** The same, as a promise. */
function combatReady() {
  const which = /\.co2$/i.test(state.fileName ?? "") ? "mmv" : "vanilla";
  state.combat ??= {};
  state.combatLoading ??= {};
  const load = (name) => fetch(`data/combat-${name}.json`).then((r) => (r.ok ? r.json() : null), () => null);
  if (!state.combatLoading[which]) {
    state.combat[which] = null;
    state.combatLoading[which] = load(which).then(async (d) => (state.combat[which] = d ?? (which === "mmv" ? await load("vanilla") : null) ?? false));
  }
  return state.combatLoading[which];
}

/** Icons and descriptions from the game (scripts/extract-art.py), kept out of the repo. null until loaded, false when absent. */
function localText() {
  const which = /\.co2$/i.test(state.fileName ?? "") ? "mmv" : "vanilla";
  state.localText ??= {};
  if (state.localText[which] === undefined) {
    state.localText[which] = null;
    fetch(`local/text-${which}.json`).then((r) => (r.ok ? r.json() : false), () => false).then((t) => {
      state.localText[which] = t;
      if (t) fillPerf();
    });
  }
  return state.localText[which];
}
const KIND_MARK = { weapon: "⚔", skill: "✦", sorcery: "✧", incantation: "☼", charSkill: "❖", ult: "✺", crit: "✚" };
const icon = (id, kind, cls = "") => `<span class="picon ${cls}">${localText() && id ? `<img data-icon src="local/icons/item-${id}.png" alt="" loading="lazy" />` : ""}<i>${KIND_MARK[kind] ?? "◆"}</i></span>`;
const effectIcon = (data, id) => (localText() && data.effectIcons?.[id] ? `<img data-icon class="eicon" src="local/icons/status-${data.effectIcons[id]}.png" alt="" loading="lazy" />` : `<span class="eicon">◆</span>`);

/** Every attack's damage with no relics at all, to show what the relics add. */
function bareDamage(data, nf) {
  state.bareDamage ??= new Map();
  const key = `${data.source}|${nf}`;
  if (!state.bareDamage.has(key)) state.bareDamage.set(key, new Map(attackRows(state.gd, data, nf, [], 0).rows.map((r) => [r.id, r.damage])));
  return state.bareDamage.get(key);
}

/** A combo's relic effects: the game's id, the effect and the relic it is on. */
const comboEffects = (combo, result) => combo.relics.flatMap((r, slot) => (!r || (slot >= 3 && result.excludeDeep) ? [] : r.effects.flat().map((effect, i) => ({ id: r.effectIds[i], effect, source: r }))));

/**
 * What to list on each combo: one list per group of goals that the same attacks serve, judged by those goals together, and the
 * strongest attacks when no goal is about attacks. [{ id, title, cats, metrics, goals | metric }]
 */
function attackLists(result) {
  const cats = state.combo.build?.categories ?? [];
  const lists = [];
  for (const ids of result.groups) {
    const mine = ids.map((id) => cats.find((c) => c.id === id)).filter((c) => c && sliceOf(c.id) && !sliceOf(c.id).items).sort((x, y) => x.rank - y.rank);
    if (!mine.length) continue;
    lists.push({
      id: JSON.stringify(mine.map((c) => [c.id, c.rank])), title: `Best attacks: ${mine.map((c) => categoryById(c.id).name).join(" + ")}`, cats: mine,
      metrics: mine.map((c) => sliceOf(c.id).metric),
      goals: mine.map((c) => { const slice = sliceOf(c.id); return { fits: (r) => inSlice(slice, r), value: METRICS[slice.metric].value, weight: weightForRank(c.rank) }; }),
    });
  }
  if (!lists.length) lists.push({ id: "dps", title: "Strongest attacks", cats: [], metrics: ["dps"], metric: "dps" });
  if (cats.some((c) => c.id === "guard")) lists.push({ id: "guard", title: "Best to block with", cats: [], metrics: ["guard"], metric: "guard" });
  return lists;
}

const perfCache = new Map(); // same relic effects, same numbers: many combos differ only by vessel
/** The best attacks of a combo under the current filter: { lists: [{ ...list, rows }], stats }. */
function comboPerf(combo, result, data) {
  const effects = comboEffects(combo, result);
  const filter = perfFilter();
  const situational = SITUATIONAL[result.situational]?.factor ?? 0.5;
  const lists = attackLists(result);
  // Built for a kind of weapon: list only those weapons (a stat swap in the combo doesn't bring in others)
  const kinds = [...(combo.targets?.values() ?? [])].filter((t) => t.rows.length > 1).flatMap((t) => t.rows);
  const weapons = new Set(kinds.filter((r) => WEAPON_KINDS.has(r.kind)).map((r) => Math.floor(r.weapon.id / 10000)));
  const key = JSON.stringify([data.source, data.enemy ?? "", result.nightfarer, situational, filter, lists.map((l) => l.id), effects.map((e) => e.id).sort((x, y) => x - y), [...weapons]]);
  let perf = perfCache.get(key);
  if (!perf) {
    const all = attackRows(state.gd, data, result.nightfarer, effects, situational);
    const stats = all.stats;
    const rows = weapons.size ? all.rows.filter((r) => !WEAPON_KINDS.has(r.kind) || weapons.has(Math.floor(r.weapon.id / 10000)) || r.weapon.h) : all.rows;
    perf = { lists: lists.map((l) => ({ ...l, rows: rankRows(rows, { ...filter, goals: l.goals, metric: l.metric }, PERF_ROWS) })), stats };
    if (perfCache.size > 400) perfCache.clear();
    perfCache.set(key, perf);
  }
  return perf;
}

const perfNumber = (v) => (v >= 100 ? Math.round(v).toLocaleString() : v >= 10 ? v.toFixed(1).replace(/\.0$/, "") : v.toFixed(2).replace(/\.?0+$/, ""));

const times = (x) => `×${x.toFixed(2).replace(/0$/, "")}`;
const signed = (x) => `${x >= 1 ? "+" : "−"}${Math.abs((x - 1) * 100).toFixed(1).replace(/\.0$/, "")}%`;
const elementText = (elements, total) => elements.map((v, e) => [v, e]).filter(([v]) => v > total * 0.02).sort((x, y) => y[0] - x[0])
  .map(([v, e]) => `<span class="el el${e}">${perfNumber(v)} ${ELEMENT_NAMES[e].toLowerCase()}</span>`).join(" ");

function perfRow(r, i, list, combo, comboIndex, result, data) {
  const has = (metric) => list.metrics.includes(metric);
  const details = r.key === "guard"
    ? ["physical", "magic", "fire", "lightning", "holy"].map((n, e) => `${n} ${perfNumber(r.negation[e])}%`)
    : [
      !has("dps") && !NO_RATE.has(r.key) && `${perfNumber(r.dps)} DPS`,
      !has("burst") && !r.parts && `${perfNumber(r.damage)} damage${r.swings > 1 ? ` in ${r.swings} swings` : ""}`,
      r.parts ? `${r.parts.main.move} ${perfNumber(r.parts.main.dps)} DPS${r.parts.cs ? ` + ${r.parts.cs.move} ${perfNumber(r.parts.cs.dps)} DPS (every ${r.parts.cs.every.toFixed(1)}s)` : ""}`
        : r.restage ? `${Math.round(r.restage.rate * 100)}% of ${perfNumber(r.restage.burst)} (${r.restage.move}, best ${r.restage.window}s) replayed every ${r.cooldown.toFixed(1)}s; window assumed`
        : r.cooldown > 0 ? `every ${r.cooldown.toFixed(1)}s (cooldown)` : r.key === "ult" ? "per Ultimate Art" : r.kind === "crit" ? `per ${r.key === "backstab" ? "backstab" : "critical hit"}${r.weapon.cm ? `, ×${r.weapon.cm} critical` : ""}`
        : r.parts ? false : r.key === "stance" ? "from a stance" : `${r.time.toFixed(2)}s`,
      r.poise > 0 && `${perfNumber(r.poise)} poise`,
      has("sustained") && r.fp > 0 && r.sustained < r.dps * 0.999 && "FP runs out",
      r.buildup > 0 && `${perfNumber(r.buildup)} ${STATUS_NAMES[r.status].toLowerCase()}`,
      r.ailment && ailmentText(r.ailment),
      r.fp > 0 && `${perfNumber(r.fp)} FP`,
      r.stamina > 0 && `${perfNumber(r.stamina)} stamina`,
      r.limit && !NO_RATE.has(r.key) && `${r.limit === "FP" ? "out of FP" : "short of stamina"} in ${WINDOW}s (${r.uses} use${r.uses === 1 ? "" : "s"}, ${perfNumber(r.rate)} DPS unlimited)`,
    ].filter(Boolean);
  // Goals measured alike (DPS + Sorceries) share a number
  const values = [...new Map(list.metrics.map((metric, k) => [metric, r.values[k]]))]
    .map(([metric, v]) => `<b>${perfNumber(metric === "guard" ? Math.floor(v * 10) / 10 : v)}<small>${esc(METRICS[metric].unit)}</small></b>`).join("");
  const around = [...(combo.targets?.values() ?? [])].some((t) => t.rows.length === 1 && t.rows[0].id === r.id);
  const bare = bareDamage(data, result.nightfarer).get(r.id);
  const gain = bare > 0 && r.damage > 0 ? r.damage / bare : 1;
  const open = state.combo.perfDetail?.get(combo) === r.id;
  return `<li class="${open ? "open" : ""}">
    <button type="button" class="prow" data-perf-row="${comboIndex}" data-row-id="${esc(r.id)}" aria-expanded="${open}" title="${open ? "Hide" : "Show"} details">
      <span class="pi">${i + 1}</span>
      ${icon(r.icon, r.kind)}
      <span class="pname">${around ? `<span class="paround" title="The combo is built around this attack">◎</span> ` : ""}${esc(r.name)} <em>${esc(r.move)}</em>${r.versions ? `<small class="pver" title="Other versions of this weapon (fire, magic ...) score lower">+${r.versions}</small>` : ""}
        <small>${details.map(esc).join(" · ")}${Math.abs(gain - 1) > 0.0005 ? ` · <span class="${gain > 1 ? "pb" : "pd"}">${signed(gain)} from relics</span>` : ""}</small></span>
      <span class="pval">${values}</span>
    </button>
    ${open ? perfDetail(r.id, list, combo, result, data) : ""}
  </li>`;
}

/** Everything about one attack: what it is, where its numbers come from, each hit, and what every relic effect adds. */
function perfDetail(id, list, combo, result, data) {
  const situational = SITUATIONAL[result.situational]?.factor ?? 0.5;
  const x = explainAttack(state.gd, data, result.nightfarer, comboEffects(combo, result), situational, id);
  if (!x) return "";
  const { row: r, bare, boosts, unused } = x;
  const text = localText() || {};
  const spell = r.spell, guard = r.key === "guard";
  const about = spell ? text.spells?.[spell.id] : r.kind === "skill" ? text.skills?.[r.art] : text.weapons?.[r.weapon.id];
  const schools = spell ? spell.s.map((s) => schoolNames(state.gd, data)[s]).filter(Boolean) : [];
  const cr = ["Str", "Dex", "Int", "Fai", "Arc"].map((n, i) => r.weapon.cr[i] && `${n} ${perfNumber(r.weapon.cr[i])}`).filter(Boolean).join(" · ");
  const facts = [];
  const add = (label, value, note = "") => facts.push(`<div><dt>${label}</dt><dd>${value}${note ? `<small>${note}</small>` : ""}</dd></div>`);
  if (guard) {
    add("Guard boost", perfNumber(r.boost), boosts.length ? `${perfNumber(bare?.boost ?? r.boost)} without relics` : "");
    ["Physical", "Magic", "Fire", "Lightning", "Holy"].forEach((n, e) => add(`${n} blocked`, `${perfNumber(r.negation[e])}%`));
  } else {
    if (!NO_RATE.has(r.key)) add("DPS", perfNumber(r.dps), `${perfNumber(bare.dps)} without relics`);
    add("Damage", perfNumber(r.damage), `${perfNumber(bare.damage)} without relics`);
    if (r.hits.length > 1 || r.hits[0]?.n > 1) add("Biggest hit", perfNumber(r.best));
    if (r.key !== "stance") add("Time", `${r.time.toFixed(2)}s`, r.windup ? `${r.windup.toFixed(2)}s of it wind-up` : r.swings > 1 ? `${r.swings} swings` : "");
    if (r.poise > 0) add("Poise damage", perfNumber(r.poise), NO_RATE.has(r.key) ? "" : `${perfNumber(r.poise / r.time)} per second`);
    if (r.buildup > 0) add(STATUS_NAMES[r.status], perfNumber(r.buildup), NO_RATE.has(r.key) ? "buildup" : `${perfNumber(r.buildup / r.time)} per second`);
    if (r.ailment) add(`On ${r.ailment.enemy}`, r.ailment.procs ? `${Math.round(r.ailment.uptime * 100)}% of a fight` : "never", ailmentText(r.ailment) + (r.dot > 0 ? ` · ${perfNumber(r.dot)} DPS of it from the ${STATUS_NAMES[r.ailment.status].toLowerCase()} itself` : ""));
    if (r.fp > 0) {
      const bar = Math.round(vitals(state.gd, data, result.nightfarer, comboEffects(combo, result), situational).fp);
      const uses = Math.floor(bar / r.fp);
      add("FP", perfNumber(r.fp), `${uses} use${uses === 1 ? "" : "s"} on a full bar (${bar})`);
    }
  }
  if (spell) add("Cast with", esc(r.weapon.n), `spell power ${times(r.power)}`);
  else if (!guard) add("Attack power", Math.round(r.ar), `base ${perfNumber(r.weapon.ar.reduce((p, q) => p + q, 0))}${cr ? ` · scales ${cr}` : ""}`);

  const hitNote = (h) => [h.mv !== undefined && `${perfNumber((Array.isArray(h.mv) ? Math.max(...h.mv) : h.mv) * 100)}% of attack power`, h.flat && `base ${perfNumber(h.flat.reduce((p, q) => p + q, 0))}`].filter(Boolean).join(" + ");
  const hits = guard || !r.hits.length ? "" : `<h5>${r.hits.length > 1 ? "Each hit" : "The hit"}</h5><table class="ptable"><tbody>${r.hits.map((h, i) => `<tr><td>${i + 1}${h.n > 1 ? ` <small>×${h.n}</small>` : ""}</td><td><b>${perfNumber(h.damage)}</b></td><td>${elementText(h.elements, h.damage)}</td><td>${hitNote(h)}</td><td>${Math.abs(h.rate - 1) > 5e-4 ? `${times(h.rate)} boosts` : ""}</td><td>${h.poise > 0 ? `${perfNumber(h.poise)} poise` : ""}</td></tr>`).join("")}</tbody></table>`;

  const effectOf = (b) => [
    b.givesSkill && "puts this skill on your weapon",
    Math.abs(b.damage - 1) > 5e-4 && `${signed(b.damage)} damage`,
    Math.abs(b.poise - 1) > 5e-4 && `${signed(b.poise)} poise`,
    Math.abs(b.time - 1) > 5e-4 && `${signed(b.time)} time`,
    Math.abs(b.fp - 1) > 5e-4 && `${signed(b.fp)} FP`,
    Math.abs(b.buildup - 1) > 5e-4 && (Number.isFinite(b.buildup) ? `${signed(b.buildup)} buildup` : "adds buildup"),
    guard && Math.abs(b.guard - 1) > 5e-4 && `${signed(b.guard)} guard`,
  ].filter(Boolean);
  const boostRow = (b) => {
    const worse = b.damage < 0.9995;
    const per = b.text.map((t) => `${t.gives}${t.to ? ` to ${t.to}` : ""}${t.when ? ` (${t.when})` : ""}`).filter(Boolean).join("; ");
    const notes = [
      b.copies > 1 && (b.counted > 1 ? `${b.copies} copies, each counts` : `${b.copies} copies, doesn't stack: one counts`),
      b.conditional && (situational === 0 ? "situational: ignored" : situational < 1 ? "situational: counted at half" : "situational: counted in full"),
      `on ${[...new Set(b.sources.map((s) => s.name))].join(", ")}`,
    ].filter(Boolean);
    const about = text.effects?.[b.id];
    return `<li class="${worse ? "worse" : ""}" title="${esc(about ?? b.effect.name)}">${effectIcon(data, b.id)}
      <span class="bname">${esc(b.effect.name)}${b.copies > 1 ? ` <em>×${b.copies}</em>` : ""}<small>${esc(per || about || "")}</small><small class="bsrc">${esc(notes.join(" · "))}</small></span>
      <b>${effectOf(b).map(esc).join("<br/>")}</b></li>`;
  };
  const gain = bare && bare.damage > 0 ? r.damage / bare.damage : 1;
  const idle = unused.filter((b) => b.mods);
  return `<div class="pdetail">
    <div class="pd-head">
      ${icon(r.icon, r.kind, "big")}
      <div class="pd-title"><strong>${esc(spell ? r.name : r.kind === "skill" ? r.move : r.name)}</strong>
        <span class="muted">${esc([spell ? ATTACK_KINDS[r.kind] : r.kind === "skill" ? `Skill on ${r.name}` : r.move, !spell && WEAPON_TYPES[r.type], schools.length && `${schools.join(", ")} school`].filter(Boolean).join(" · "))}</span>
        ${about ? `<p>${esc(about).replace(/\n+/g, "<br/>")}</p>` : ""}</div>
      ${r.kind === "skill" || spell ? icon(r.weapon.ic, "weapon", "side") : ""}
    </div>
    ${guard ? "" : `<p class="pd-aim"><button type="button" class="btn btn-ghost" data-aim-cat="${esc(list.cats[0]?.id ?? (NO_RATE.has(r.key) ? "strike" : "attack"))}" data-aim-at="${esc(r.id)}" data-aim-name="${esc(`${r.name}${spell ? "" : ` · ${r.move}`}`)}">Find the best relics for this attack</button></p>`}
    <dl class="pfacts">${facts.join("")}</dl>
    <div class="pd-cols">
      <div><h5>Relic boosts on this attack ${gain !== 1 ? `<span class="${gain > 1 ? "pb" : "pd"}">${times(gain)} damage in all</span>` : ""}</h5>
        ${boosts.length ? `<ul class="pboosts">${boosts.map(boostRow).join("")}</ul>` : `<p class="muted fine">None of these relics change this attack.</p>`}
        ${idle.length ? `<details class="pidle"><summary>${idle.length} combat effect${idle.length === 1 ? "" : "s"} on these relics that ${idle.length === 1 ? "does" : "do"} nothing here</summary><ul>${idle.map((b) => `<li>${esc(b.effect.name)} <small>${esc(b.text.map((t) => `${t.gives}${t.to ? ` to ${t.to}` : ""}`).join("; "))}</small></li>`).join("")}</ul></details>` : ""}
      </div>
      <div>${hits}</div>
    </div>
  </div>`;
}

/** Above the results: what the attack numbers are, and filters for the lists. */
function perfBar(data) {
  const f = perfFilter();
  const select = (key, label, options) => `<label class="perf-select"><span>${label}</span><select data-perf="${key}">${options.map(([v, n]) => `<option value="${esc(v)}" ${String(f[key]) === String(v) ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></label>`;
  const types = [...new Set(data.weapons.map((w) => WEAPON_TYPES[w.t]).filter(Boolean))].sort();
  const on = f.kind !== "all" || f.element !== "all" || f.type !== "all" || f.text;
  return `<div class="perf-bar">
    <p class="muted fine perf-now">Combos are ordered by how well they match the build's sliders. Attack numbers are at level 15, every weapon fully upgraded, before enemy defenses · ${esc(data.source.replace(/ \(.*/, ""))}</p>
    <details class="perf-more" ${on ? "open" : ""}><summary>Look up other attacks${on ? " (on)" : ""}</summary><div class="perf-filters">
      ${select("kind", "Kind", [["all", "All kinds"], ...Object.entries(ATTACK_KINDS).map(([k, n]) => [k, n === "Sorcery" ? "Sorceries" : `${n}s`])])}
      ${select("element", "Damage type", [["all", "Any"], ...ELEMENT_NAMES.map((n, e) => [e, n])])}
      ${select("type", "Weapon type", [["all", "Any"], ...types.map((t) => [t, t])])}
      <input type="search" class="text-input plain" data-perf-text placeholder="Find a weapon, skill or spell…" value="${esc(f.text)}" autocomplete="off" spellcheck="false" />
    </div></details>
  </div>`;
}

/** What a combo does for the character: HP and FP always, the rest when relics change it. */
function vitalStrip(combo, result, data) {
  const situational = SITUATIONAL[result.situational]?.factor ?? 0.5;
  const v = vitals(state.gd, data, result.nightfarer, comboEffects(combo, result), situational);
  const bare = vitals(state.gd, data, result.nightfarer, [], 0);
  const change = (now, was) => (Math.abs(now / was - 1) > 5e-4 ? ` <i class="${now > was ? "pb" : "pd"}">${signed(now / was)}</i>` : "");
  const items = [`HP <b>${perfNumber(v.hp)}</b>${change(v.hp, bare.hp)}`];
  if (Math.abs(v.ehp / v.hp - 1) > 5e-4) items.push(`Effective HP <b>${perfNumber(v.ehp)}</b>`);
  items.push(`FP <b>${perfNumber(v.fp)}</b>${change(v.fp, bare.fp)}`, `Stamina <b>${perfNumber(v.stamina)}</b>${change(v.stamina, bare.stamina)}`);
  const taken = (x, label) => { if (Math.abs(x - 1) > 5e-4) items.push(`${label} <b class="${x < 1 ? "pb" : "pd"}">${signed(x)}</b>`); };
  taken(v.taken[0], "Physical taken");
  if (v.taken.slice(1).every((x) => Math.abs(x - v.taken[1]) < 1e-6)) taken(v.taken[1], "Elements taken");
  else ["Magic", "Fire", "Lightning", "Holy"].forEach((n, e) => taken(v.taken[e + 1], `${n} taken`));
  taken(1 / v.poise, "Poise damage taken");
  taken(1 / v.skill, "Skill cooldown");
  if (Math.abs(v.ultimate - 1) > 5e-4) items.push(`Ultimate gauge <b class="${v.ultimate > 1 ? "pb" : "pd"}">${signed(v.ultimate)}</b>`);
  return `<p class="vital-strip" title="At level 15. Situational effects count as your Situational boosts setting says; effective HP is HP against physical damage.">${items.map((x) => `<span>${x}</span>`).join("")}</p>`;
}

function perfPanel(combo, i, result, data) {
  const { lists, stats } = comboPerf(combo, result, data);
  const open = state.combo.perfOpen?.has(combo);
  const names = ["VIG", "MND", "END", "STR", "DEX", "INT", "FAI", "ARC"];
  return lists.map((list, n) => {
    const { rows } = list;
    const shown = open ? rows : rows.slice(0, 8); // past the third only where there is room for them (CSS)
    const more = n === 0 && lists.some((l) => l.rows.length > 3) ? `<button type="button" class="btn btn-ghost" data-perf-more="${i}" aria-expanded="${Boolean(open)}">${open ? "Show fewer" : `Show top ${Math.max(...lists.map((l) => l.rows.length))}`}</button>` : "";
    return `<div class="perf-title"><span title="${esc(list.metrics.map((m) => METRICS[m].title).join("\n"))}">${esc(list.title)}</span>${more}</div>
    ${open && n === 0 ? `<p class="muted fine perf-stats">${names.map((s, k) => `${s} ${stats[k] % 1 ? stats[k].toFixed(1) : stats[k]}`).join(" · ")}</p>` : ""}
    ${rows.length ? `<ol class="perf-list${open ? "" : " short"}${n ? " extra" : ""}">${shown.map((r, k) => perfRow(r, k, list, combo, i, result, data)).join("")}</ol>` : `<p class="muted fine">No attack matches this.</p>`}`;
  }).join("");
}

let perfTimer;
/** Fills the level 15 panels a few at a time so a filter change doesn't freeze the page. */
let perfRun = 0;
function fillPerf() {
  const run = ++perfRun;
  const { result } = state.combo;
  const data = combatData();
  if (!result || !data) return;
  const panels = [...document.querySelectorAll("[data-perf-panel]")];
  let at = 0;
  const step = () => {
    if (run !== perfRun) return;
    const until = performance.now() + 24;
    while (at < panels.length && performance.now() < until) {
      const el = panels[at++];
      const i = Number(el.dataset.perfPanel);
      el.innerHTML = perfPanel(result.combos[i], i, result, data);
    }
    if (at < panels.length) setTimeout(step);
  };
  step();
}

function comboCard(combo, i, result) {
  const cells = combo.relics
    .map((r, slot) => {
      if (slot >= 3 && result.excludeDeep) return "";
      if (!r) return `<div class="slot-empty">${slot < 3 ? "No relic" : "No deep relic"}</div>`;
      return relicCard(r, { byColor: combo.vessel.slots[slot] !== Color.Any, highlighted: result.highlighted, isNew: state.newKeys.has(r.key), showSell: false });
    })
    .join("");
  return `<article class="combo-card">
    <header><span class="rank">#${i + 1}</span><span class="vname">${esc(combo.vessel.name)}</span><span class="meta" title="${combo.fit !== undefined ? "How close it comes to the most your relics could give every goal, by importance, plus the single effects you want, minus curses. Goals compete for relic slots, so several at once can't all reach 100%" : "Wanted effects score most (weighted by importance); avoided effects and curses subtract"}">${combo.fit !== undefined ? `match ${percent(Math.max(0, combo.fit))}` : `score ${combo.points.toFixed(2)}`}</span></header>
    ${goalBars(combo, result)}
    <div class="goals">${comboGoals(combo, result)}</div>
    ${combatData() ? vitalStrip(combo, result, combatData()) : ""}
    <div class="combo-body">${combatData() ? `<div class="perf" data-perf-panel="${i}"><p class="muted fine">Working out level 15 numbers…</p></div>` : ""}
    <div class="combo-relics${showRelics() ? "" : " closed"}">
      <button type="button" class="btn btn-ghost relics-btn" data-relics aria-expanded="${showRelics()}">${relicsLabel()}</button>
      <p class="relic-line muted fine"><span class="rl-vessel">${esc(combo.vessel.name)}:</span>${combo.relics.map((r, slot) => (r && !(slot >= 3 && result.excludeDeep) ? `<span class="rl c${r.color}" title="${esc(r.effects.flat().map((e) => e.name).join("\n"))}">${esc(r.name)}</span>` : "")).join("")}</p>
      <p class="relic-vessel fine" title="The vessel these relics go in: its slots, normal then deep">${esc(combo.vessel.name)} <span class="vslots">${combo.vessel.slots.map((c, s) => colorChip(c, s >= 3)).join("")}</span></p>
      <div class="combo-grid">${cells}</div>
    </div></div>
  </article>`;
}

/** How far each goal gets on one combo, most important first: what it comes to, as a share of the most your relics could give. */
function goalBars(combo, result) {
  const nf = state.combo.nightfarer;
  const usable = combo.relics.flatMap((r, slot) => (!r || (slot >= 3 && result.excludeDeep) ? [] : r.effects.flat())).filter((e) => e.nightfarer === undefined || e.nightfarer === nf);
  const rankOf = (c) => state.combo.build?.categories?.find((x) => x.id === c.id)?.rank ?? c.rank;
  const cats = [...(result.categories ?? [])].sort((x, y) => rankOf(x) - rankOf(y));
  if (!cats.length) return "";
  return `<ul class="goal-bars">${cats.map((c) => {
    const g = c.aimed && combo.targets?.has(c.id) && combatData() ? aimGoal(c, combo, result) : categoryGoal(c, usable, result);
    const share = combo.shares?.get(c.id) ?? 0;
    return `<li title="${esc(`${g.title}\n\n${percent(share)} of the way to the best your relics could do`)}"><span class="gname">${esc(c.cat.name)}</span><span class="gbar"><i style="width:${Math.round(share * 100)}%"></i></span><span class="gpart">${percent(share)}</span><span class="gtext">${esc(g.text)}</span></li>`;
  }).join("")}</ul>`;
}

/** Checklist of the wanted effects for one combo (stacks reached), then avoided effects and other curses it carries. */
function comboGoals(combo, result) {
  const effects = combo.relics.flatMap((r, slot) => (!r || (slot >= 3 && result.excludeDeep) ? [] : r.effects.flat()));
  const nf = state.combo.nightfarer;
  const usable = effects.filter((e) => e.nightfarer === undefined || e.nightfarer === nf);
  const matches = (effect, e) => e === effect || ((effect.stacks || familyOf(state.gd, effect)) && isSameGroupAndEqualOrBetter(effect, e));
  const short = (e) => e.name.replace(/^\[[^\]]+\] /, "");
  const goals = result.entries.map((g) => {
    const n = stackCount(g.effect, usable);
    const ok = n >= Math.max(1, g.minStacks);
    const optional = !ok && g.minStacks === 0; // nice-to-have that this combo doesn't include
    const cls = ok ? "ok" : optional ? "opt" : "miss";
    const family = orBetterFamily(state.gd, g.effect) && familyOf(state.gd, g.effect);
    const name = family ? `${familyName(state.gd, g.effect).replace(/^\[[^\]]+\] /, "")}${family[0] === g.effect ? "" : ` ≥${strengthTick(g.effect)}`}` : short(g.effect);
    return `<span class="goal ${cls}" title="${esc(g.effect.name)}${family && family[0] !== g.effect ? " or stronger" : ""}${g.minStacks > 0 ? " (required)" : ""}">${ok ? "✓" : optional ? "○" : "✗"} ${esc(name)}${g.effect.stacks && n > 1 ? ` ×${n}` : ""}</span>`;
  });
  const avoided = result.avoided
    .map((a) => [a, effects.filter((e) => matches(a.effect, e)).length])
    .filter(([, n]) => n > 0)
    .map(([a, n]) => `<span class="goal avoid" title="Avoided: ${esc(a.effect.name)}">▽ ${esc(short(a.effect))}${n > 1 ? ` ×${n}` : ""}</span>`);
  const curses = effects.filter((e) => e.type === EffectType.Debuff && !result.avoided.some((a) => matches(a.effect, e)));
  // Every curse by name (avoided ones are already listed above), with a count when one repeats
  const counts = new Map();
  for (const c of curses) counts.set(c, (counts.get(c) ?? 0) + 1);
  const curseChips = [...counts].map(([c, n]) => `<span class="goal curse" title="Curse: ${esc(c.name)}">⚠ ${esc(c.name)}${n > 1 ? ` ×${n}` : ""}</span>`).join("");
  const curseRow = curses.length
    ? `<div class="goal-curses">${curseChips}</div>`
    : (result.excludeDeep || avoided.length ? "" : '<span class="goal ok">No curses</span>');
  return goals.join("") + avoided.join("") + curseRow;
}

/** What the combos are built around, to show only one kind. */
const shownAround = (combo, result) => (!state.combo.onlyAround || result.around.find((p) => p.key === state.combo.onlyAround)?.plan === combo.plan);
function aroundBar(result) {
  const n = result.combos.filter((x) => shownAround(x, result)).length;
  const button = (id, html, title) => `<button type="button" data-around="${esc(id)}" aria-pressed="${(state.combo.onlyAround ?? "") === id}" title="${esc(title)}">${html}</button>`;
  return (result.around.length ? `<div class="around"><span class="muted fine">Built around</span><div class="segmented small">${button("", "Best", "The best combo for each first, best match first")}${result.around.map((p) => button(p.key, `${icon(p.rows[0].icon, p.rows[0].kind)} ${esc(p.label)}${p.reached && !p.extra ? ` <b>${perfNumber(p.reached)}</b>` : ""}`, p.rows.length > 1 ? `Averaged over: ${p.rows.map((r) => r.name).join(", ")}` : `Only combos built around ${p.label}${p.needs ? `, which takes ${p.needs}` : ""}`)).join("")}</div></div>` : "")
    + `<p class="muted fine">${n} combo${n === 1 ? "" : "s"}${result.around.length && !state.combo.onlyAround ? ", the best for each first" : ""}${generalAim(result)}</p>`;
}
/** With "… in general" picked: a button that makes the build always aim at it (its first damage goal), so it opens on those combos. */
function generalAim(result) {
  const plan = result.around.find((p) => p.key === state.combo.onlyAround && p.key.startsWith("any:") && p.extra);
  const goal = plan && aimableGoal(state.combo.build);
  return goal ? ` <button type="button" class="btn btn-ghost" data-aim-general="${esc(plan.key)}" data-aim-name="${esc(plan.label)}" title="Make this build always aim its ${esc(categoryById(goal.id)?.name ?? "")} goal at ${esc(plan.label.toLowerCase())}">Build for this</button>` : "";
}
const aimableGoal = (b) => (b?.categories ?? []).filter((c) => sliceOf(c.id) && !sliceOf(c.id).vital).sort((x, y) => x.rank - y.rank)[0] ?? null;

const isItem = (aim) => aim.rows[0]?.kind === "item";
const unitOf = (metric) => METRICS[metric]?.unit ?? { ehp: "effective HP", hp: "HP", fp: "FP", stamina: "stamina" }[metric];
/** A goal aimed at real numbers: what this combo was built for, and what its relics do for it. { text, title } */
function aimGoal(c, combo, result) {
  const aim = combo.targets.get(c.id);
  const situational = SITUATIONAL[result.situational]?.factor ?? 0.5;
  const unit = unitOf(aim.metric);
  const { gain, now } = aimResult(state.gd, combatData(), result.nightfarer, comboEffects(combo, result), situational, aim);
  if (!aim.rows.length) return { text: `${perfNumber(now)} ${unit} (${signed(gain)})`, title: `${c.cat.name} at level 15` };
  if (isItem(aim)) {
    const also = [...new Set(comboEffects(combo, result).map((e) => e.effect).filter((e) => aim.also?.has(e)))];
    return { text: `${aim.label} ${signed(gain)} damage${also.length ? `, +${also.length} more` : ""}`, title: [`Damage from these relics${aim.rows.length > 1 ? ", averaged over the kinds" : ""}`, ...also.map((e) => e.name)].join("\n") };
  }
  const list = aim.rows.map((r) => `${r.name} (${r.move})`);
  return {
    text: aim.rows.length > 1 ? `${aim.label} ${signed(gain)}, best ${perfNumber(now)} ${unit}` : `${perfNumber(now)} ${unit} (${signed(gain)}) · ${aim.label}`,
    title: aim.rows.length > 1 ? `Built for ${aim.label.toLowerCase()}, averaged over ${list.length}:\n${list.join("\n")}` : `Built around ${list[0]}`,
  };
}

/**
 * A goal counted by effects: the members the combo carries (a copy of an effect that doesn't stack counts once) and, where
 * strengths are known, their combined value, e.g. "+23% dmg". { text, title }
 */
function categoryGoal(c, usable, result) {
  const members = new Set(c.members);
  const counted = [];
  for (const e of usable) {
    if (!members.has(e) || (!e.stacks && counted.includes(e))) continue;
    counted.push(e);
  }
  const dim = c.cat.dim;
  const valueOf = (e) => (dim ? effectValue(e)?.[dim] : undefined);
  const known = counted.filter((e) => typeof valueOf(e) === "number");
  const steady = known.filter((e) => !effectValue(e).cond);
  const sit = known.filter((e) => effectValue(e).cond);
  let text = "";
  if (steady.length) text += ` ${DIMENSIONS[dim].show(combine(dim, steady.map(valueOf)))}`;
  if (sit.length) text += steady.length ? ` (${DIMENSIONS[dim].show(combine(dim, sit.map(valueOf)))} situational)` : ` ${DIMENSIONS[dim].show(combine(dim, sit.map(valueOf)))} situational`;
  const unknown = counted.length - known.length;
  if (!text) text = counted.length ? ` ×${counted.length}` : "";
  else if (unknown) text += ` +${unknown} more`;
  const title = counted.length
    ? counted.map((e) => `${e.name}${valueOf(e) !== undefined ? ` (${DIMENSIONS[dim].show(valueOf(e))}${effectValue(e).cond ? ", situational" : ""})` : ""}`).join("\n") + (dim === "dmg" ? "\n\nAll of these multiplied together. They may apply to different attacks: the level 15 list shows what each attack really gets." : "")
    : `No ${c.cat.name} effects in this combo`;
  return { text: text.trim().replace(/^×(\d+)$/, (_, n) => `${n} effect${n === "1" ? "" : "s"}`) || "none", title };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
function wireGlobalEvents() {
  // A picture the game doesn't have (some mod weapons): its symbol shows instead
  document.addEventListener("error", (ev) => { if (ev.target.matches?.("img[data-icon]")) ev.target.remove(); }, true);
  document.addEventListener("click", (ev) => {
    const d = ev.target.closest?.("summary")?.parentElement;
    if (d?.matches("[data-ed]")) (state.combo.edOpen ??= {})[d.dataset.ed] = !d.open;
  });
  $("#file-input").addEventListener("change", (ev) => {
    const f = ev.target.files?.[0];
    if (f) loadFile(f);
    ev.target.value = "";
  });

  const wantedEntry = (el) => state.combo.build?.wanted.find((e) => e.effectKey === Number(el.closest("[data-entry]")?.dataset.entry));
  const avoidEntry = (el) => state.combo.build?.avoid.find((e) => e.effectKey === Number(el.closest("[data-avoid]")?.dataset.avoid));
  const catEntry = (el) => state.combo.build?.categories?.find((c) => c.id === el.closest("[data-cat]")?.dataset.cat);
  // Remember which category member lists are open across re-renders
  document.addEventListener("toggle", (ev) => {
    const d = ev.target;
    if (d.matches?.("[data-ed]")) {
      return;
    }
    if (!d.matches?.("[data-cat-details]")) return;
    state.combo.openCats ??= new Set();
    const id = d.closest("[data-cat]").dataset.cat;
    if (d.open) state.combo.openCats.add(id); else state.combo.openCats.delete(id);
  }, true);

  document.addEventListener("change", (ev) => {
    const t = ev.target;
    if (t.matches("[data-file]") && t.files?.[0]) return loadFile(t.files[0]);
    if (t.closest("#character-picker") && t.tagName === "SELECT") {
      state.charIndex = Number(t.value);
      store.set(`char:${state.saveId}`, character().index);
      updateNewRelics();
      state.combo.result = null;
      renderAll();
      return;
    }
    if (t.matches("[data-save-select]")) {
      state.combo.result = null;
      return loadLive(t.value);
    }
    if (t.matches("[data-enemy]") && state.combo.build) {
      state.combo.build.enemy = t.value;
      return comboChanged();
    }
    if (t.dataset.toggle) {
      state.browse[t.dataset.toggle] = t.checked;
      return renderBrowseGrid();
    }
    // An importance slider was let go: look for better combos (while it moved, the ones found were only reordered)
    if (t.matches("input.imp")) return comboChanged({ rerender: false });
    if (t.dataset.perf) {
      perfFilter()[t.dataset.perf] = t.value;
      return renderComboResults();
    }
    if (t.matches("[data-cat-member]")) {
      const c = catEntry(t);
      const key = Number(t.dataset.catMember);
      c.exclude = t.checked ? c.exclude.filter((k) => k !== key) : [...c.exclude, key];
      return comboChanged();
    }
    // Re-sort once a stack slider is let go: it may have switched between required and ranked
    if (t.dataset.range) return renderCombo();
    if (t.matches("[data-strength]")) return comboChanged();
    if (t.name === "nf") {
      leaveBuild();
      state.combo.nightfarer = Number(t.value);
      state.combo.build = null;
      state.combo.ui = {};
      saveNightfarer();
      renderCombo();
      return scheduleSearch();
    }
    if (t.dataset.combo === "include-deep") {
      state.combo.build.includeDeep = t.checked;
      return comboChanged();
    }
  });

  document.addEventListener("input", (ev) => {
    const t = ev.target;
    if (t.matches("input.imp")) {
      const level = t.closest("[data-level]");
      const entry = t.matches("[data-cat-imp]") ? catEntry(t) : t.matches("[data-avoid-imp]") ? avoidEntry(t)
        : level ? state.combo.build.wanted.find((w) => w.effectKey === Number(level.dataset.level)) : wantedEntry(t);
      entry.rank = rankForImportance(t.value);
      t.style.setProperty("--at", `${((t.value - 1) / (MAX_RANK - 1)) * 100}%`);
      t.setAttribute("aria-valuetext", `${t.value} of ${MAX_RANK}`);
      refreshImportance();
      return rearrange();
    }
    if (t.matches("[data-trait-filter]")) {
      // Filter in place so the box keeps focus while typing
      state.combo.traitFilter = t.value;
      const q = t.value.trim().toLowerCase();
      for (const chip of document.querySelectorAll(".trait-chip")) chip.hidden = Boolean(q) && !chip.dataset.search.includes(q);
      for (const sec of document.querySelectorAll(".trait-sec")) sec.hidden = ![...sec.querySelectorAll(".trait-chip")].some((c) => !c.hidden);
      return;
    }
    if (t.matches("[data-perf-text]")) {
      perfFilter().text = t.value;
      clearTimeout(perfTimer);
      perfTimer = setTimeout(fillPerf, 200);
      return;
    }
    if (t.matches("[data-strength]")) {
      // Swap the entry to the chosen strength; the card re-renders when the slider is let go
      const li = t.closest("[data-entry]");
      const entry = wantedEntry(t);
      const family = familyOf(state.gd, state.gd.effectByKey(entry.effectKey));
      Object.assign(entry, fitStacks(state.gd, { ...entry, effectKey: family[Number(t.value)].key }));
      li.dataset.entry = entry.effectKey;
      const fresh = document.createElement("div");
      fresh.innerHTML = strengthControl(state.gd.effectByKey(entry.effectKey));
      li.querySelector(".strength .lvl").replaceWith(fresh.querySelector(".lvl"));
      li.querySelector(".strength .ticks").replaceWith(fresh.querySelector(".ticks"));
      return comboChanged({ rerender: false });
    }
    if (!t.dataset.range) return;
    const li = t.closest("[data-entry]");
    const entry = wantedEntry(t);
    const [minEl, maxEl] = li.querySelectorAll("input[type=range]");
    let lo = Number(minEl.value), hi = Number(maxEl.value);
    // A wanted effect allows at least 1 copy; ruling an effect out is what the Avoid list is for
    if (hi < 1 && Number(maxEl.max) >= 1) { hi = 1; maxEl.value = 1; }
    if (lo > hi) {
      if (t === minEl) hi = lo; else lo = hi;
      minEl.value = lo; maxEl.value = hi;
    }
    // A minimum above 0 is what makes an effect required
    entry.minStacks = lo;
    entry.maxStacks = hi;
    // Update this row in place so the slider keeps focus while dragging
    const fresh = document.createElement("div");
    fresh.innerHTML = wantedRow(entry);
    for (const sel of [".prio", ".fill", ".range-label"]) li.querySelector(sel).replaceWith(fresh.querySelector(sel));
    li.classList.toggle("required", lo > 0);
    comboChanged({ rerender: false });
  });

  document.addEventListener("click", (ev) => {
    const t = ev.target.closest("button, [data-filter]");
    if (!t) return;
    if (t.closest("#tabs") && t.dataset.tab) {
      state.tab = t.dataset.tab;
      store.set("tab", state.tab);
      renderTabs();
      if (state.tab === "combo") { renderCombo(); scheduleSearch(); }
      else renderBrowse();
      return;
    }
    if (t.dataset.filter !== undefined) {
      state.browse.filter = Number(t.dataset.filter);
      store.set("browse.filter", state.browse.filter);
      for (const b of document.querySelectorAll("[data-filter]")) b.setAttribute("aria-pressed", String(b === t));
      return renderBrowseGrid();
    }
    if (t.dataset.compare) return openCompare(t.dataset.compare);
    if (t.dataset.perfRow !== undefined) {
      const i = Number(t.dataset.perfRow);
      const combo = state.combo.result.combos[i];
      state.combo.perfDetail ??= new WeakMap();
      if (state.combo.perfDetail.get(combo) === t.dataset.rowId) state.combo.perfDetail.delete(combo);
      else state.combo.perfDetail.set(combo, t.dataset.rowId);
      const panel = t.closest("[data-perf-panel]");
      const top = t.getBoundingClientRect().top;
      const { rowId } = t.dataset;
      panel.innerHTML = perfPanel(combo, i, state.combo.result, combatData());
      // Another row's details may have closed above this one: keep the clicked row where it was
      const now = [...panel.querySelectorAll("[data-row-id]")].find((el) => el.dataset.rowId === rowId);
      if (now) { $("#combo-results").scrollTop += now.getBoundingClientRect().top - top; now.focus({ preventScroll: true }); }
      return;
    }
    if (t.dataset.fold) return toggleFold(t.dataset.fold);
    if (t.dataset.relics !== undefined) {
      state.combo.showRelics = !showRelics();
      store.set("combo.showRelics", state.combo.showRelics);
      for (const el of document.querySelectorAll(".combo-relics")) el.classList.toggle("closed", !state.combo.showRelics);
      for (const el of document.querySelectorAll("[data-relics]")) { el.setAttribute("aria-expanded", String(state.combo.showRelics)); el.textContent = relicsLabel(); }
      return;
    }
    if (t.dataset.perfMore !== undefined) {
      const i = Number(t.dataset.perfMore);
      const combo = state.combo.result.combos[i];
      state.combo.perfOpen ??= new Set();
      if (!state.combo.perfOpen.delete(combo)) state.combo.perfOpen.add(combo);
      t.closest("[data-perf-panel]").innerHTML = perfPanel(combo, i, state.combo.result, combatData());
      return;
    }
    const b = state.combo.build;
    if (t.dataset.buildPick) {
      if (t.dataset.buildPick === b?.id) return;
      selectBuild(t.dataset.buildPick);
      renderCombo();
      return scheduleSearch();
    }
    if (t.dataset.remove) {
      b.wanted = b.wanted.filter((e) => e.effectKey !== Number(t.dataset.remove));
      return comboChanged();
    }
    if (t.dataset.removeFamily) {
      b.wanted = b.wanted.filter((w) => state.gd.effectByKey(w.effectKey).group !== Number(t.dataset.removeFamily) || !perStrength(state.gd, state.gd.effectByKey(w.effectKey)));
      return comboChanged();
    }
    if (t.dataset.style) {
      const style = archetypesOf(b.nightfarer)[Number(t.dataset.style)];
      b.categories = style.goals.map(([id, rank]) => ({ ...newCategory(categoryById(id)), rank }));
      return comboChanged();
    }
    if (t.dataset.addCat) return addCategory(categoryById(t.dataset.addCat));
    if (t.dataset.ownEffect) {
      const effect = state.gd.effectByKey(Number(t.dataset.ownEffect));
      return keepInPlace(t, () => addWanted(effect, { rank: catEntry(t).rank, focus: false }));
    }
    if (t.dataset.removeCat) {
      b.categories = b.categories.filter((c) => c.id !== t.dataset.removeCat);
      return comboChanged();
    }
    if (t.dataset.catAll !== undefined) {
      const c = catEntry(t);
      const all = categoryMembers(categoryById(c.id));
      c.exclude = t.dataset.catAll === "1" ? [] : all.filter((e) => t.dataset.catAll === "0" || !inRelics(e)).map((e) => e.key);
      return comboChanged();
    }
    if (t.dataset.wantMust !== undefined) {
      const entry = wantedEntry(t);
      setRequired(entry, entry.minStacks === 0);
      return comboChanged();
    }
    if (t.closest("[data-level]")) {
      const key = Number(t.closest("[data-level]").dataset.level);
      let entry = b.wanted.find((w) => w.effectKey === key);
      if (t.dataset.levelOff !== undefined) b.wanted = b.wanted.filter((w) => w !== entry);
      else if (t.dataset.levelOn !== undefined) b.wanted.push((entry = newWanted(state.gd, state.gd.effectByKey(key))));
      else if (t.dataset.levelMust !== undefined) setRequired(entry, entry.minStacks === 0);
      else return;
      return comboChanged();
    }
    if (t.dataset.avoidBlock !== undefined) {
      const entry = avoidEntry(t);
      entry.block = !entry.block;
      return comboChanged();
    }
    if (t.dataset.avoidCap !== undefined) {
      const entry = avoidEntry(t);
      if (entry.max > 0) delete entry.max; else entry.max = 1;
      return comboChanged();
    }
    if (t.dataset.withTrait) {
      const entry = ownPriorities(state.gd, b.wanted).get(Number(t.dataset.withTrait));
      return keepInPlace(t, () => { b.wanted = b.wanted.filter((w) => w !== entry); comboChanged(); });
    }
    if (t.dataset.around !== undefined) { state.combo.onlyAround = t.dataset.around || null; return renderComboResults(); }
    if (t.dataset.unaim) { delete b.categories.find((c) => c.id === t.dataset.unaim).target; return comboChanged(); }
    if (t.dataset.aimGeneral) {
      const goal = aimableGoal(b);
      if (!goal) return;
      goal.target = { id: t.dataset.aimGeneral, name: t.dataset.aimName };
      state.combo.onlyAround = null;
      toast(`${b.name} now aims at ${t.dataset.aimName.toLowerCase()}`);
      return comboChanged();
    }
    if (t.dataset.aimAt) {
      // Build for this attack: the goal it was listed for aims at it (DPS or Single strike when there is none)
      b.categories ??= [];
      let cat = b.categories.find((c) => c.id === t.dataset.aimCat);
      if (!cat) b.categories.push((cat = newCategory(categoryById(t.dataset.aimCat))));
      cat.target = { id: t.dataset.aimAt, name: t.dataset.aimName };
      toast(`Looking for the best relics for ${t.dataset.aimName}`);
      return comboChanged();
    }
    if (t.dataset.situational) { b.situational = t.dataset.situational; return comboChanged(); }
    if (t.dataset.removeAvoid) {
      b.avoid = b.avoid.filter((e) => e.effectKey !== Number(t.dataset.removeAvoid));
      return comboChanged();
    }
    if (t.dataset.curse) { b.cursePenalty = t.dataset.curse; return comboChanged(); }
    switch (t.dataset.build) {
      case "new": return startNaming("creating");
      case "rename": return startNaming("renaming");
      case "duplicate": return startNaming("duplicating");
      case "confirm-name": return confirmName();
      case "delete": state.combo.ui = { confirmDelete: true }; return renderCombo();
      case "confirm-delete": return deleteBuild();
      case "cancel": state.combo.ui = {}; return renderCombo();
    }
    if (t.dataset.action === "mark-seen") return markAllSeen();
    if (t.dataset.action === "copy-debug") return copyDebugReport();
    if (t.dataset.action === "back-live") return loadLive(state.saves[0].id);
  });

  document.addEventListener("keydown", (ev) => {
    if (!ev.target.matches?.("[data-build-name]")) return;
    if (ev.key === "Enter") { ev.preventDefault(); confirmName(); }
    if (ev.key === "Escape") { state.combo.ui = {}; renderCombo(); }
  });

  // Drag & drop a save anywhere
  let depth = 0;
  window.addEventListener("dragenter", (e) => { if (e.dataTransfer?.types.includes("Files")) { depth++; $("#drop-overlay").hidden = false; } });
  window.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; $("#drop-overlay").hidden = true; } });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    depth = 0;
    $("#drop-overlay").hidden = true;
    const f = e.dataTransfer?.files?.[0];
    if (f) loadFile(f);
  });
}

boot();
