// What a build's damage traits aim at. "All damage", "Magic damage", "Sorceries", "Katana" ... each name a slice of the
// Nightfarer's attacks, and relic effects are valued by what they really add to those attacks (combat.js): magic boosts for a
// sorcery, nothing for lightning. Boosts multiply, so the logarithm of what an effect adds can be summed by the search like
// any other score (1 = a x1.05 effect).
//
// Every attack is judged by the number it ends up with under the best relics for it (a quick estimate picks the candidates,
// the search settles it), so what a Nightfarer is bad at drops out by itself. Next to the winners: attacks in general (relics
// are chosen before an expedition hands out its weapons) and the starting armament.
import { categoryById, categoryEffects } from "./categories.js";
import { ELEMENT_NAMES, HIT_KEYS, METRICS, NO_RATE, WEAPON_KINDS, WEAPON_TYPES, attackRows, bend, collectModifiers, vitals } from "./combat.js";
import { weightForRank } from "./priority.js";

const ELEMENT = { physical: 0, magic: 1, fire: 2, lightning: 3, holy: 4 };
const ITEM_SETS = { pots: ["pot"], knives: ["knife"], stones: ["stone"], perfume: ["perfume"], throwing: ["pot", "knife", "stone"] };
const ITEM_LABELS = { pots: "Throwing pots", knives: "Throwing knives", stones: "Glintstone & gravity stones", perfume: "Perfumes", throwing: "Any throwables" };
// Effects that serve a trait without adding to its numbers (more pots to throw, the ailment itself): a typical effect each
const ALSO = {
  pots: /pots? in possession|small pouch/i, knives: /(daggers|darts) in possession|small pouch/i, stones: /(scraps|chunks) in possession|small pouch/i,
  perfume: /spraymist in possession|perfume.* in possession|small pouch/i, throwing: /(pots?|daggers|darts|scraps|chunks) in possession|small pouch/i,
  bleed: /inflict/i, frost: /inflict/i, poison: /inflict/i, rot: /inflict/i, sleep: /inflict/i, madness: /inflict/i,
};
const AILMENT = { poison: 0, rot: 1, bleed: 2, frost: 3, sleep: 4, madness: 5 };
const VITALS = new Set(["hp", "fp", "stamina", "ehp"]);
const NAMES = {
  dagger: "Dagger", straightSword: "Straight sword", greatsword: "Greatsword", colossalSword: "Colossal sword", curvedSword: "Curved sword",
  curvedGreatsword: "Curved greatsword", katana: "Katana", twinblade: "Twinblade", thrustingSword: "Thrusting sword",
  heavyThrustingSword: "Heavy thrusting sword", axe: "Axe", greataxe: "Greataxe", hammer: "Hammer", greatHammer: "Great hammer", flail: "Flail",
  spear: "Spear", greatSpear: "Great spear", halberd: "Halberd", reaper: "Reaper", fist: "Fist", claw: "Claw", whip: "Whip",
  colossalWeapon: "Colossal weapon", bow: "Bow", greatbow: "Greatbow",
};
const MAX_PLANS = 8; // attacks or kinds of attack tried for the most important damage trait
const MIXED_PLANS = 4; // ... when several traits have to be balanced for each
const SIDE_PLANS = 2; // ... when something else matters more
const WORTH_TRYING = 0.45; // an attack this far behind before relics can't catch up
const CEILING_TRIES = 8; // attacks tried to see what a measure could reach by itself
const GENERAL = 14; // attacks averaged for a kind of attack in general
const MIN_GROUP = 3; // weapons a weapon type needs (that the Nightfarer can use) to be built for
const TYPICAL = Math.log(1.05);

/**
 * The attacks a trait covers: { kind, element, type } and the number it wants up (metric: one of combat.js METRICS; or
 * max hp, fp, stamina, which need no attack), or null when there is nothing to measure.
 */
