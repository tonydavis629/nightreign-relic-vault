// What a build can do at level 15: every weapon attack, weapon skill and spell with a set of relics equipped.
// Game numbers come from data/combat-*.json (scripts/extract-combat.py); this file only does the arithmetic:
//
//   attack power   per element: base (fully upgraded) x (1 + scaling x stat curve), with the Nightfarer's level 15
//                  stats plus the relics' attribute changes
//   a hit          attack power x motion value (or the attack's own flat power, scaled the same way), times every
//                  relic multiplier that applies to that very attack: its element, weapon type, spell kind and school,
//                  and attack type (charged, initial, two-handed, guard counter, skill ...)
//   DPS            the damage of the whole attack (or chain) over the time until the next one can start; spells
//                  include their wind-up, which Dexterity (and "Improved Spell Casting Speed") shortens
//
// Damage is before enemy defenses, with every hit landing. Level 15, weapons at their highest upgrade.
import { effectValue } from "./effect-values.js";

export const ELEMENT_NAMES = ["Physical", "Magic", "Fire", "Lightning", "Holy"];
export const STATUS_NAMES = ["Poison", "Scarlet rot", "Blood loss", "Frostbite", "Sleep", "Madness"];
export const WEAPON_TYPES = {
  1: "Dagger", 3: "Straight sword", 5: "Greatsword", 7: "Colossal sword", 9: "Curved sword", 11: "Curved greatsword", 13: "Katana",
  14: "Twinblade", 15: "Thrusting sword", 16: "Heavy thrusting sword", 17: "Axe", 19: "Greataxe", 21: "Hammer", 23: "Great hammer",
  24: "Flail", 25: "Spear", 28: "Great spear", 29: "Halberd", 31: "Reaper", 35: "Fist", 37: "Claw", 39: "Whip", 41: "Colossal weapon",
  50: "Bow", 51: "Bow", 53: "Greatbow", 55: "Crossbow", 56: "Ballista", 57: "Staff", 61: "Sacred seal", 65: "Small shield",
  67: "Medium shield", 69: "Greatshield", 87: "Torch", 90: "Hand-to-hand", 91: "Perfume bottle", 92: "Thrusting shield", 93: "Beast claw",
  94: "Backhand blade", 95: "Light greatsword", 96: "Great katana",
};
const KINDS = { weapon: "Weapon", skill: "Skill", sorcery: "Sorcery", incantation: "Incantation", charSkill: "Character skill", ult: "Ultimate Art", crit: "Critical hit" };
// Kinds of attack made with a weapon in hand, whose rows are per weapon
export const WEAPON_KINDS = new Set(["weapon", "skill", "charSkill", "ult", "crit"]);
export { KINDS as ATTACK_KINDS };
const CAST = { tap: "", charged: " (charged)", held: " (held)" };
const STAFF = 57, SEAL = 61;

// Attacks that need a set-up each time (a block, a jump, a run): their damage is real, a rate per second isn't
// Ultimate Arts (a gauge filled by fighting), critical hits (a stagger or a back to hit) and skills that have no cooldown (a stance,
// a resource) are the same: damage per use, no rate
export const NO_RATE = new Set(["gc", "gcb", "run", "jump", "jump2", "jumpb", "stance", "ult", "crit", "backstab", "cskillx"]);
// Restage (Duchess): replays the damage enemies took in the last seconds, at this share. The game does it in code; the share
// (her relic "Improved Character Skill Attack Power" makes it 0.6) is in the data, the base and the window are players' figures.
export const RESTAGE_RATE = 0.5;
export const RESTAGE_WINDOW = 2;
const CRIT_KEYS = new Set(["crit", "backstab"]);
// Skills that only strike after absorbing a spell
const NEEDS_SPELL = new Set(["Golden Retaliation", "Carian Retaliation", "Thops's Barrier"]);

const CHARGED = ["r2", "r2b"], JUMP = ["jump", "jump2", "jumpb"], COUNTER = ["gc", "gcb"];
export const FIGHT = 60; // seconds of "over a fight"
export const WINDOW = 10; // seconds DPS is measured over: what the stamina and FP bars allow in that time
// Stamina recovered per second at rest. The game's base speed isn't in the tables this reads; this is Elden Ring's (same engine),
// and relics add to it (Improved Stamina Recovery +4, +6, +8)
export const STAMINA_REGEN = 45;

/**
 * What an attack can be measured by. value(row): 0 when it has none; `rate` measures leave out attacks that can't be repeated;
 * `trait` is the goal (categories.js) that asks for it.
 */
export const METRICS = {
  dps: { name: "DPS", unit: "DPS", trait: "attack", title: `Damage per second over ${WINDOW} seconds of repeating the attack or chain, from full stamina and FP: out of stamina, you wait for it; out of FP, it stops`, rate: true, value: (r) => r.dps },
  sustained: { name: "DPS over a fight", unit: "DPS over a fight", trait: "sustained", title: `The same over ${FIGHT} seconds on one FP bar: spells and skills stop when it is empty`, rate: true, value: (r) => r.sustained },
  burst: { name: "Full combo", unit: "per combo", trait: "burst", title: "Damage of one whole attack or chain", value: (r) => r.damage },
  perFp: { name: "Damage per FP", unit: "per FP", trait: "perFp", title: "Damage for each FP spent", value: (r) => (r.fp > 0 ? r.damage / r.fp : 0) },
  best: { name: "Biggest hit", unit: "per hit", trait: "strike", title: "The single strongest hit", value: (r) => r.best },
  poise: { name: "Stagger", unit: "stagger/s", trait: "stance", title: "Poise (stance) damage per second", rate: true, value: (r) => r.poise / r.time },
  guard: { name: "Blocking", unit: "guard boost", trait: "guard", title: "Stamina kept when blocking, then physical damage blocked", value: (r) => r.guard },
};
/** Attack keys a one-hit trait is about. */
export const HIT_KEYS = { charged: CHARGED, jump: JUMP, guardCounter: COUNTER };

// ---------------------------------------------------------------------------
// Attack power
// ---------------------------------------------------------------------------
function curve(data, id, stat) {
  const c = data.curves[id];
  if (!c) return 0;
  const [at, grow, exp] = c;
  const x = Math.min(Math.max(stat, at[0]), at[4]);
  for (let i = 1; i < 5; i++) {
    if (x > at[i] && i < 4) continue;
    const span = at[i] - at[i - 1];
    let t = span > 0 ? (x - at[i - 1]) / span : 1;
    const e = exp[i - 1];
    t = e > 0 ? t ** e : 1 - (1 - t) ** -e;
    return (grow[i - 1] + (grow[i] - grow[i - 1]) * t) / 100;
  }
  return grow[4] / 100;
}

/**
 * Spell power of a catalyst: upgrade x (share + share x scaling). The scaling table's share (0.9) covers the base too: with
 * Wylder's level 1 Intelligence of 2 that gives the published 145 / 129 / 125 / 110 for the Carian Regal Scepter, Lusat's,
 * Meteorite and Carian Glintstone staves.
 */
