// Builds: a named set of wanted and avoided effects for one Nightfarer. Stored by effect slug
// so they survive data updates. Shape on disk (presets.json and localStorage):
//   { id, name, nightfarer, excludeDeepEffects, cursePenalty,
//     effects: [{ slug, min, max, priority }],          // wanted; min >= 1 means required
//     avoid:   [{ slug, priority, block?, max? }],    // block = never allowed, else a soft penalty; max = at most
//                                                       // that many copies (the ones allowed still count against)
//     categories: [{ id, priority, exclude: [slug] }], // wanted effect categories (categories.js), with the
//                                                       // member effects unticked by hand
//                                                       // and the attack it aims at (target: { id, name })
//     situational: "full" | "half" | "off",           // how category effects that need a situation count
//     enemy? }                                          // the boss poison and rot are measured on (NpcParam row id)
// Older builds kept curses and exclusions in `effects` (max 0 = excluded); those load into `avoid`.
//
// Effects that come in strengths ("Physical Attack Up", "+1" ... "+4") form a family.
//  - Stacking families (copies add up): wanted once, at a minimum strength, and any stronger level
//    counts too. The stored slug is the level effect for that minimum strength.
//  - Per-strength families (no level stacks with itself, but different strengths add up, e.g.
//    "Defeating enemies fills more of the Art gauge" + "+1"): every strength is its own entry with
//    its own priority, matched exactly.
//
// A wanted effect keeps its own priority even when a wanted category also covers it: the category then
// leaves it alone (see searchEntries).
import { EffectType, isSameGroup, isSameGroupAndEqualOrBetter } from "./game-data.js";
import { categoryById, categoryEffects, categoryWeights, memberStrength, SITUATIONAL } from "./categories.js";
import { NEW_RANK, clampRank, rankOf, wantedWeight, weightForRank } from "./priority.js";

export const CURSE_PENALTIES = ["off", "light", "strong"];

/** Stored build -> working build with effect keys. Unknown slugs are counted in `missing`. */
export function fromStored(gd, stored, bySlug = slugIndex(gd)) {
  const build = {
    id: stored.id,
    name: stored.name || "Untitled build",
    nightfarer: stored.nightfarer,
    includeDeep: !stored.excludeDeepEffects,
    cursePenalty: CURSE_PENALTIES.includes(stored.cursePenalty) ? stored.cursePenalty : "light",
    wanted: [],
    avoid: [],
    categories: [],
    situational: SITUATIONAL[stored.situational] ? stored.situational : "half",
    enemy: stored.enemy ? String(stored.enemy) : null,
  };
  let missing = 0;
  const seen = new Set();
  const addAvoid = (effect, e, block) => {
    if (seen.has(effect.key)) return;
    seen.add(effect.key);
    const cap = !block && Number.isInteger(e.max) && e.max > 0 && e.max < 10 && Array.isArray(stored.avoid) ? { max: e.max } : {};
    build.avoid.push({ effectKey: effect.key, block, rank: rankOf(e), ...cap });
  };
  const legacy = !Array.isArray(stored.avoid); // saved before builds had an avoid list
  for (const e of stored.effects ?? []) {
    const effect = bySlug.get(e.slug);
    if (!effect) { missing++; continue; }
    const max = e.max ?? (effect.stacks ? 10 : 1);
    // Curses are never wanted: an old "selected" curse becomes a soft avoid at the same priority.
    // Max 0 meant "excluded" before builds had an avoid list; in a build that has one, it was only a
    // stack slider dragged to 0, so the effect stays wanted with its maximum reopened.
    const legacyExclude = max === 0 && legacy;
    if (legacyExclude || effect.type === EffectType.Debuff) { addAvoid(effect, e, max === 0); continue; }
    if (seen.has(effect.key)) continue;
    seen.add(effect.key);
    // Old builds stored max 1 for anything that doesn't stack, which now would mean "one strength only"
    const open = max === 0 || (legacy && !effect.stacks);
    build.wanted.push(fitStacks(gd, { effectKey: effect.key, minStacks: e.min ?? 0, maxStacks: open ? 10 : max, rank: rankOf(e) }));
    // A per-strength family saved as "this strength or stronger" (max above 1) gets a row for each
    // stronger strength too, at the same priority (rank 1 when the saved one was required)
    if (!legacy && max > 1 && perStrength(gd, effect)) {
      for (const m of familyOf(gd, effect)) {
        if (m.level <= effect.level || seen.has(m.key) || (stored.effects ?? []).some((x) => x.slug === m.slug)) continue;
        seen.add(m.key);
        build.wanted.push(fitStacks(gd, { effectKey: m.key, minStacks: 0, maxStacks: 1, rank: (e.min ?? 0) > 0 ? 1 : rankOf(e) }));
      }
    }
  }
  build.wanted = mergeFamilies(gd, build.wanted);
  for (const e of stored.avoid ?? []) {
    const effect = bySlug.get(e.slug);
    if (!effect) { missing++; continue; }
    addAvoid(effect, e, e.block === true);
  }
  for (const c of stored.categories ?? []) {
    if (!categoryById(c.id)) { missing++; continue; }
    if (build.categories.some((x) => x.id === c.id)) continue;
    const exclude = (c.exclude ?? []).map((slug) => bySlug.get(slug)?.key).filter((k) => k !== undefined);
    build.categories.push({ id: c.id, rank: rankOf(c), exclude, ...(c.target?.id && { target: { id: String(c.target.id), name: String(c.target.name ?? "") } }) });
  }
  return { build, missing };
}