export function sliceOf(id) {
  // Damage of a weapon is the weapon as a whole: its best attack with the character skill in between (combat.js "kit")
  if (id === "attack") return { metric: "dps", kit: "kit" };
  if (id === "strike") return { metric: "best" };
  if (id === "sustained" || id === "burst" || id === "perFp") return { metric: id };
  if (VITALS.has(id)) return { metric: id, vital: true };
  if (ITEM_SETS[id]) return { metric: "dps", items: ITEM_SETS[id] };
  if (HIT_KEYS[id]) return { metric: "best", keys: HIT_KEYS[id] };
  if (AILMENT[id] !== undefined) return { metric: "dps", status: AILMENT[id] };
  if (id === "weaponSkill") return { metric: "dps", kit: "kitskill" };
  // The Nightfarer's own moves: a skill on its cooldown; an Ultimate Art or a critical hit per use
  if (id === "skillPower") return { metric: "dps", kit: "kit", cs: true };
  if (id === "ultPower") return { metric: "burst", kind: "ult" };
  if (id === "crit") return { metric: "burst", kind: "crit" };
  if (id === "fastAttacks") return { metric: "dps", chains: true };
  if (id === "stance") return { metric: "poise" };
  if (ELEMENT[id] !== undefined) return { metric: "dps", element: ELEMENT[id] };
  if (id === "sorcery" || id === "incantation") return { metric: "dps", kind: id };
  const weapon = id.startsWith("weapon.") && NAMES[id.slice(7)];
  return weapon ? { metric: "dps", type: weapon } : null;
}

/** Is an attack among those a goal covers (its sliceOf)? */
export const inSlice = (s, r) => (r.kind === "item") === (s.items !== undefined) && (s.items === undefined || s.items.includes(r.item)) && (s.kind === undefined || r.kind === s.kind)
  && (s.kit === undefined ? !(KITS.has(r.key) && (s.chains || s.keys || s.status !== undefined || (s.metric !== "dps" && s.metric !== "sustained" && s.metric !== "poise"))) : !WEAPON_KINDS.has(r.kind) ? s.kit === "kit" && !s.cs : r.key === s.kit) && (!s.cs || r.parts?.cs)
  && (s.element === undefined || r.elements[s.element] >= r.damage * 0.4)
  && (s.keys === undefined || s.keys.includes(r.key))
  && (!s.chains || (r.kind === "weapon" && r.swings > 1 && !RESTARTS.has(r.key)))
  && (s.status === undefined || r.builds?.[s.status] > 0)
  && (s.type === undefined || (WEAPON_KINDS.has(r.kind) && WEAPON_TYPES[r.type] === s.type))
  && valueOf(r, s.metric) > 0 && (!METRICS[s.metric].rate || (r.dps > 0 && !NO_RATE.has(r.key))); // a single hit may need a set-up, a rate may not
const valueOf = (r, metric) => METRICS[metric].value(r);
const RESTARTS = new Set(["r1f", "r1bf"]); // the first swing over and over: not a chain
const KITS = new Set(["kit", "kitskill"]); // a weapon as a whole: only the goals about a weapon's damage as a whole
const family = (r) => (r.kind === "skill" ? "weapon" : r.kind);
const FAMILY = { weapon: "Weapons", sorcery: "Sorceries", incantation: "Incantations", charSkill: "Character skill" };
/** Anything goes with these traits: they join whatever the others aim at. */
const broad = (id) => ["attack", "strike", "sustained", "burst", "perFp", "stance"].includes(id);

/** The best row per key, best first. */
function bestPer(rows, keyOf, value) {
  const best = new Map();
  for (const r of rows) {
    const key = keyOf(r);
    if (!best.has(key) || value(r) > value(best.get(key))) best.set(key, r);
  }
  return [...best.values()].sort((x, y) => value(y) - value(x));
}

/**
 * About the best an attack can reach: its number now, times what the best relics for it add (per vessel, the best free relic
 * in each slot; an effect that doesn't stack counts once). Good enough to pick which attacks to search properly.
 */