function spellPower(data, weapon, stats) {
  const element = weapon.t === STAFF ? 1 : 3;
  const share = Math.max(...(data.scaling[weapon.ae]?.[element] ?? [1]).map((x) => (Array.isArray(x) ? x[0] : x))) || 1;
  return weapon.sp * (scaling(data, weapon, element, stats) - (1 - share));
}

/**
 * Which of Strength, Dexterity, Intelligence, Faith, Arcane a Nightfarer is good at: near their own best, counted either in
 * points or against the best Nightfarer at it (attributes run on different ranges).
 */
export function suitedStats(data, stats) {
  const own = stats.slice(3);
  const best = own.map((_, i) => Math.max(...Object.values(data.heroes).map((h) => h.s[i + 3])));
  const share = own.map((v, i) => v / best[i]);
  return own.map((v, i) => v >= 0.75 * Math.max(...own) || share[i] >= 0.75 * Math.max(...share));
}

/** 1 + scaling, for one element of a weapon (aec: the attack's own scaling table, when it has one). */
function scaling(data, weapon, element, stats, aec = weapon.ae) {
  const table = data.scaling[aec]?.[element];
  if (!table) return 1;
  let sum = 0;
  for (let s = 0; s < 5; s++) {
    const cell = table[s];
    if (!cell) continue;
    const share = Array.isArray(cell) ? cell[0] : cell;
    const correct = Array.isArray(cell) ? cell[1] : weapon.cr[s];
    sum += (correct / 100) * share * curve(data, weapon.ct[element], stats[s + 3]);
  }
  return 1 + sum;
}

// ---------------------------------------------------------------------------
// Relic modifiers
// ---------------------------------------------------------------------------
/**
 * Modifiers of a set of relics. `effects` is [{ id, effect }]: the raw effect id on the relic and the app's effect.
 * An effect that doesn't stack counts once. `situational` (0-1) is how much of a conditional boost counts.
 */
export function collectModifiers(gd, data, effects, nightfarer, situational) {
  const mods = [];
  const seen = new Set();
  for (const { id, effect } of effects) {
    if (effect.nightfarer !== undefined && effect.nightfarer !== nightfarer) continue;
    if (!effect.stacks) {
      if (seen.has(effect.key)) continue;
      seen.add(effect.key);
    }
    const own = data.effects[id] ?? [];
    const sheet = own.some((m) => m.r !== undefined) ? null : sheetBoost(effect);
    for (const found of sheet ? [...own, sheet] : own) {
      // A buff that grows a step per kill counts at the kills a run typically has by level 15: progress, like the level
      // itself, not a situation in a fight
      const kills = found.per && perKill(effect);
      const m = kills ? { ...found, r: found.per[Math.min(kills.count, found.per.length) - 1], if: `with ${kills.count} ${kills.what} defeated (a typical run)` } : found;
      const onHit = m.sh !== undefined && m.r === undefined; // stamina back on landing a hit: DPS lands them
      const earned = m.acc || (m.on && m.r !== undefined) || ALWAYS_UP.test(effect.name); // earned by the attack's own hits (see attackRows), or kept up all fight
      const conditional = !kills && !onHit && !earned && (Boolean(m.if) || Boolean(effectValue(effect)?.cond && !m.s && !m.st));
      const amount = conditional ? situational : 1;
      const ail = ailments(effect.name);
      if (amount > 0 || (conditional && ail?.some((i) => DOT_AILMENTS.includes(i)))) mods.push({ ...m, amount, conditional, name: effect.name, why: m.if, ail });
    }
  }
  return mods;
}

/**
 * Damage per second over `seconds` of repeating an attack from full stamina and FP: { dps, uses, limit }. Each use costs
 * its stamina up front (none comes back during the attack itself, as in the game) and gives `back` stamina for its hits;
 * short of stamina for the next one, you wait while it recovers. Out of FP, the attack stops. A use cut off by the end
 * of the time counts in part. limit: "stamina" or "FP" when that is what held it back, else null.
 */
export function overTime(row, seconds, stamina, fpBar, back = 0) {
  if (!(row.time > 0) || !(row.damage > 0)) return { dps: 0, uses: 0, limit: null };
  const cost = Math.min(row.stamina ?? 0, stamina.bar);
  let t = 0, st = stamina.bar, fp = fpBar, dealt = 0, uses = 0, waited = 0, limit = null;
  while (t < seconds && uses < 10000) {
    if (row.fp > 0 && fp + 1e-9 < row.fp) { limit = "FP"; break; }
    if (st + 1e-9 < cost) {
      if (!(stamina.regen > 0)) { limit = "stamina"; break; }
      const wait = (cost - st) / stamina.regen;
      t += wait;
      waited += wait;
      st = cost;
      if (t >= seconds) break;
    }
    dealt += row.damage * Math.min(1, (seconds - t) / row.time);
    st = Math.min(stamina.bar, st - cost + back);
    fp -= row.fp;
    t += row.time;
    uses++;
  }
  if (!limit && waited > 0) limit = "stamina";
  return { dps: dealt / seconds, uses, limit };
}

// "Successive attacks ..." (combat data acc). Points each hit adds, as the game counts them: light attacks 8, heavy 10,
// charged heavies and guard counters 14; weapons that are all about light attacks get 6 for those and nothing for the rest.
// Skills and spells: not known, so none.
const LIGHT_ONLY = new Set([1, 35, 37, 61, 65, 87, 90, 91, 93, 94]);
const HEAVY = new Set(["r2u", "r2ub", "jump2", "jumpb"]);
const BIG = new Set(["r2", "r2b", "gc", "gcb"]);
export function pointsPerHit(row) {
  if (row.kind !== "weapon") return 0;
  const light = !HEAVY.has(row.key) && !BIG.has(row.key);
  if (LIGHT_ONLY.has(row.type)) return light ? 6 : 0;
  return light ? 8 : HEAVY.has(row.key) ? 10 : 14;
}

/**
 * What a hit-counting buff really gives an attack repeated for `seconds`, as the average rate over its hits. `acc`:
 * [[points, rate, seconds it lasts, seconds per point lost]], one counter each. Hits are spread evenly over each use, with
 * the waits for stamina between uses (as overTime); each hit adds its points to every counter, which first loses one for
 * every `decay` seconds since its last gain; past its threshold, that tier's buff lasts from then on. A hit is dealt with
 * the buffs already up.
 */
