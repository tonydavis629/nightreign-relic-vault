// Finds a build's combos and orders them by how well they match what the build is made of: its goals, each with an importance,
// plus single effects and what to avoid. Goals pull in different directions and count in different units (damage, HP ...), so
// each is measured as a share of the most the relics could ever give it, and a combo's match is the weighted average of its
// shares. Damage goals aim at the attacks worth building around (targets.js), each tried in turn.
//
// No page code here: `search(input)` runs the combo search (in workers on the page, directly in tests).
import { EffectType, ItemType } from "./game-data.js";
import { ownPriorities, searchEntries } from "./builds.js";
import { categoryById, categoryWeights, memberStrength } from "./categories.js";
import { buildSearch } from "./combo-core.js";
import { bend } from "./combat.js";
import { avoidPenaltyForRank, wantedWeight, weightForRank } from "./priority.js";
import { aimResult, aimStrengths, planTargets, sliceOf } from "./targets.js";

const FILLER = 0.1; // points of effects nobody asked for, against upstream's: ties only
const BEHIND = 0.8; // a plan whose best combo ends up this far behind the best isn't shown (general ones and the starting armament are)
const CATCH_UP = 3; // searches that pull at whatever gains the match most (one for plans after the first)
const LAST_RANK = 12;
const ROOM = 8; // typical effects: a number that relics can raise by less than this is never far from its best
const PER_PLAN = 15, PER_MIXED = 10, ALONE = 50;
const TYPICAL = Math.log(1.05);

// Curses aren't equally bad: what players shrug off, and what they leave a relic unused for
const CURSES = [
  [/vigor|maximum hp|max hp reduces|near death|continuous hp loss|art charging|art gauge|poison buildup when|rot buildup when|impaired on occasion/i, 1.6],
  [/buildup|flask usages|^reduced (strength|dexterity|intelligence|faith|endurance)|surge sprint|rune acquisition|evasion/i, 0.6],
];
const curseWeight = (e) => CURSES.find(([re]) => re.test(e.name))?.[1] ?? 1;

/** Effects of a combo's relics: [{ id, effect, source }]. */
export const effectsOf = (relics) => relics.flatMap((r) => (r ? r.effects.flat().map((effect, i) => ({ id: r.effectIds[i], effect, source: r })) : []));

/** Effects on the character's relics that the Nightfarer can use, one per game id. */
function relicPool(relics, build) {
  const pool = new Map();
  for (const r of relics) {
    if (r.isDeep && !build.includeDeep) continue;
    r.effects.flat().forEach((effect, i) => {
      if (effect.nightfarer === undefined || effect.nightfarer === build.nightfarer) pool.set(r.effectIds[i], { id: r.effectIds[i], effect });
    });
  }
  return [...pool.values()];
}

/**
 * @param data       combat data (data/combat-*.json), or null: traits then count effects by their listed strengths
 * @param relics     the character's relics
 * @param membersOf  category entry -> the effects it counts (for traits that aren't about attacks)
 * @param search     input -> { combinations, checked, ms, mainThread?, workerError? }
 * Returns { combos, around, groups, categories, highlighted, aims, ms, checked, workerError, arrange }. Each combo: { vessel,
 * points, relics, plan, place, targets (category id -> aim), shares (category id -> 0..1), fit (how well it matches, 1 = the most
 * of everything; undefined without goals) }. groups: the category ids that the same attacks serve. arrange(build): orders what
 * was found again, without searching, when only importances changed.
 */