function reach(row, metric, strengths, relics, vessels, must = null) {
  const worth = [];
  for (const r of relics) {
    let own = 0;
    const single = [];
    for (const e of r.effects.flat()) {
      const s = strengths.get(e);
      if (s === undefined) continue;
      if (e.stacks || s < 0) own += s; else single.push([e, s]);
    }
    if (own + single.reduce((x, [, s]) => x + s, 0) > 0.2 || (must && r.effects.flat().includes(must))) worth.push([r, own, single]);
  }
  let best = must ? -1 : 0;
  for (const v of vessels) {
    const used = new Set(), have = new Set();
    let sum = 0, worn = null;
    const gainOf = (w) => w[1] + w[2].reduce((x, [e, s]) => x + (have.has(e) ? 0 : s), 0);
    const wear = (w) => { sum += gainOf(w); used.add(w[0]); for (const [e] of w[2]) have.add(e); };
    if (must) {
      // Its relic takes a slot, whatever else is on it
      for (const w of worth.filter((x) => x[0].effects.flat().includes(must))) {
        const k = v.slots.findIndex((slot, i) => (i >= 3) === w[0].isDeep && (slot === 0 || w[0].color === slot));
        if (k >= 0 && (!worn || gainOf(w) > gainOf(worn.w))) worn = { w, k };
      }
      if (!worn) continue;
      wear(worn.w);
    }
    v.slots.forEach((slot, k) => {
      if (worn?.k === k) return;
      let top = 0, pick = null;
      for (const w of worth) {
        if ((k >= 3) !== w[0].isDeep || used.has(w[0]) || (slot !== 0 && w[0].color !== slot)) continue;
        const gain = gainOf(w);
        if (gain > top) { top = gain; pick = w; }
      }
      if (pick) wear(pick);
    });
    best = Math.max(best, sum);
  }
  return best < 0 ? 0 : valueOf(row, metric) * 1.05 ** best;
}