export function toStored(gd, build) {
  const slug = (k) => gd.effectByKey(k).slug;
  return {
    id: build.id,
    name: build.name,
    nightfarer: build.nightfarer,
    excludeDeepEffects: !build.includeDeep,
    cursePenalty: build.cursePenalty,
    effects: build.wanted.map((e) => ({ slug: slug(e.effectKey), min: e.minStacks, max: e.maxStacks, priority: e.rank })),
    avoid: build.avoid.map((a) => ({ slug: slug(a.effectKey), priority: a.rank, ...(a.block && { block: true }), ...(!a.block && a.max > 0 && { max: a.max }) })),
    categories: (build.categories ?? []).map((c) => ({ id: c.id, priority: c.rank, exclude: c.exclude.map(slug), ...(c.target && { target: c.target }) })),
    situational: build.situational ?? "half",
    ...(build.enemy && { enemy: build.enemy }),
  };
}

export function emptyBuild(id, name, nightfarer) {
  return { id, name, nightfarer, includeDeep: true, cursePenalty: "light", wanted: [], avoid: [], categories: [], situational: "half" };
}

export const newWanted = (gd, effect) => fitStacks(gd, { effectKey: effect.key, minStacks: 0, maxStacks: 10, rank: NEW_RANK });

/** All strengths of `effect`'s family from weakest to strongest, or null when it has only one. */
export function familyOf(gd, effect) {
  let cache = families.get(gd);
  if (!cache) families.set(gd, (cache = new Map()));
  if (effect.group === undefined || effect.level === undefined) return null;
  if (!cache.has(effect.group)) {
    const members = gd.effectsByKey
      .filter((e) => e && !e.unknown && !e.mmv && e.level !== undefined && isSameGroup(e, effect))
      .sort((a, b) => a.level - b.level);
    cache.set(effect.group, members.length > 1 ? members : null);
  }
  return cache.get(effect.group);
}
const families = new WeakMap();

/** True when every strength of the family is a separate bonus that doesn't stack with itself. */
export const perStrength = (gd, effect) => Boolean(familyOf(gd, effect)?.every((e) => !e.stacks));

/** True when the entry means "this strength or stronger" (stacking families). */
export const orBetterFamily = (gd, effect) => Boolean(familyOf(gd, effect)) && !perStrength(gd, effect);

/** Family name without the strength suffix: "Physical Attack Up +2" -> "Physical Attack Up". */
export function familyName(gd, effect) {
  const family = familyOf(gd, effect);
  return (family ? family[0] : effect).name.replace(/\s*\+\d+$/, "");
}