export async function findCombos({ gd, data, build, relics, vessels, situational, cursePenalty = 0, membersOf, search, tick }) {
  const cats = build.categories ?? [];
  const pool = data ? relicPool(relics, build) : [];
  const required = build.wanted.filter((w) => w.minStacks > 0).map((w) => pool.find((p) => p.effect.key === w.effectKey)).filter(Boolean);
  const usable = relics.filter((r) => build.includeDeep || !r.isDeep);
  let plans = data ? await planTargets(gd, data, build.nightfarer, cats, required, situational, { relics: usable, vessels, pool, tick }) : [];
  if (!plans.length) plans = [{ key: "", label: "", groups: [] }];

  const normal = relics.filter((r) => r.item.type === ItemType.Relic || r.item.type === ItemType.UniqueRelic);
  const deep = build.includeDeep ? relics.filter((r) => r.item.type === ItemType.DeepRelic) : [];
  const curses = gd.effectsByKey.filter((e) => e && e.type === EffectType.Debuff);
  const own = ownPriorities(gd, build.wanted);
  const named = new Set([...build.avoid, ...build.wanted].map((a) => a.effectKey));
  const curse = (e) => (e.type === EffectType.Debuff ? cursePenalty * curseWeight(e) : 0);
  const out = { combos: [], around: [], groups: plans[0].groups.map((g) => g.cats.map((c) => c.id)), categories: [], highlighted: new Set(), aims: new Map(), ms: 0, checked: 0, workerError: null };

  /** One search: every combo it found. scale: category id -> how hard it pulls. */
  const run = async (plan, aimed, scale) => {
    const needs = plans[plan].needs;
    const worn = needs && !build.wanted.some((w) => w.effectKey === needs.effect.key)
      ? { ...build, wanted: [...build.wanted, { effectKey: needs.effect.key, minStacks: 1, maxStacks: 1, rank: LAST_RANK }] } : build;
    const { entries, penalties, effects, categories } = searchEntries(gd, worn, membersOf, aimed, scale);
    for (const e of [...effects, ...categories.flatMap((c) => c.members)]) out.highlighted.add(e);
    const built = buildSearch(gd, {
      nightfarer: build.nightfarer, selectedEffects: effects, relics: normal, deepRelics: deep, enabledVessels: vessels,
      selectedEntries: [
        ...entries,
        ...build.avoid.filter((a) => a.block).map((a) => ({ effectKey: a.effectKey, minStacks: 0, maxStacks: 0 })),
        // "Max 1" and the like: a hard cap on copies; the copies allowed still count against a combo below
        ...build.avoid.filter((a) => !a.block && a.max > 0).map((a) => ({ effectKey: a.effectKey, minStacks: 0, maxStacks: a.max })),
      ],
      avoidEntries: [
        ...build.avoid.filter((a) => !a.block).map((a) => ({ effectKey: a.effectKey, penalty: avoidPenaltyForRank(a.rank) })),
        // Effects that take away from a trait count against a combo by how much (on top of the general curse penalty)
        ...penalties.map((p) => ({ effectKey: p.effectKey, penalty: p.penalty + curse(gd.effectByKey(p.effectKey)) })),
        ...(cursePenalty ? curses.filter((e) => !named.has(e.key) && !penalties.some((p) => p.effectKey === e.key)).map((e) => ({ effectKey: e.key, penalty: curse(e) })) : []),
      ],
      cursePenalty, filler: FILLER,
    });
    const res = await search(built.input);
    out.ms += res.ms ?? 0;
    out.checked += res.checked ?? 0;
    out.workerError ??= res.mainThread ? res.workerError : null;
    const targets = new Map(aimed.map((a) => [a.cats[0].id, a]));
    return res.combinations.map((c) => ({
      vessel: vessels[c.vessel], points: c.points, targets, plan,
      relics: c.idx6.map((ix, slot) => (ix < 0 ? null : (slot < 3 ? built.relics : built.deepRelics)[ix])),
    }));
  };
  const keyOf = (c) => `${c.vessel.name}|${c.relics.map((r) => r?.uid ?? "").join()}`;
  const forMe = (e) => e.nightfarer === undefined || e.nightfarer === build.nightfarer;

  /** What single effects and curses do for or against a combo, apart from its goals: in typical effects, by whose importance. */
  const extras = (c, aimed) => {
    c.wants = new Map();
    c.avoids = new Map();
    c.cursed = 0;
    const once = new Set(), counts = new Map();
    for (const { effect: e } of effectsOf(c.relics)) {
      if (build.avoid.some((a) => !a.block && a.effectKey === e.key)) c.avoids.set(e.key, (c.avoids.get(e.key) ?? 0) + 1);
      else if (!named.has(e.key)) c.cursed += curse(e);
      const entry = forMe(e) && own.get(e.key);
      if (!entry || (!e.stacks && once.has(e))) continue;
      once.add(e);
      const n = (counts.get(entry) ?? 0) + 1;
      counts.set(entry, n);
      if (n <= entry.minStacks || n > entry.maxStacks) continue; // what is required is there in every combo
      const worth = cats.map((x) => {
        const cat = categoryById(x.id);
        return (!aimed.some((a) => a.cats[0] === x) && cat && memberStrength(cat, e)) || 1;
      });
      c.wants.set(entry.effectKey, (c.wants.get(entry.effectKey) ?? 0) + Math.max(1, ...worth));
    }
    return c;
  };

  const pools = plans.map(() => new Map()); // per plan: key -> combo
  const found = new Map(); // combos of every plan: one found for another attack may suit this one
  const alone = new Map(); // traits that aren't about attacks do the same in every plan
  const mosts = []; // per plan: category id -> the most the relics can give it
  for (const [p, plan] of plans.entries()) {
    const aimed = data ? aimStrengths(gd, data, build.nightfarer, plan, cats, plan.needs ? [...required, plan.needs] : required, pool, situational) : [];
    for (const a of aimed) if (!out.aims.has(a.cats[0].id)) out.aims.set(a.cats[0].id, a);
    if (p === 0) out.categories = searchEntries(gd, build, membersOf, aimed).categories;
    // How far a combo gets on each goal, in the goal's own units. Unticked effects don't count, nor do those with an importance of
    // their own where effects are counted (real numbers have them anyway).
    const measures = new Map(cats.map((c) => {
      const counts = (e) => !c.exclude.includes(e.key);
      const sum = (worth) => (relicSet) => {
        let total = 0;
        const once = new Set();
        for (const { effect } of effectsOf(relicSet)) {
          if (!worth.has(effect) || own.has(effect.key) || !counts(effect) || !forMe(effect) || (!effect.stacks && once.has(effect))) continue;
          once.add(effect);
          total += worth.get(effect);
        }
        return total;
      };
      const aim = aimed.find((a) => a.cats[0] === c);
      if (aim) {
        const gifts = aim.also ? sum(aim.also) : () => 0;
        return [c.id, (relicSet) => Math.log(aimResult(gd, data, build.nightfarer, effectsOf(relicSet).filter((x) => counts(x.effect)), situational, aim).gain) / TYPICAL + gifts(relicSet)];
      }
      const cat = categoryById(c.id);
      return [c.id, sum(new Map(cat ? categoryWeights(cat, membersOf(c), 1, build.situational).map((m) => [m.effect, m.weight]) : []))];
    }));
    const mine = pools[p];
    const targets = new Map(aimed.map((a) => [a.cats[0].id, a]));
    const take = (c) => {
      const k = keyOf(c);
      if (!mine.has(k)) mine.set(k, extras({ ...c, plan: p, targets, values: new Map(cats.map((x) => [x.id, measures.get(x.id)(c.relics)])) }, aimed));
      return mine.get(k);
    };
    const add = (list) => list.map((c) => { if (!found.has(keyOf(c))) found.set(keyOf(c), c); return take(c); });
    const top = (id, list) => list.reduce((x, c) => Math.max(x, c.values.get(id)), 0);
    const most = new Map();
    mosts.push(most);
    if (cats.length < 2) {
      const list = add(await run(p, aimed));
      for (const c of cats) most.set(c.id, top(c.id, list));
      continue;
    }

    const wears = (c) => !plan.needs || c.relics.some((r) => r?.effects.flat().includes(plan.needs.effect));
    for (const c of found.values()) if (wears(c)) take(c);
    // Each goal alone: the most the relics can give it
    for (const c of cats) {
      const steady = !aimed.some((a) => a.cats[0] === c && a.rows.length);
      if (!steady || !alone.has(c.id)) {
        const best = top(c.id, add(await run(p, aimed, new Map(cats.map((x) => [x.id, x.id === c.id ? 1 : 0])))));
        if (steady) alone.set(c.id, best);
        most.set(c.id, best);
      } else most.set(c.id, alone.get(c.id));
    }
    const judge = matcher(build, (id) => most.get(id), out.aims);
    // Pulls at each goal by what one more typical effect of it would add to the match, starting from the best combo so far
    const pull = (from) => new Map(cats.map((c) => [c.id, most.get(c.id) > 0 ? (judge.mean / judge.room(c.id, p)) * (from ? bend(from.match) / bend(Math.max(0.05, from.shares.get(c.id))) : 1) : 1]));
    add(await run(p, aimed, pull(null)));
    let last = null;
    for (let k = 0; k < (p === 0 ? CATCH_UP : 1); k++) {
      const best = [...mine.values()].map(judge.score).sort((x, y) => y.fit - x.fit)[0];
      if (!best || best === last) break;
      last = best;
      add(await run(p, aimed, pull(best)));
    }
    for (const c of mine.values()) for (const [id, v] of c.values) most.set(id, Math.max(most.get(id), v));
  }

  const reachOf = (c, aim) => aimResult(gd, data, build.nightfarer, effectsOf(c.relics), situational, aim).now;
  // The most of a damage goal is what the strongest attack gets (tried or not): others count by how close they come to it
  const reach = plans.map((_, p) => new Map(cats.map((x) => {
    const best = plans.length > 1 && [...pools[p].values()].find((c) => c.values.get(x.id) === mosts[p].get(x.id));
    const aim = best && best.targets.get(x.id);
    return [x.id, aim && aim.rows.length ? reachOf(best, aim) : 0];
  })));
  const strongest = new Map(cats.map((x) => {
    const tried = reach.map((r) => r.get(x.id));
    const untried = plans.map((pl, p) => {
      const g = pl.groups.find((y) => y.cats.includes(x));
      const estimate = g?.estimate?.get(sliceOf(x.id).metric);
      return estimate > 0 && !pl.needs ? (tried[p] / estimate) * g.ceiling.get(sliceOf(x.id).metric) : 0; // the estimate, as far off as it was here
    });
    return [x.id, Math.max(...tried, untried.find((v) => v > 0) ?? 0)];
  }));
  const behind = (id, p) => (reach[p].get(id) > 0 ? reach[p].get(id) / strongest.get(id) : 1);

  out.arrange = (b) => {
    const judge = matcher(b, (id, p) => mosts[p].get(id), out.aims, behind);
    const seen = new Set();
    let combos = [];
    for (const pool of pools) {
      const list = [...pool.values()];
      if (cats.length) list.forEach(judge.score);
      if (cats.length) list.sort((x, y) => y.fit - x.fit); // else as the search scored them
      let place = 0;
      for (const c of list) {
        const key = keyOf(c);
        if ((cats.length < 2 && seen.has(key)) || place >= (cats.length > 1 ? PER_MIXED : plans.length > 1 ? PER_PLAN : ALONE)) continue;
        seen.add(key);
        c.place = place++;
        combos.push(c);
      }
    }
    // What each plan's best combo ends up with decides which plans are shown, and in what order
    const bests = plans.map((_, i) => combos.find((c) => c.plan === i && c.place === 0));
    const reached = bests.map((c) => {
      const aim = c && [...c.targets.values()].filter((a) => a.rows.length).sort((x, y) => x.cats[0].rank - y.cats[0].rank)[0];
      return aim ? reachOf(c, aim) : 0;
    });
    const worth = cats.length > 1 ? bests.map((c) => c?.fit ?? 0) : reached;
    const best = Math.max(...worth.filter((_, i) => !plans[i].extra), 0);
    const keep = plans.map((pl, i) => pl.extra || worth[i] >= best * BEHIND);
    const order = plans.map((_, i) => i).sort((x, y) => (bests[y]?.fit ?? 0) - (bests[x]?.fit ?? 0) || reached[y] - reached[x]);
    const rank = new Map(order.map((i, at) => [i, at]));
    out.combos = combos.filter((c) => keep[c.plan]).sort((x, y) => x.place - y.place || rank.get(x.plan) - rank.get(y.plan));
    out.around = plans.length > 1
      ? order.filter((i) => out.combos.some((c) => c.plan === i)).map((i) => ({ plan: i, key: plans[i].key, label: plans[i].label, needs: plans[i].needs?.effect.name, extra: plans[i].extra, reached: reached[i], rows: plans[i].groups[0].rows }))
      : [];
    return { combos: out.combos, around: out.around };
  };
  out.arrange(build);
  out.highlighted = [...out.highlighted];
  return out;
}