/** Plans for one group of traits, best first: [{ key, label, rows, extra }]; extra marks the ones kept whatever their number. */
async function plansFor(g, max, ctx) {
  const slices = g.cats.map((c) => sliceOf(c.id));
  const items = g.cats.find((c) => sliceOf(c.id).items);
  if (items) return [{ key: `items:${items.id}`, label: ITEM_LABELS[items.id], rows: g.rows }];
  // Judged by everything its goals measure, by importance
  const weights = new Map();
  for (const c of g.cats) weights.set(sliceOf(c.id).metric, (weights.get(sliceOf(c.id).metric) ?? 0) + weightForRank(c.rank));
  const metrics = [...weights.keys()];
  const total = [...weights.values()].reduce((x, y) => x + y, 0);
  const blend = (values, tops) => (metrics.length === 1 ? values[0] : (metrics.reduce((sum, m, i) => sum + weights.get(m) * bend(tops[i] > 0 ? Math.min(1, values[i] / tops[i]) : 0), 0) / total) ** 2);
  const topOf = (lists) => metrics.map((_, i) => lists.reduce((x, values) => Math.max(x, values[i]), 0));
  const measure = (r) => metrics.map((m) => valueOf(r, m));
  const single = (r) => ({ key: r.id, label: `${r.name}${r.spell ? "" : ` · ${r.move}`}`, rows: [r] });
  if (g.rows.length === 1) return [single(g.rows[0])];
  // Naming a kind of attack or a weapon type is a choice: take it as it is. Otherwise what the Nightfarer is bad at is out.
  const chosen = slices.some((s) => (s.kind !== undefined && !WEAPON_KINDS.has(s.kind)) || s.type !== undefined);
  const able = chosen ? [] : g.rows.filter((r) => ctx.able.has(r.id));
  const rows = (able.length ? able : g.rows).filter((r) => r.spell || r.weapon.sp === undefined); // nobody builds for hitting with a staff
  const element = slices.find((s) => s.element !== undefined)?.element;
  const type = slices.find((s) => s.type !== undefined)?.type;

  const tops = topOf(rows.map(measure));
  const value = (r) => blend(measure(r), tops);
  // One candidate per spell, skill and weapon; those that could still win get their relics estimated
  const names = (r) => (r.spell ? r.name : r.kind === "skill" ? `skill ${r.move}` : `${r.kind} ${Math.floor(r.weapon.id / 10000)}`);
  const bare = bestPer(rows, names, value);
  const candidates = bare.filter((r) => value(r) >= value(bare[0]) * WORTH_TRYING).slice(0, Math.round(260 / metrics.length));
  const scored = [];
  const reachFor = (row, from, base, must) => metrics.map((metric) => {
    const strengths = effectStrengths(ctx.gd, ctx.data, ctx.nightfarer, base, ctx.pool, ctx.situational, row.id, metric);
    return reach(from, metric, strengths, ctx.relics, ctx.vessels, must);
  });
  for (const row of candidates) {
    const swap = chosen ? null : ctx.able.get(row.id) ?? null;
    const base = swap ? [...ctx.base, swap] : ctx.base;
    const from = swap ? attackRows(ctx.gd, ctx.data, ctx.nightfarer, base, ctx.situational, row.id).rows[0] : row;
    scored.push({ row, swap, values: reachFor(row, from, base, swap?.effect) });
    if (scored.length % 12 === 0) await ctx.tick();
  }
  const reachable = topOf(scored.map((s) => s.values));
  for (const s of scored) s.at = blend(s.values, reachable);
  scored.sort((x, y) => y.at - x.at);
  // Several measures: what each could reach by itself, with whatever attack is best at it, to see the chosen ones against that
  let ceiling = null;
  if (metrics.length > 1) {
    const alone = metrics.map((m) => bestPer(rows, names, (r) => valueOf(r, m)).filter((r) => !ctx.able.get(r.id)).slice(0, CEILING_TRIES).map((r) => reachFor(r, r, ctx.base)));
    ceiling = new Map(metrics.map((m, i) => [m, Math.max(...alone[i].map((v) => v[i]), 0)]));
  }
  // The winners: each spell and skill once, each weapon type once. One that takes a swap has to beat all that suit anyway.
  const winners = [];
  const seen = new Set();
  const natural = scored.find((s) => !s.swap)?.at ?? 0;
  for (const s of scored) {
    if (s.swap && (s.at <= natural || winners.some((w) => w.needs))) continue;
    const key = s.row.kind === "weapon" && !type ? `type ${s.row.type}` : names(s.row);
    if (seen.has(key) || winners.length >= 6 || (!s.swap && s.at < natural * 0.8)) continue;
    seen.add(key);
    winners.push({ ...single(s.row), ...(s.swap && { needs: s.swap }), ...(ceiling && { ceiling, estimate: new Map(metrics.map((m, i) => [m, s.values[i]])) }) });
  }

  // In general: the best of each weapon type (or each spell), for the kinds of attack that keep up with the winners
  const general = [];
  for (const f of Object.keys(FAMILY)) {
    const set = bestPer(scored.filter((s) => !s.swap && family(s.row) === f && (f !== "weapon" || s.row.kind === "weapon")).map((s) => s.row),
      (r) => (r.spell ? r.name : type ? Math.floor(r.weapon.id / 10000) : r.type), value).slice(0, GENERAL);
    const at = Math.max(0, ...scored.filter((s) => !s.swap && family(s.row) === f).map((s) => s.at));
    if (set.length < 2 || at < (natural || scored[0].at) * 0.7) continue;
    const what = f === "charSkill" ? `${set[0].move.replace(/ \(.*/, "")} with ${type ? `${type.toLowerCase()}s` : "weapons"}` : type ? `${type}s` : FAMILY[f];
    general.push({ key: `any:${f}`, label: `${element === undefined ? what : `${ELEMENT_NAMES[element]} ${what.toLowerCase()}`} in general`, rows: set, extra: true, at });
  }
  general.sort((x, y) => y.at - x.at);
  // The weapon they always have (a mod's extra versions of it come second)
  const own = g.rows.filter((r) => WEAPON_KINDS.has(r.kind) && r.weapon.h && r.weapon.sp === undefined && !/shield/i.test(WEAPON_TYPES[r.type]));
  const original = own.filter((r) => r.weapon.id % 1000000 === 750000);
  const starting = bestPer(original.length ? original : own, (r) => r.weapon.h, value).map((r) => ({ ...single(r), extra: true }));
  // ... and the skills relics put on it ("Changes compatible armament's skill to Hoarfrost Stomp"): a plan each, wearing the relic
  const given = new Map();
  for (const e of ctx.all ?? []) {
    const art = ctx.data.startArts?.[e.id];
    if (!art || given.has(art)) continue;
    const r = attackRows(ctx.gd, ctx.data, ctx.nightfarer, [...ctx.base, e], ctx.situational).rows
      .filter((x) => x.weapon?.h && (x.kind === "skill" ? x.art === art : x.key === "kitskill" && x.parts?.main.art === art) && slices.every((sl) => inSlice(sl, x)))
      .reduce((x, y) => (!x || value(y) > value(x) ? y : x), null);
    if (r) given.set(art, { ...single(r), key: `start:${art}`, needs: e, extra: true, at: value(r) });
  }
  starting.push(...[...given.values()].sort((x, y) => y.at - x.at).slice(0, 3));

  // A goal built for attacks in general on purpose (target "any:weapon" ...): that plan alone
  const aimedAt = g.cats.map((c) => c.target?.id).find((id) => id?.startsWith("any:"));
  const pick = aimedAt && general.find((p) => p.key === aimedAt);
  if (pick) return [{ ...pick, extra: false }];

  // A run hands out its weapons, so a build is for a kind of weapon, not one: each weapon type the Nightfarer can use as they are
  // (or the type asked for), every weapon in it by its own best attack (its own moves and its own skill), judged by their mean.
  // Single attacks stay for spells, and for the starting armament (above), which is always there.
  // What weapons suit is the level 15 stats, relics included: an attribute swap on the relics (Duchess with Strength) opens
  // up the weapon types those stats suit, as a plan that wears the swap
  const held = (r) => WEAPON_KINDS.has(r.kind);
  const byType = new Map();
  for (const r of rows) {
    if (!held(r) || r.weapon.h) continue;
    const swap = chosen ? null : ctx.able.has(r.id) ? ctx.able.get(r.id) : undefined;
    if (swap === undefined) continue;
    const k = `${r.type}|${swap?.id ?? ""}`;
    if (!byType.has(k)) byType.set(k, { t: r.type, swap, list: [] });
    byType.get(k).list.push(r);
  }
  const swapped = new Map();
  const withSwap = (swap, r) => {
    if (!swapped.has(swap)) swapped.set(swap, new Map(attackRows(ctx.gd, ctx.data, ctx.nightfarer, [...ctx.base, swap], ctx.situational).rows.map((x) => [x.id, x])));
    return swapped.get(swap).get(r.id) ?? r;
  };
  // Judged as the attacks are above: by what the best relics for them could reach (estimated for attacks that weren't candidates)
  const reached = new Map(scored.map((x) => [`${x.row.id}|${x.swap?.id ?? ""}`, x.at]));
  const reachedBy = new Map(scored.map((x) => [`${x.row.id}|${x.swap?.id ?? ""}`, x.values]));
  const scale = scored.length ? scored[0].at / (value(scored[0].row) || 1) : 1;
  const groups = [];
  for (const { t, swap, list } of byType.values()) {
    const judge = (r) => value(swap ? withSwap(swap, r) : r);
    const members = bestPer(list, (r) => Math.floor(r.weapon.id / 10000), judge).slice(0, GENERAL);
    if (members.length < MIN_GROUP && !(type && members.length)) continue;
    const kind = members[0].kind;
    const what = `${WEAPON_TYPES[t]?.toLowerCase() ?? "weapon"}s`;
    const cs = slices.some((sl) => sl.cs) && members[0].parts?.cs, ws = slices.some((sl) => sl.kit === "kitskill");
    const base = cs ? `${what[0].toUpperCase()}${what.slice(1)} with ${members[0].move.split(" + ").pop()}` : ws ? `${what[0].toUpperCase()}${what.slice(1)} with their own skills` : kind === "charSkill" ? `${members[0].move.replace(/ \(.*/, "")} with ${what}` : kind === "ult" ? `${members[0].move} with ${what}` : kind === "crit" ? `Critical hits with ${what}` : `${what[0].toUpperCase()}${what.slice(1)} in general`;
    const label = swap ? `${base} (${swap.effect.name.replace(/^\[\w+\] /, "")})` : base;
    groups.push({ key: `type:${t}${swap ? `:${swap.id}` : ""}`, label: element === undefined ? label : `${ELEMENT_NAMES[element]} ${label.toLowerCase()}`, rows: members,
      at: members.reduce((x, r) => x + (reached.get(`${r.id}|${swap?.id ?? ""}`) ?? judge(r) * scale), 0) / members.length, ...(swap && { needs: swap }),
      ...(ceiling && { ceiling, estimate: new Map(metrics.map((m, i) => [m, members.reduce((x, r) => x + (reachedBy.get(`${r.id}|${swap?.id ?? ""}`)?.[i] ?? measure(swap ? withSwap(swap, r) : r)[i]), 0) / members.length])) }) });
  }
  const spells = winners.filter((w) => !held(w.rows[0])).map((w) => ({ ...w, at: reached.get(`${w.rows[0].id}|${w.needs?.id ?? ""}`) ?? value(w.rows[0]) * scale }));
  const ranked = [...groups, ...spells].sort((x, y) => y.at - x.at);
  // With a weapon type asked for, its group is what "in general" would be
  const across = type && groups.length ? [] : general;
  const order = max <= MIXED_PLANS ? [ranked[0], across[0] ?? starting[0], starting[0], ranked[1]] : [ranked[0], ...starting, ...across.slice(0, 2), ...ranked.slice(1)];
  const out = [];
  const same = (x, y) => x.rows.length === y.rows.length && x.rows.every((r) => y.rows.some((o) => o.id === r.id));
  for (const p of order) if (p && out.length < max && !out.some((x) => x.key === p.key || same(x, p))) out.push(p);
  return out;
}