export function successiveRate(acc, row, hits, seconds, stamina, back = 0) {
  const pts = pointsPerHit(row);
  if (!pts || !(hits > 0) || !(row.time > 0)) return 1;
  const counters = acc.map(() => ({ v: 0, at: 0 }));
  const until = acc.map(() => -1);
  const cost = Math.min(row.stamina ?? 0, stamina.bar);
  const gap = row.time / hits;
  let t = 0, st = stamina.bar, sum = 0, n = 0;
  while (t < seconds && n < 20000) {
    if (st + 1e-9 < cost) {
      if (!(stamina.regen > 0)) break;
      t += (cost - st) / stamina.regen;
      st = cost;
    }
    for (let j = 0; j < hits; j++) {
      const at = t + gap * (j + 0.5);
      if (at >= seconds) break;
      let rate = 1;
      acc.forEach(([, r], k) => { if (until[k] >= at) rate = Math.max(rate, r); });
      sum += rate;
      n++;
      acc.forEach(([need, , last, decay], k) => {
        const c = counters[k];
        if (decay > 0) c.v = Math.max(0, c.v - Math.floor((at - c.at) / decay));
        c.v += pts;
        c.at = at;
        if (c.v >= need && last > 0) until[k] = at + last;
      });
    }
    st = Math.min(stamina.bar, st - cost + back);
    t += row.time;
  }
  return n ? sum / n : 1;
}

// Boosts that need a set-up kept up the whole fight without effort: counted in full, not as situations
const ALWAYS_UP = /physical attacks boosted while assist effect from incantation is active/i; // a buff incantation, cast before the fight

/** Kills a run typically has by level 15, for buffs that grow with each one (combat data `per`: the rate after 1, 2 ... kills). */
export const PER_KILL = [
  { re: /night invader/i, count: 3, what: "Night Invaders" },
  { re: /evergaol/i, count: 2, what: "evergaol prisoners" },
];
const perKill = (effect) => PER_KILL.find((k) => k.re.test(effect.name)) ?? null;

/**
 * Boosts the game triggers from its scripts (after an Ultimate Art, on swapping weapons ...) can't be read from its
 * tables, so those use the community sheet's number, as situational boosts. Not for boosts to one narrow kind of attack.
 */
function sheetBoost(effect) {
  const v = effectValue(effect);
  if (!v?.cond || !(v.dmg > 0) || /throwing|gravity stone|perfum|critical|character skill attack|thrusting counter|initial standard|allies/i.test(effect.name)) return null;
  const only = /^physical attack|physical attacks boosted/i.test(effect.name.replace(/^\[[^\]]+\] /, ""));
  return { r: only ? [1 + v.dmg, 1, 1, 1, 1] : 1 + v.dmg, so: 1, in: 1, if: "when triggered" };
}

/** Ailments a boost needs on (or around) the enemy, as STATUS_NAMES indexes: "... facing poison-afflicted enemy", "Sleep in Vicinity ...". */
function ailments(name) {
  if (!/afflicted|in vicinity/i.test(name)) return null;
  return [/poison/i, /\brot\b/i, /blood loss/i, /frost/i, /sleep/i, /madness/i].flatMap((re, i) => (re.test(name) ? [i] : []));
}

// Thrown items' categories. Some weapons MMV brings over from Elden Ring's expansion still carry that game's numbers, where
// 120 means two-handed; here it means throwing knives. Whether the game then boosts them is untested, so it isn't counted.
const ITEM_SUBS = new Set([108, 109, 120, 121]);
const MELEE = 130; // "melee attacks": the game sets it on weapon hits itself, the attack tables don't list it

// Throwables, as stand-in attacks of 100 damage: what relics do to them is known, their base damage isn't read
export const ITEMS = [
  { id: "pot:fire", set: "pot", name: "Fire pots", sub: 108, element: 2 }, { id: "pot:lightning", set: "pot", name: "Lightning pots", sub: 108, element: 3 },
  { id: "pot:magic", set: "pot", name: "Magic pots", sub: 108, element: 1 }, { id: "pot:holy", set: "pot", name: "Holy water pots", sub: 108, element: 4 },
  { id: "knife", set: "knife", name: "Throwing knives", sub: 120, element: 0 }, { id: "stone", set: "stone", name: "Glintstone & gravity stones", sub: 121, element: 1 },
  { id: "perfume", set: "perfume", name: "Perfumes", sub: 109, element: 2 },
];

/** Does this modifier change this attack? */
function applies(m, a) {
  // 3+ of another weapon type is not a set-up for this attack, and an ailment nobody inflicts isn't there (unless
  // situational boosts are counted in full, which takes every condition as met)
  if (m.wt && m.wt !== a.type) return false;
  if (m.ail?.length && m.amount < 1 && !m.ail.some((i) => a.ails.includes(i))) return false;
  if (m.crit) return Boolean(a.crit); // "Improved Critical Hits": ripostes and backstabs only
  if (m.s && !m.s.some((x) => a.subs.includes(x) && !(a.kind === "weapon" && ITEM_SUBS.has(x)))) return false;
  if (m.t && m.t !== a.type) return false;
  if (a.kind === "item") return Boolean(m.s) || !m.w; // their own boosts, and those for any attack
  if (a.kind === "sorcery") return Boolean(m.so);
  if (a.kind === "incantation") return Boolean(m.in);
  return m.w !== 3 && m.w !== 2; // 3: spells only, 2: left hand only
}

const rateOf = (m, element) => (m.r === undefined ? 1 : Array.isArray(m.r) ? m.r[element] : m.r);

/** Attributes and vitals that need 3+ of a weapon type held count only when every condition is taken as met. */
const holds = (m) => !m.wt || m.amount >= 1;

/** The level 15 stats with the relics' attribute changes. */
export function statsWith(data, nightfarer, mods) {
  const stats = [...(data.heroes[nightfarer]?.s ?? [])];
  for (const m of mods) if (m.st && holds(m)) m.st.forEach((v, i) => { stats[i] += v * m.amount; });
  return stats.map((v) => Math.min(99, Math.max(1, v)));
}

// ---------------------------------------------------------------------------
// Ailments on a boss
// ---------------------------------------------------------------------------
const ailmentWord = (k) => STATUS_NAMES[k].toLowerCase();
const IMMUNE = 999; // the game's resistance for "can't be inflicted"
const DOT_AILMENTS = [0, 1]; // poison and scarlet rot: they last, deal damage while they do, and "facing ... afflicted" boosts last with them

/** Bosses ailments are measured on, by name: [{ id, n, hp, r, g }]. */
export function enemyList(data) {
  return Object.entries(data.enemies?.list ?? {}).map(([id, e]) => ({ id, ...e }));
}
/** The boss chosen for `data` (data.enemy, a row id), else Fulghor: no resistance above the usual 154. */
export function enemyOf(data) {
  const list = data.enemies?.list;
  if (!list) return null;
  const id = data.enemy && list[data.enemy] ? data.enemy : Object.keys(list).find((k) => /^Fulghor/.test(list[k].n)) ?? Object.keys(list)[0];
  return { id, ...list[id] };
}

/**
 * What `perSecond` buildup of ailment `k` does to `enemy` over `seconds`: { procs, first (seconds to the first), uptime (share
 * of the time it is on), dot (damage it deals) }. Buildup wears off at the game's rate; while the ailment is on, no more builds
 * up; after each proc the resistance grows by the boss's table (base x rate + points), and at 999 it can't be inflicted again.
 * `dot`: [% of max HP, flat HP, every N seconds, lasting N seconds] (poison, rot), else nothing is dealt and nothing lasts.
 */