/**
 * Scores combos against a build: fills in `shares` (category id -> how close it gets to the best possible), `match` (their weighted
 * average, bent so that being good at two things beats being best at one) and `fit` (the match, plus single effects, minus curses).
 * most(id, plan): the most the relics can give a goal; aims: the goals measured in real numbers, which are there without any
 * relics too (a stagger that relics can raise by 10% is close to its best from the start); behind(id, plan): how close the
 * plan's attack comes to the best one.
 */
function matcher(build, most, aims, behind = () => 1) {
  const cats = build.categories ?? [];
  const weights = new Map(cats.map((c) => [c.id, weightForRank(c.rank)]));
  const total = [...weights.values()].reduce((x, y) => x + y, 0) || 1;
  const room = (id, plan) => Math.max(most(id, plan), aims.has(id) ? ROOM : 0);
  const all = cats.filter((c) => most(c.id, 0) > 0).map((c) => room(c.id, 0));
  const mean = all.reduce((x, y) => x + y, 0) / (all.length || 1) || 1;
  const wants = new Map(build.wanted.map((w) => [w.effectKey, wantedWeight(w)]));
  const avoids = new Map(build.avoid.map((a) => [a.effectKey, avoidPenaltyForRank(a.rank)]));
  const score = (c) => {
    c.shares = new Map(cats.map((x) => [x.id, (most(x.id, c.plan) > 0 ? Math.min(1, Math.max(0, 1 - (most(x.id, c.plan) - c.values.get(x.id)) / room(x.id, c.plan))) : 1) * behind(x.id, c.plan)]));
    c.match = (cats.reduce((sum, x) => sum + weights.get(x.id) * bend(c.shares.get(x.id)), 0) / total) ** 2;
    let extra = -c.cursed;
    for (const [key, n] of c.wants) extra += n * (wants.get(key) ?? 0);
    for (const [key, n] of c.avoids) extra -= n * (avoids.get(key) ?? 0);
    c.fit = c.match + extra / (mean * total);
    return c;
  };
  return { score, mean, room };
}

/** True when the build has traits that aim at something the combat data can measure. */
export const needsCombatData = (build) => (build.categories ?? []).some((c) => sliceOf(c.id));