/**
 * Plans for a build, to be searched one by one: [{ key, label, extra, needs, groups: [{ cats, rows }] }]; needs: the
 * attribute swap without which the attack is out of reach. Traits that the same attacks
 * can serve together share them (Fire + Sorceries: fire sorceries; "All damage" and "Stance-breaking" go along with any other).
 * The most important traits get several plans. `base`: effects every result has (the required ones). `relics` and `vessels`
 * to choose from; `pool`: their effects; `tick`: lets the page breathe.
 */
export async function planTargets(gd, data, nightfarer, categories, base, situational, { relics = [], vessels = [], pool = [], tick = async () => {} } = {}) {
  const wanted = categories.filter((c) => sliceOf(c.id) && !sliceOf(c.id).vital).sort((x, y) => broad(x.id) - broad(y.id) || x.rank - y.rank);
  if (!wanted.length) return [];
  const rows = attackRows(gd, data, nightfarer, base, situational).rows.filter((r) => r.damage > 0 && r.key !== "guard");
  // What suits the Nightfarer as they are (null), or with one of the attribute swaps their relics offer: then the build wears it
  const able = new Map(rows.filter((r) => r.suited).map((r) => [r.id, null]));
  const swaps = pool.filter((p) => p.effect.nightfarer === nightfarer && (data.effects[p.id] ?? []).some((m) => m.st?.some((v) => v >= 5)));
  for (const s of swaps) for (const r of attackRows(gd, data, nightfarer, [...base, s], situational).rows) if (r.suited && !able.has(r.id)) able.set(r.id, s);
  const useful = pool.filter((e) => collectModifiers(gd, data, [e], nightfarer, 1).length);
  const ctx = { gd, data, nightfarer, base, situational, relics, vessels, pool: useful, all: pool, able, tick };
  const groups = [];
  for (const c of wanted) {
    const slice = sliceOf(c.id);
    const pinned = c.target && rows.find((r) => r.id === c.target.id);
    const fits = (r) => (pinned ? r === pinned : inSlice(slice, r));
    const join = groups.find((g) => g.rows.some(fits));
    if (join) {
      join.cats.push(c);
      join.rows = join.rows.filter(fits);
    } else {
      const mine = rows.filter(fits);
      if (mine.length) groups.push({ cats: [c], rows: mine });
    }
  }
  if (!groups.length) return [];
  groups.sort((x, y) => Math.min(...x.cats.map((c) => c.rank)) - Math.min(...y.cats.map((c) => c.rank)));
  const [first, ...rest] = groups;
  const others = [];
  for (const g of rest) others.push({ cats: g.cats, ...(await plansFor(g, 1, ctx))[0] });
  // When damage isn't what the build is about most, the strongest attack and attacks in general will do
  const second = categories.some((c) => c.rank < Math.min(...first.cats.map((x) => x.rank)));
  const plans = await plansFor(first, second ? SIDE_PLANS : categories.length > 1 ? MIXED_PLANS : MAX_PLANS, ctx);
  return plans.map((p) => ({ key: p.key, label: p.label, extra: p.extra, needs: p.needs, groups: [{ cats: first.cats, ...p }, ...others] }));
}