/**
 * Keeps an entry's stack range valid for its effect: 0-10 when copies stack or different strengths of
 * its family can add up, otherwise at most 1.
 */
export function fitStacks(gd, entry) {
  const effect = gd.effectByKey(entry.effectKey);
  // Several counts are possible when copies stack, or when stronger strengths of the family count too
  const counts = effect.stacks || (orBetterFamily(gd, effect) && familyOf(gd, effect).some((e) => e !== effect && e.level >= effect.level));
  const maxStacks = counts ? Math.min(Math.max(entry.maxStacks, 1), 10) : 1;
  const minStacks = Math.min(Math.max(entry.minStacks, 0), maxStacks);
  return { ...entry, minStacks, maxStacks };
}

/**
 * One entry per family. Older builds could list several strengths of the same effect; keep the most
 * important one (required first, then rank, then the weaker strength, which also matches stronger ones).
 */
export function mergeFamilies(gd, wanted) {
  const byFamily = new Map();
  const out = [];
  for (const entry of wanted) {
    const effect = gd.effectByKey(entry.effectKey);
    const family = familyOf(gd, effect);
    if (!family || perStrength(gd, effect)) { out.push(entry); continue; }
    const prev = byFamily.get(effect.group);
    if (!prev) { byFamily.set(effect.group, entry); out.push(entry); continue; }
    const better = (a, b) => (a.minStacks > 0) - (b.minStacks > 0) || b.rank - a.rank || gd.effectByKey(b.effectKey).level - gd.effectByKey(a.effectKey).level;
    const keep = better(entry, prev) > 0 ? entry : prev;
    const merged = { ...keep, rank: Math.min(entry.rank, prev.rank) };
    out[out.indexOf(prev)] = merged;
    byFamily.set(effect.group, merged);
  }
  return out;
}

/** Effect key -> the wanted entry that gives it its own priority (stronger levels included, as the search counts them). */
export function ownPriorities(gd, wanted) {
  const own = new Map();
  for (const entry of wanted) {
    const effect = gd.effectByKey(entry.effectKey);
    const levels = orBetterFamily(gd, effect)
      ? gd.effectsByKey.filter((e) => e && !e.unknown && isSameGroupAndEqualOrBetter(effect, e))
      : gd.stackableHigherLevel(effect);
    for (const e of levels) {
      const prev = own.get(e.key);
      if (!prev || wantedWeight(entry) > wantedWeight(prev)) own.set(e.key, entry);
    }
  }
  return own;
}

/**
 * What a build scores. Wanted effects score at their own priority, and categories score every other member at
 * the category's. `membersOf(categoryEntry)` lists the members that count (usable, ticked, not avoided).
 * A wanted effect that a wanted category covers is also weighed by its real strength (never below a typical
 * effect), so at the same priority it isn't worth less on its own than inside the category.
 * `aimed` [{ cats, strengths }]: categories aimed at a real attack (targets.js). Their effects score what they add to that
 * attack instead, whether or not the category lists them; effects that take away from it come back as `penalties`.
 * `scale` (category id -> factor) makes a category pull harder or not at all (0), to balance several.
 * Returns { entries (for buildSearch), penalties [{ effectKey, penalty }], effects (their effects), categories: [{ ...entry, cat, members }] }
 * where members are the effects shown as part of the category, own-priority ones included.
 */