export function afflict(data, enemy, k, perSecond, dot, seconds = FIGHT) {
  const none = { procs: 0, first: null, uptime: 0, dot: 0 };
  const base = enemy?.r?.[k];
  const net = perSecond - (data.enemies?.decay?.[k] ?? 0);
  if (!(base < IMMUNE) || !(net > 0)) return none;
  const [points, rates] = data.enemies.growth?.[enemy.g[k]] ?? [[], []];
  const lasts = dot?.[3] ?? 0;
  let t = 0, procs = 0, up = 0, dealt = 0, first = null;
  while (procs < 50) {
    const i = Math.min(procs, 5) - 1;
    const resist = i < 0 ? base : base * (rates[i] ?? 1) + (points[i] ?? 0);
    if (resist >= IMMUNE) break;
    t += resist / net;
    if (t >= seconds) break;
    first ??= t;
    procs++;
    const on = Math.min(lasts, seconds - t);
    up += on;
    if (dot) dealt += Math.floor(on / dot[2]) * ((dot[0] / 100) * enemy.hp + dot[1]);
    t += lasts;
  }
  return { procs, first, uptime: up / seconds, dot: dealt };
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------
/**
 * Every attack, in no particular order: { rows: [{ name, move, kind, type, time, hits, damage, dps, best, poise,
 * elements, fp, buildup, status, guard, boosts }], stats, mods }. With `only` (a row's id), just that row, with its
 * hits listed one by one.
 */
export function attackRows(gd, data, nightfarer, effects, situational = 0.5, only = null) {
  const mods = collectModifiers(gd, data, effects, nightfarer, situational);
  const stats = statsWith(data, nightfarer, mods);
  const flat = mods.filter((m) => m.f);
  const fpRate = [0, 1, 2].map((i) => mods.reduce((x, m) => x * (m.fp ? 1 + (m.fp[i] - 1) * m.amount : 1), 1));
  const buildups = mods.filter((m) => m.sb);
  const hero = data.heroes[nightfarer]?.n;
  const good = suitedStats(data, stats);
  // With `only`, skip every weapon but the one in question (and, for spells, the catalysts)
  const [onlyKind, onlyId] = only ? only.split(":") : [];
  const arts = [...new Set(effects.map((e) => data.startArts?.[e.id]).filter(Boolean))];
  const rows = [];
  const cache = new Map(); // weapons share few modifier sets, so remember multipliers per attack signature
  const counted = mods.filter((m) => m.acc);
  const earnedOnHit = mods.filter((m) => m.on && m.r !== undefined);
  const reprises = mods.filter((m) => m.kr > 0);
  const moves = data.heroMoves?.[nightfarer] ?? {};
  const cooldown = (moves.skill?.cd ?? 0) * mods.reduce((x, m) => x * (m.cd ? 1 + (m.cd - 1) * m.amount : 1), 1);
  const restage = hero === "Duchess" ? Math.max(RESTAGE_RATE, ...mods.filter((m) => m.ks > 0).map((m) => m.ks)) : 0;
  const multipliers = (a) => {
    const key = `${a.kind}|${a.type}|${a.subs.join()}|${a.ails.join()}|${a.crit ? 1 : 0}`;
    let v = cache.get(key);
    if (!v) {
      const rates = [1, 1, 1, 1, 1];
      let poise = 1;
      const boosts = [];
      for (const m of mods) {
        if ((m.r === undefined && m.p === undefined) || m.acc || (m.on && m.r !== undefined) || !(m.amount > 0) || !applies(m, a)) continue; // earned by hits: see finish
        for (let e = 0; e < 5; e++) rates[e] *= 1 + (rateOf(m, e) - 1) * m.amount;
        if (m.p) poise *= 1 + (m.p - 1) * m.amount;
        boosts.push(m);
      }
      cache.set(key, (v = { rates, poise, boosts }));
    }
    return v;
  };
  const bars = vitalsFrom(data, stats, mods);
  const fpBar = bars.fp;
  const stamina = {
    bar: bars.stamina,
    regen: STAMINA_REGEN + mods.reduce((x, m) => x + (m.rg && !m.conditional ? m.rg : 0), 0),
    rate: mods.reduce((x, m) => x * (m.cs ? 1 + (m.cs - 1) * m.amount : 1), 1),
    // Stamina back on landing hits: once per hit, but not again while the last one lasts
    back: (time, landed) => mods.reduce((x, m) => x + (m.sh ? m.sh * m.amount * Math.min(landed, m.shd ? Math.max(1, Math.floor(time / m.shd)) : landed) : 0), 0),
  };
  const relicAils = buildups.flatMap((m) => Object.keys(m.sb).map(Number));
  const enemy = situational < 1 ? enemyOf(data) : null; // in full, every situation counts as met anyway
  // A weapon's buildup grows with Arcane where the game scales it: its Arcane scaling on the ailment's curve
  const statusOf = (w) => Object.fromEntries(Object.entries(w.st ?? {}).map(([k, v]) => [k, w.sg?.[k] ? v * (1 + (w.cr[4] / 100) * curve(data, w.sg[k], stats[7])) : v]));
  const finish = (row, hits, context) => {
    context.ails = [...Object.keys(context.status ?? {}).map(Number), ...relicAils];
    row.elements = [0, 0, 0, 0, 0];
    row.damage = row.best = row.poise = 0;
    const boosts = new Map();
    if (only) row.hits = [];
    for (const h of hits) {
      const n = h.n ?? 1;
      const subs = [...new Set([...(h.s ?? []), ...(context.subs ?? []), ...(context.melee && h.m !== undefined ? [MELEE] : [])])];
      const mul = multipliers({ kind: context.kind, type: context.type, subs, ails: context.ails, crit: context.crit });
      let one = 0;
      const elements = [0, 0, 0, 0, 0];
      for (let e = 0; e < 5; e++) {
        const power = context.power(h, e) * mul.rates[e];
        one += power;
        elements[e] = power;
        row.elements[e] += power * n;
      }
      if (only) {
        row.hits.push({ n, damage: one, elements, subs, mv: h.m, flat: h.f, poise: ((h.pf ?? 0) + (h.pm ?? 0) * context.poise) * mul.poise,
          rate: mul.rates.reduce((x, r, e) => x + r * elements[e], 0) / (one || 1) });
      }
      row.damage += one * n;
      row.best = Math.max(row.best, one);
      row.poise += ((h.pf ?? 0) + (h.pm ?? 0) * context.poise) * n * mul.poise;
      for (const m of mul.boosts) if (m.r === undefined || row.elements.some((x, e) => x > 0 && rateOf(m, e) !== 1)) boosts.set(m, (boosts.get(m) ?? 0) + 1);
    }
    row.stamina = (row.sc ?? 0) * stamina.rate;
    const landed = hits.reduce((x, h) => x + (h.n ?? 1), 0);
    const back = stamina.back(row.time, landed);
    // Boosts built up by landing hits, as far as this attack really builds them up over the 10 seconds
    for (const m of counted) {
      if (context.crit || !applies(m, { kind: context.kind, type: context.type, subs: context.melee ? [MELEE] : [], ails: context.ails })) continue;
      const f = successiveRate(m.acc, row, landed, WINDOW, stamina, back);
      if (f <= 1.0005) continue;
      row.damage *= f;
      row.elements = row.elements.map((x) => x * f);
      boosts.set({ ...m, r: f, why: `built up by its own hits: ${((f - 1) * 100).toFixed(1)}% on average over ${WINDOW}s` }, 1);
    }
    // Boosts a kind of hit gives for a while (a chain's final blow: +16% for 20s): an attack that lands one each time it is
    // repeated, well within that, keeps it up; one that never does, doesn't get it
    for (const m of earnedOnHit) {
      const [kinds, lasts] = m.on;
      if (!(lasts > row.time) || !hits.some((h) => h.s?.some((x) => kinds.includes(x)))) continue;
      if (!applies(m, { kind: context.kind, type: context.type, subs: context.melee ? [MELEE] : [], ails: context.ails })) continue;
      row.damage *= rateOf(m, 0);
      row.elements = row.elements.map((x, e) => x * rateOf(m, e));
      boosts.set({ ...m, why: `kept up by this attack's own ${SUB_NAMES[kinds[0]] ?? "hits"}` }, 1);
    }
    // "[Duchess] Dagger chain attack reprises event": a dagger chain's last blow replays what the chain dealt in the last seconds
    if (context.kind === "weapon" && !context.crit && row.type === 1 && (row.key === "r1" || row.key === "r1b") && row.swings > 1) {
      for (const m of reprises) {
        const f = 1 + m.kr * m.amount * Math.min(1, RESTAGE_WINDOW / row.time);
        row.damage *= f;
        row.elements = row.elements.map((x) => x * f);
        boosts.set({ ...m, r: f, why: `its last blow replays ${Math.round(m.kr * 100)}% of the chain's last ${RESTAGE_WINDOW}s (window assumed)` }, 1);
      }
    }
    // Ailments: the weapon's own buildup and "Attacks inflict ..." relics
    row.buildup = 0;
    const dots = {};
    if (context.status) {
      const totals = {};
      for (const h of hits) {
        if (h.m === undefined && context.kind !== "weapon") continue;
        const share = (h.st ?? 1) * (h.n ?? 1);
        for (const [k, v] of Object.entries(context.status)) totals[k] = (totals[k] ?? 0) + v * share;
        for (const m of buildups) for (const [k, v] of Object.entries(m.sb)) totals[k] = (totals[k] ?? 0) + v * share * m.amount;
      }
      row.builds = totals;
      for (const [k, v] of Object.entries(totals)) if (v > row.buildup) { row.buildup = v; row.status = Number(k); }
      for (const m of buildups) for (const [k, d] of Object.entries(m.sd ?? {})) dots[k] = d;
      Object.assign(dots, context.dots);
    }
    // Poison and rot on the chosen boss, over a fight of repeating this attack: how long they are on decides how much the
    // boosts for "facing poisoned / rotting enemies" count (instead of the situational share), and they deal their damage
    let dot = 0;
    if (enemy && row.buildup > 0) {
      const uses = overTime(row, FIGHT, stamina, fpBar, back).uses;
      const on = {};
      for (const k of DOT_AILMENTS) {
        if (!(row.builds[k] > 0)) continue;
        const a = afflict(data, enemy, k, (row.builds[k] * uses) / FIGHT, dots[k]);
        on[k] = a.uptime;
        dot += a.dot;
        if (k === row.status || !row.ailment) row.ailment = { status: k, enemy: enemy.n, ...a };
      }
      for (const m of [...boosts.keys()]) {
        if (!m.conditional || !(m.amount < 1) || !m.ail?.some((k) => k in on)) continue;
        boosts.delete(m);
      }
      for (const m of mods) {
        if (!m.conditional || !(m.amount < 1) || !m.ail?.some((k) => k in on) || m.r === undefined) continue;
        if (!applies({ ...m, amount: 1 }, { kind: context.kind, type: context.type, subs: context.melee ? [MELEE] : [], ails: context.ails })) continue;
        const u = Math.max(...m.ail.map((k) => on[k] ?? 0));
        row.elements = row.elements.map((x, e) => x * (1 + (rateOf(m, e) - 1) * u) / (1 + (rateOf(m, e) - 1) * m.amount));
        row.damage = row.elements.reduce((x, y) => x + y, 0);
        if (u > 0) boosts.set({ ...m, amount: u, why: `${enemy.n}: ${ailmentWord(m.ail.find((k) => k in on))} on ${Math.round(u * 100)}% of a ${FIGHT}s fight` }, 1);
      }
    }
    row.boosts = [...boosts.keys()];
    row.rate = row.damage / row.time; // with no stamina or FP limit
    const ten = overTime(row, WINDOW, stamina, fpBar, back);
    row.dps = ten.dps + dot / FIGHT;
    row.uses = ten.uses;
    row.limit = ten.limit;
    row.sustained = overTime(row, FIGHT, stamina, fpBar, back).dps + dot / FIGHT;
    row.dot = dot / FIGHT;
    rows.push(row);
  };

  // Share of the casting wind-up that Dexterity skips: none at 10, all that can be at 70
  const quick = Math.min(1, Math.max(0, (stats[4] + mods.reduce((x, m) => x + (m.dx ?? 0) * m.amount, 0) - 10) / 60));
  let staff = null, seal = null;
  for (const w of data.weapons) {
    if (w.h && w.h !== hero) continue;
    if (only && (onlyKind === "s" ? w.sp === undefined : w.id !== Number(onlyId))) continue;
    const scale = w.ar.map((_, e) => scaling(data, w, e, stats));
    const ar = w.ar.map((base, e) => base * scale[e] + (w.aa?.[e] ?? 0));
    for (const m of flat) m.f.forEach((v, e) => { ar[e] = Math.max(0, ar[e] + v * m.amount); });
    if (w.sp !== undefined) {
      const buff = spellPower(data, w, stats);
      if (w.t === STAFF && (!staff || buff > staff.buff)) staff = { w, buff };
      if (w.t === SEAL && (!seal || buff > seal.buff)) seal = { w, buff };
    }
    const power = (h, e) => {
      const weapon = h.m === undefined ? 0 : ar[e] * (Array.isArray(h.m) ? h.m[e] : h.m);
      const own = h.f?.[e] ? h.f[e] * w.b * (h.a ? scaling(data, w, e, stats, h.a) : scale[e]) : 0;
      return weapon + own;
    };
    // A weapon suits whoever is good at most of what it scales with, and whoever starts with it
    const total = w.cr.reduce((x, y) => x + y, 0);
    const suited = Boolean(w.h) || total <= 0 || w.cr.reduce((x, y, i) => x + (good[i] ? y : 0), 0) >= total * 0.6;
    const base = { name: w.n, type: w.t, suited, rarity: w.r, weapon: w, ar: ar.reduce((x, y) => x + y, 0), arBy: ar };
    const status = statusOf(w);
    const restageId = `c:${w.id}:skill`;
    const kitIds = [`w:${w.id}:kit`, `w:${w.id}:kitskill`];
    const whole = !only || only === restageId || kitIds.includes(only); // needs every attack of this weapon
    const forRestage = restage > 0 && whole;
    const first = rows.length;
    for (const move of data.movesets[w.mv] ?? []) {
      const id = `w:${w.id}:${move.k}`;
      if (only && id !== only && !whole) continue;
      const crit = CRIT_KEYS.has(move.k);
      // A critical hit is the weapon's own critical animation, times its critical multiplier
      finish({ ...base, id, icon: w.ic, kind: crit ? "crit" : "weapon", move: w.aa ? "Shots" : data.moves[move.k] ?? move.k, key: move.k, time: move.t, swings: move.n ?? 1, fp: 0, sc: (move.sc ?? 0) * (w.sr ?? 1) }, move.h,
        { kind: "weapon", type: w.t, power: crit ? (h, e) => power(h, e) * (w.cm ?? 1) : power, poise: w.p, status, dots: w.sd ?? {}, melee: !w.aa, crit });
    }
    // The Nightfarer's character skill and Ultimate Art, made with this weapon: motion values on its attack power ("ab": the
    // whole attack power, dealt as the hit's own elements)
    const heroPower = (h, e) => (h.ab ? ar.reduce((x, y) => x + y, 0) * h.m[e] : power(h, e));
    const sk = w.aa || w.sp !== undefined ? null : moves.skill; // not with a bow's ammunition or a catalyst's spells
    if (sk?.h && whole) {
      finish({ ...base, id: restageId, icon: w.ic, kind: "charSkill", move: sk.n, key: cooldown > 0 ? "cskill" : "cskillx", time: Math.max(sk.t, cooldown), cooldown, swings: 1, fp: 0, sc: sk.sc ?? 0 }, sk.h,
        { kind: "weapon", type: w.t, power: heroPower, poise: w.p });
    }
    const ult = sk === null ? null : moves.ult;
    if (ult?.h && (!only || only === `u:${w.id}:ult`)) {
      finish({ ...base, id: `u:${w.id}:ult`, icon: w.ic, kind: "ult", move: ult.n, key: "ult", time: ult.t, swings: 1, fp: 0, sc: 0 }, ult.h,
        { kind: "weapon", type: w.t, power: heroPower, poise: w.p });
    }
    // A starting armament also has the skill a relic puts on it
    const given = w.va === undefined ? [] : arts.map((a) => data.skills[`${a}/${w.va}`]);
    for (const skill of new Set([data.skills[w.sk], ...given])) {
      const id = `k:${w.id}:${skill?.n}`;
      if (!skill || NEEDS_SPELL.has(skill.n) || (only && id !== only && !whole)) continue;
      finish({ ...base, id, icon: skill.ic, art: skill.art, kind: "skill", move: skill.n, key: skill.stance ? "stance" : "skill", time: skill.t, swings: 1, fp: skill.fp * fpRate[2], sc: (skill.sc ?? 0) * (w.sr ?? 1) }, skill.h,
        { kind: "weapon", type: w.t, power, poise: w.p, status, dots: w.sd ?? {}, melee: !w.aa });
    }
    // Restage: replays what enemies took in the last seconds, once per cooldown; used right after this weapon's best burst in that
    // window (one big hit, or as much of a chain as fits)
    if (forRestage && sk && !sk.h) {
      const burst = (r) => Math.max(r.best, r.dps * RESTAGE_WINDOW); // at its 10 s pace (stamina and FP included), or its biggest hit
      const mine = rows.slice(first).filter((r) => (r.kind === "weapon" || r.kind === "skill") && !NO_RATE.has(r.key) && r.damage > 0);
      const src = mine.reduce((x, r) => (!x || burst(r) > burst(x) ? r : x), null);
      if (src && cooldown > 0) {
        const damage = restage * burst(src);
        const f = damage / src.damage;
        rows.push({ ...base, id: restageId, icon: w.ic, kind: "charSkill", move: `${sk.n} (${src.kind === "skill" ? src.move : src.move})`, key: "cskill", time: cooldown, cooldown, swings: 1, fp: 0, stamina: 0,
          damage, best: damage, rate: damage / cooldown, dps: damage / cooldown, sustained: damage / cooldown, uses: WINDOW / cooldown, limit: null, poise: 0, buildup: 0, dot: 0,
          elements: src.elements.map((x) => x * f), boosts: src.boosts, hits: [], restage: { rate: restage, window: RESTAGE_WINDOW, of: src.id, move: src.move, burst: burst(src) } });
      }
    }
    // The weapon as a whole: the best 10 s DPS of all its attacks (moves and its own skill; stamina waited for, FP running out),
    // with the character skill on its cooldown in between (Restage replaying that attack's best 2 seconds). "kitskill": the same,
    // playing its skill (a relic-given one too).
    if (whole && w.sp === undefined) {
      const mine = rows.slice(first);
      const cs = mine.find((r) => r.kind === "charSkill" && r.key === "cskill" && r.cooldown > 0);
      const kitOf = (key, main) => {
        const lost = cs && !cs.restage ? Math.min(1, (moves.skill?.t ?? 0) / cs.cooldown) : 0; // the skill's own animation time
        // Restage replays what is being played: this attack's best 2 seconds
        const add = !cs ? 0 : cs.restage ? (restage * Math.max(main.best, main.dps * RESTAGE_WINDOW)) / cs.cooldown : cs.damage / cs.cooldown;
        const dps = main.dps * (1 - lost) + add, sustained = main.sustained * (1 - lost) + add;
        const f = (main.dps * (1 - lost)) / (main.dps || 1);
        const elements = main.elements.map((x, e) => (x / (main.damage || 1)) * main.dps * (1 - lost) * WINDOW + (cs ? (cs.elements[e] / (cs.damage || 1)) * add * WINDOW : 0));
        return { ...base, id: `w:${w.id}:${key}`, icon: main.icon ?? w.ic, kind: "weapon", key, move: cs ? `${main.move} + ${cs.restage ? sk?.n ?? "skill" : cs.move}` : main.move, time: WINDOW, swings: main.swings,
          damage: dps * WINDOW, best: Math.max(main.best, cs?.best ?? 0), rate: main.rate * (1 - lost) + add, dps, sustained, uses: main.uses, limit: main.limit, poise: main.poise * f, fp: main.fp, stamina: main.stamina,
          buildup: main.buildup, builds: main.builds, status: main.status, ailment: main.ailment, dot: main.dot, elements, hits: [],
          boosts: [...new Set([...(main.boosts ?? []), ...(cs?.boosts ?? [])])], parts: { main: { id: main.id, move: main.move, kind: main.kind, art: main.art, dps: main.dps }, ...(cs && { cs: { id: cs.id, move: cs.restage ? sk?.n ?? cs.move : cs.move, dps: add, every: cs.cooldown } }) } };
      };
      const repeatable = mine.filter((r) => (r.kind === "weapon" || r.kind === "skill") && !NO_RATE.has(r.key) && r.dps > 0);
      const best = repeatable.reduce((x, r) => (!x || r.dps > x.dps ? r : x), null);
      const skills = repeatable.filter((r) => r.kind === "skill");
      const bestSkill = skills.reduce((x, r) => (!x || r.dps > x.dps ? r : x), null);
      if (best && (!only || only === kitIds[0])) rows.push(kitOf("kit", best));
      if (bestSkill && (!only || only === kitIds[1])) rows.push(kitOf("kitskill", bestSkill));
    }
    // Asked for one row that needed the others: just that one
    if (only && whole) {
      const keep = rows.slice(first).filter((r) => r.id === only);
      rows.length = first;
      rows.push(...keep);
    }
    if (w.g && (!only || only === `w:${w.id}:guard`)) {
      // Guard boost: how much of a blocked hit's stamina damage is kept; relics lower what is left
      const left = (1 - w.gb / 100) * mods.reduce((x, m) => x * (m.gs ? 1 + (m.gs - 1) * m.amount : 1), 1);
      rows.push({ ...base, id: `w:${w.id}:guard`, icon: w.ic, boost: 100 * (1 - left), kind: "weapon", move: "Guard", key: "guard", time: 1, swings: 0, damage: 0, dps: 0, best: 0, poise: 0, fp: 0, buildup: 0,
        elements: [0, 0, 0, 0, 0], boosts: mods.filter((m) => m.gs), guard: 100 * (1 - left) + w.g[0] / 1000, negation: w.g });
    }
  }
  for (const s of data.spells) {
    const catalyst = s.k === "sorcery" ? staff : seal;
    if (!catalyst) continue;
    for (const c of s.c) {
      const id = `s:${s.id}:${c.k}`;
      if (only && id !== only) continue;
      const windup = c.w ? c.w[0] + (c.w[1] - c.w[0]) * quick : 0;
      finish({ name: s.n, id, suited: good[s.k === "sorcery" ? 2 : 3], icon: s.ic, spell: s, power: catalyst.buff, windup, move: `${KINDS[s.k]}${CAST[c.k] ?? ""}`, key: c.k, kind: s.k, type: catalyst.w.t, weapon: catalyst.w, time: c.t + windup, swings: 1,
        fp: c.fp * fpRate[s.k === "sorcery" ? 0 : 1], sc: c.sc ?? 0 }, c.h,
      { kind: s.k, type: catalyst.w.t, subs: s.s, power: (h, e) => (h.f?.[e] ?? 0) * catalyst.buff, poise: 0 });
    }
  }
  for (const it of ITEMS) {
    const id = `i:${it.id}`;
    if (only && id !== only) continue;
    finish({ name: it.name, move: "Thrown", id, kind: "item", key: "item", item: it.set, suited: true, weapon: {}, time: 1, swings: 1, fp: 0 }, [{ s: [it.sub] }],
      { kind: "item", type: -1, power: (h, e) => (e === it.element ? 100 : 0), poise: 0 });
  }
  return { rows, stats, mods };
}

// Attack categories a boost can be limited to, as the game numbers them (spell schools are named by their relic effect)
const SUB_NAMES = {
  100: "charged attacks", 102: "jump attacks", 103: "guard counters", 104: "chain finishers", 105: "shots", 107: "roars and breath", 108: "throwing pots", 109: "perfuming arts", 110: "charged spells",
  111: "skills", 112: "skills", 113: "shots", 116: "roars and breath", 118: "shots", 119: "the first swing of a chain", 120: "throwing knives", 121: "glintstone and gravity stones", 130: "melee attacks", 124: "two-handed attacks", 125: "attacks with two weapons",
};
const schoolCache = new WeakMap();
/** Spell school names by number, from the relic effects that boost them ("Improved Giants' Flame Incantations"). */
export function schoolNames(gd, data) {
  let names = schoolCache.get(data);
  if (names) return names;
  schoolCache.set(data, (names = {}));
  for (const [id, mods] of Object.entries(data.effects)) {
    const m = /^Improved (.+?) (Sorcery|Sorceries|Incantations?)$/.exec(gd.effectFromId(Number(id))?.name ?? "");
    if (m) for (const x of mods) for (const s of x.s ?? []) if (s < 100) names[s] = m[1];
  }
  return names;
}

const percent = (x) => `${x >= 1 ? "+" : "−"}${Math.abs((x - 1) * 100).toFixed(1).replace(/\.0$/, "")}%`;
const STAT_NAMES = ["Vigor", "Mind", "Endurance", "Strength", "Dexterity", "Intelligence", "Faith", "Arcane"];

/** What one modifier does, in words: { gives: "+12% damage", to: "Giants' Flame incantations", when: "at certain HP" }. */
export function describeModifier(gd, data, m) {
  const gives = [];
  if (m.r !== undefined) {
    if (Array.isArray(m.r)) m.r.forEach((r, e) => { if (r !== 1) gives.push(`${percent(r)} ${ELEMENT_NAMES[e].toLowerCase()} damage`); });
    else gives.push(`${percent(m.r)} damage`);
  }
  if (m.st) m.st.forEach((v, i) => { if (v) gives.push(`${STAT_NAMES[i]} ${v > 0 ? "+" : "−"}${Math.abs(v)}`); });
  if (m.f) m.f.forEach((v, e) => { if (v) gives.push(`${v > 0 ? "+" : "−"}${Math.abs(v)} ${ELEMENT_NAMES[e].toLowerCase()} attack power`); });
  if (m.p) gives.push(`${percent(m.p)} poise damage`);
  if (m.gs) gives.push(`${percent(m.gs)} stamina lost when blocking`);
  if (m.sb) for (const [k, v] of Object.entries(m.sb)) gives.push(`${v} ${STATUS_NAMES[k].toLowerCase()} buildup per hit`);
  if (m.fp) ["sorcery", "incantation", "skill"].forEach((n, i) => { if (m.fp[i] !== 1 && (i === 0 || m.fp[i] !== m.fp[0])) gives.push(`${percent(m.fp[i])} ${m.fp.every((x) => x === m.fp[0]) ? "" : `${n} `}FP cost`); });
  if (m.v) ["max HP", "max FP", "max stamina"].forEach((n, i) => { if (m.v[i] !== 1) gives.push(`${percent(m.v[i])} ${n}`); });
  if (m.n) {
    const all = m.n.every((v) => v === m.n[0]);
    if (all) gives.push(`${percent(m.n[0])} damage taken`);
    else m.n.forEach((v, e) => { if (v !== 1) gives.push(`${percent(v)} ${ELEMENT_NAMES[e].toLowerCase()} damage taken`); });
  }
  if (m.po) gives.push(`${percent(m.po)} poise damage taken`);
  if (m.cd) gives.push(`${percent(m.cd)} skill cooldown`);
  if (m.ul) gives.push(`${percent(m.ul)} Ultimate Art gauge`);
  if (m.dx) gives.push("faster spell wind-up");
  let to = "";
  if (m.r !== undefined || m.p !== undefined) {
    const schools = schoolNames(gd, data);
    const subs = [...new Set((m.s ?? []).map((s) => SUB_NAMES[s] ?? schools[s]).filter(Boolean))];
    if (m.crit) to = "critical hits";
    else if (m.t) to = `${(WEAPON_TYPES[m.t] ?? "weapon").toLowerCase()} attacks`;
    else if (subs.length) to = `${subs.join(" and ")}${subs.every((s) => Object.values(schools).includes(s)) ? (m.in ? " incantations" : " sorceries") : ""}`;
    else if (m.s) to = "one kind of attack";
    else if (m.w === 3) to = m.so && m.in ? "spells" : m.in ? "incantations" : "sorceries";
    else if (!m.so && !m.in) to = "weapon attacks";
    else to = "all attacks";
  }
  return { gives: gives.join(", "), to, when: m.if ?? "" };
}

/**
 * One attack in full: { row, bare (the same attack with no relics), boosts, unused }. Each boost is one relic effect:
 * { effect, sources, counted, text, conditional, damage, poise, time, fp, buildup, guard } where the numbers are ratios of
 * the attack with that effect to the attack without it (all else equal). `effects` items may carry a `source` (their relic).
 */
export function explainAttack(gd, data, nightfarer, effects, situational, id) {
  const run = (list) => attackRows(gd, data, nightfarer, list, situational, id).rows[0];
  const row = run(effects);
  if (!row) return null;
  const bare = run([]) ?? run(effects.filter((e) => data.startArts?.[e.id]));
  const groups = new Map();
  for (const e of effects) {
    if (!groups.has(e.effect)) groups.set(e.effect, []);
    groups.get(e.effect).push(e);
  }
  const ratio = (a, b) => (b > 0 ? a / b : a > 0 ? Infinity : 1);
  const boosts = [], unused = [];
  for (const [effect, items] of groups) {
    const without = run(effects.filter((e) => e.effect !== effect));
    const mods = collectModifiers(gd, data, items.slice(0, 1), nightfarer, 1);
    const info = {
      effect, id: items[0].id, sources: items.map((x) => x.source), copies: items.length, counted: effect.stacks ? items.length : 1,
      text: mods.map((m) => describeModifier(gd, data, m)), conditional: mods.some((m) => m.conditional), givesSkill: !without,
    };
    if (!without) { boosts.push({ ...info, damage: 1, poise: 1, time: 1, fp: 1, buildup: 1, guard: 1 }); continue; }
    const r = {
      damage: ratio(row.damage, without.damage), poise: ratio(row.poise, without.poise), time: ratio(row.time, without.time),
      fp: ratio(row.fp, without.fp), buildup: ratio(row.buildup, without.buildup), guard: ratio(row.guard ?? 0, without.guard ?? 0),
    };
    if (Object.values(r).some((x) => Math.abs(x - 1) > 5e-4)) boosts.push({ ...info, ...r });
    else unused.push({ ...info, mods: mods.length });
  }
  boosts.sort((a, b) => b.damage - a.damage || b.poise - a.poise);
  return { row, bare, boosts, unused };
}

/** Max HP, FP and stamina at level 15, and what else the relics do for the character. */
function vitalsFrom(data, stats, mods) {
  const times = (of) => mods.reduce((x, m) => { const r = holds(m) ? of(m) : undefined; return r === undefined ? x : x * (1 + (r - 1) * m.amount); }, 1);
  const full = (id, stat, i) => curve(data, id, stats[stat]) * 100 * times((m) => m.v?.[i]);
  const taken = [0, 1, 2, 3, 4].map((e) => times((m) => m.n?.[e])); // share of incoming damage that gets through, per element
  const hp = full(100, 0, 0);
  return { hp, fp: full(101, 1, 1), stamina: full(104, 2, 2), taken, ehp: hp / taken[0], poise: 1 / times((m) => m.po), skill: 1 / times((m) => m.cd), ultimate: times((m) => m.ul) };
}
/** The same for a set of relic effects. */
export function vitals(gd, data, nightfarer, effects, situational = 0.5) {
  const mods = collectModifiers(gd, data, effects, nightfarer, situational);
  return vitalsFrom(data, statsWith(data, nightfarer, mods), mods);
}

/** Each step toward the best counts less than the one before: good at two things beats best at one and bad at the other. */
export const bend = Math.sqrt;

/**
 * Rows that pass the filters, best first. Judged by one metric, or by several `goals` at once, each { fits(row), value(row),
 * weight }: how close a row gets to the best in each, by weight. Versions of one weapon (Fire Rapier, Magic Rapier ...) share a
 * row per attack. Each row: { ...row, value, values (one per goal), versions }.
 */
export function rankRows(rows, { metric = "dps", goals = null, kind = "all", element = "all", type = "all", text = "" } = {}, limit = 30) {
  const m = METRICS[metric] ?? METRICS.dps;
  const guard = !goals && metric === "guard";
  const list = goals ?? [{ fits: (r) => !m.rate || !NO_RATE.has(r.key), value: m.value, weight: 1 }];
  const q = text.trim().toLowerCase();
  let out = [];
  for (const r of rows) {
    if (guard !== (r.key === "guard") || r.kind === "item" || !list.every((g) => g.fits(r))) continue; // items are stand-ins
    if (kind !== "all" && r.kind !== kind) continue;
    if (type !== "all" && (WEAPON_TYPES[r.type] !== type || !WEAPON_KINDS.has(r.kind))) continue;
    // Mostly that element, so "Fire" doesn't list a physical attack with a sliver of fire
    if (element !== "all" && !guard && r.elements[element] < r.damage * 0.4) continue;
    if (q && !`${r.name} ${r.move} ${WEAPON_TYPES[r.type] ?? ""}`.toLowerCase().includes(q)) continue;
    const values = list.map((g) => g.value(r));
    if (values.every((v) => v > 0)) out.push({ r, values });
  }
  // Weapons and spells of attributes the Nightfarer is bad at stay out, unless asked for by name or there is nothing else
  if (!q && !guard && out.some((x) => x.r.suited)) out = out.filter((x) => x.r.suited);
  const most = list.map((_, i) => out.reduce((x, y) => Math.max(x, y.values[i]), 0));
  for (const x of out) x.score = list.length === 1 ? x.values[0] : list.reduce((sum, g, i) => sum + g.weight * bend(x.values[i] / most[i]), 0);
  out.sort((x, y) => y.score - x.score);
  const best = new Map();
  for (const { r, values } of out) {
    const key = WEAPON_KINDS.has(r.kind) ? `${Math.floor(r.weapon.id / 10000)}|${r.move}` : `${r.name}|${r.move}`;
    const prev = best.get(key);
    if (prev) prev.versions++;
    else if (best.size < limit) best.set(key, { ...r, value: values[0], values, versions: 0 });
  }
  return [...best.values()];
}