/**
 * What each effect in `pool` ([{ id, effect }]) adds to the given attacks on average, in typical (x1.05) effects; negative
 * when it takes away. Effects that change nothing are left out.
 */
export function effectStrengths(gd, data, nightfarer, base, pool, situational, attackIds, metric = "dps") {
  const ids = [].concat(attackIds);
  const value = (list, id) => { const r = attackRows(gd, data, nightfarer, list, situational, id).rows[0]; return r ? valueOf(r, metric) : 0; };
  const bare = ids.map((id) => value(base, id));
  const out = new Map();
  for (const e of pool) {
    if (!collectModifiers(gd, data, [e], nightfarer, 1).length) continue;
    let s = 0;
    ids.forEach((id, i) => { if (bare[i] > 0) s += Math.log(Math.max(1e-6, value([...base, e], id)) / bare[i]) / TYPICAL; });
    s /= ids.length;
    if (Math.abs(s) < 1e-3) continue;
    // The same effect can have several strengths under different ids: value it at its best
    if (!out.has(e.effect) || s > out.get(e.effect)) out.set(e.effect, s);
  }
  return out;
}

/** Effects that serve a trait without adding to its numbers (effect -> worth), or null. */
function gifts(gd, c, strengths, pool) {
  const also = c.id.startsWith("weapon.") ? /^(?!.*(3\+|compatible armament|starting armament))/i : ALSO[c.id];
  if (!also) return null;
  const mine = new Set(pool.map((p) => p.effect));
  const out = new Map();
  for (const e of categoryEffects(gd, categoryById(c.id))) if (mine.has(e) && also.test(e.name) && !strengths.has(e)) out.set(e, c.id.startsWith("weapon.") ? 0.5 : 1);
  return out;
}