export function searchEntries(gd, build, membersOf, aimed = [], scale = new Map()) {
  const own = ownPriorities(gd, build.wanted);
  const blocked = new Set(build.avoid.filter((a) => a.block).map((a) => a.effectKey));
  const entries = build.wanted.map((e) => ({
    effectKey: e.effectKey, minStacks: e.minStacks, maxStacks: e.maxStacks, weight: wantedWeight(e),
    orBetter: orBetterFamily(gd, gd.effectByKey(e.effectKey)),
  }));
  const scored = (effect, weight, exact) => ({ effectKey: effect.key, minStacks: 0, maxStacks: 10, weight, scoreOnly: true, exact });
  const strengths = new Map(); // own-priority effect -> its best strength in the wanted categories
  const categories = [];
  const worth = new Map(); // effect -> score from the aimed categories
  const avoided = new Set(build.avoid.map((a) => a.effectKey));
  for (const g of aimed) {
    const weight = g.cats.reduce((x, c) => x + weightForRank(c.rank) * (scale.get(c.id) ?? 1), 0);
    for (const [e, s] of g.strengths) {
      if (own.has(e.key)) strengths.set(e, Math.max(strengths.get(e) ?? 1, s));
      else if (!avoided.has(e.key) && !g.cats.some((c) => c.exclude.includes(e.key))) worth.set(e, (worth.get(e) ?? 0) + s * weight);
    }
  }
  const penalties = [];
  for (const [e, w] of worth) {
    if (w > 0) entries.push(scored(e, w, true));
    else if (w < 0) penalties.push({ effectKey: e.key, penalty: -w });
  }
  for (const c of build.categories ?? []) {
    const cat = categoryById(c.id);
    if (!cat) continue;
    const group = aimed.find((g) => g.cats.includes(c));
    if (group) {
      categories.push({ ...c, cat, aimed: true, members: [...group.strengths].filter(([, s]) => s > 0).map(([e]) => e) });
      continue;
    }
    for (const e of categoryEffects(gd, cat)) {
      const s = own.has(e.key) ? memberStrength(cat, e) : null;
      if (s !== null) strengths.set(e, Math.max(strengths.get(e) ?? 1, s));
    }
    const active = membersOf(c).filter((e) => !blocked.has(e.key));
    const weighed = categoryWeights(cat, active.filter((e) => !own.has(e.key)), weightForRank(c.rank) * (scale.get(c.id) ?? 1), build.situational);
    entries.push(...weighed.map((m) => scored(m.effect, m.weight, m.exact)));
    categories.push({ ...c, cat, members: [...weighed.map((m) => m.effect), ...active.filter((e) => own.has(e.key))] });
  }
  for (const [e, s] of strengths) {
    if (!blocked.has(e.key)) entries.push(scored(e, wantedWeight(own.get(e.key)) * s, true));
  }
  return { entries, penalties, effects: [...new Set(entries.map((e) => gd.effectByKey(e.effectKey)))], categories };
}

export const newAvoid = (effect) => ({ effectKey: effect.key, block: true, rank: 5 });
export const newCategory = (category) => ({ id: category.id, rank: NEW_RANK, exclude: [] });

/** True when the build wants anything (an effect or a category), so a search can run. */
export const wantsAnything = (build) => build.wanted.length > 0 || (build.categories?.length ?? 0) > 0;

export function summary(build) {
  const req = build.wanted.filter((e) => e.minStacks > 0).length;
  const parts = [];
  if (req) parts.push(`${req} required`);
  if (build.wanted.length - req) parts.push(`${build.wanted.length - req} wanted`);
  const cats = build.categories?.length ?? 0;
  if (cats) parts.push(`${cats} goal${cats === 1 ? "" : "s"}`);
  if (build.avoid.length) parts.push(`${build.avoid.length} avoided`);
  return parts.join(" · ") || "empty";
}

/** Order-independent fingerprint of a build's effects, to spot duplicates. */
export function signature(build) {
  return JSON.stringify([
    build.nightfarer, build.includeDeep, build.cursePenalty,
    build.wanted.map((e) => `${e.effectKey}:${e.minStacks}:${e.maxStacks}:${e.minStacks > 0 ? "r" : clampRank(e.rank)}`).sort(),
    build.avoid.map((a) => `${a.effectKey}:${a.block ? "b" : `${clampRank(a.rank)}${a.max > 0 ? `<=${a.max}` : ""}`}`).sort(),
    (build.categories ?? []).map((c) => `${c.id}:${clampRank(c.rank)}:${[...c.exclude].sort((x, y) => x - y).join(",")}${c.target ? `:${c.target.id}` : ""}`).sort(),
    build.categories?.length ? build.situational : "",
    build.enemy ?? "",
  ]);
}

export const slugIndex = (gd) => new Map(gd.effectsByKey.filter((e) => e && !e.unknown).map((e) => [e.slug, e]));