/** The same for max HP, FP or stamina. */
function vitalStrengths(gd, data, nightfarer, base, pool, situational, which) {
  const value = (list) => vitals(gd, data, nightfarer, list, situational)[which];
  const bare = value(base);
  const out = new Map();
  for (const e of pool) {
    const s = Math.log(value([...base, e]) / bare) / TYPICAL;
    if (Math.abs(s) >= 1e-3 && (!out.has(e.effect) || s > out.get(e.effect))) out.set(e.effect, s);
  }
  return out;
}

/**
 * The strengths behind a plan, one per measurable trait: [{ cats: [trait], strengths, also, rows, label, metric }], ready for
 * builds.js searchEntries. Vital traits (max HP ...) are the same in every plan.
 */
export function aimStrengths(gd, data, nightfarer, plan, categories, base, pool, situational) {
  const done = new Map();
  const once = (key, make) => { if (!done.has(key)) done.set(key, make()); return done.get(key); };
  return [
    ...plan.groups.flatMap((g) => g.cats.map((c) => {
      const { metric } = sliceOf(c.id);
      const strengths = once(`${g.key}|${metric}`, () => effectStrengths(gd, data, nightfarer, base, pool, situational, g.rows.map((r) => r.id), metric));
      const also = gifts(gd, c, strengths, pool);
      return { cats: [c], strengths: also ? new Map([...strengths, ...also]) : strengths, also, rows: g.rows, label: g.label, metric };
    })),
    ...categories.filter((c) => sliceOf(c.id)?.vital).map((c) => {
      const { metric } = sliceOf(c.id);
      return { cats: [c], strengths: once(metric, () => vitalStrengths(gd, data, nightfarer, base, pool, situational, metric)), rows: [], label: "", metric };
    }),
  ];
}

/** How much a set of effects multiplies what a trait aims at, on average (geometric), and the (best) number itself. */
export function aimResult(gd, data, nightfarer, effects, situational, { rows, metric }) {
  if (!rows.length) {
    const now = vitals(gd, data, nightfarer, effects, situational)[metric];
    return { gain: now / vitals(gd, data, nightfarer, [], situational)[metric], now };
  }
  let log = 0, now = 0;
  for (const r of rows) {
    const bare = attackRows(gd, data, nightfarer, [], situational, r.id).rows[0];
    const row = attackRows(gd, data, nightfarer, effects, situational, r.id).rows[0];
    if (!bare || !row) continue;
    log += Math.log(valueOf(row, metric) / valueOf(bare, metric));
    now = Math.max(now, valueOf(row, metric));
  }
  return { gain: Math.exp(log / rows.length), now };
}
