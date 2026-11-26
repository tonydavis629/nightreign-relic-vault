// Real strengths of relic effects, from the community relic sheet (Relic Effects and Deep Relic Effects tabs of
// docs.google.com/spreadsheets/d/1meXOw4jR1hh7YXVMeijWwSDIXnCw6Tk4hTZPq2qvyK4). Used to weigh effects inside a
// category: in "Attack power", Physical Attack Up +3 (x1.105) counts for about twice a x1.05 effect.
//
// Each rule: [regex on the full lower-case effect name (with any "[nightfarer] " prefix), values]. First match
// wins. Values, all optional:
//   dmg      damage multiplier minus 1 (x1.07 -> 0.07)
//   neg      damage negation added (10% -> 0.10)
//   hp, fp, stamina   max HP / FP / stamina added (negative for stat swaps that lower it)
//   res      status resistance points
//   cdr      skill cooldown reduction (x0.95 -> 0.05)
//   ult      Ultimate Art gauge gain (x1.05 -> 0.05)
//   poise    incoming poise damage reduction (x0.95 -> 0.05)
//   worth    { goal: typical effects }, for goals that mix kinds of effects (see WORTH)
//   cond     only applies in some situations (after a kill, while a buff is up, vs afflicted enemies ...)
// Effects with no rule have no known strength; categories count them like a typical effect.

const lvl = (name) => Number(name.match(/\+(\d)$/)?.[1] ?? 0);
const byLevel = (key, levels, extra = {}) => (name) => {
  const v = levels[lvl(name)];
  return v === undefined ? null : { [key]: v, ...extra };
};

const RULES = [
  // Attributes
  [/^vigor \+\d$/, (n) => ({ hp: 20 * lvl(n) })],
  [/^mind \+\d$/, (n) => ({ fp: 5 * lvl(n) })],
  [/^endurance \+\d$/, (n) => ({ stamina: 2 * lvl(n) })],
  [/^poise \+\d$/, byLevel("poise", [undefined, 0.05, 0.1, 0.15])],
  [/^increased maximum hp$/, { hp: 100 }],
  [/^increased maximum fp$/, { fp: 25 }],
  [/^increased maximum stamina$/, { stamina: 10 }],
  [/^raises maximum fp \+1$/, { fp: 25 }],
  [/^improved .* resistance( \+\d)?$/, byLevel("res", [75, 110, 130])],
  [/^max fp up with 3\+/, { fp: 50, cond: true }],
  [/^max hp up with 3\+/, { hp: 200, cond: true }],
  [/^max hp increased for each great enemy/, { hp: 50, cond: true }],
  [/^max stamina increased for each great enemy/, { stamina: 8, cond: true }],
  [/^max fp permanently increased after releasing sorcerer/, { fp: 25, cond: true }],
  // Offense, always on
  [/^physical attack up( \+\d)?$/, byLevel("dmg", [0.04, 0.05, 0.06, 0.105, 0.12])],
  [/^(magic|fire|lightning|holy) attack power up( \+\d)?$/, byLevel("dmg", [0.045, 0.055, 0.065, 0.105, 0.12])],
  [/^improved affinity attack power( \+\d)?$/, byLevel("dmg", [0.05, 0.08, 0.1])],
  [/^improved melee attack power$/, { dmg: 0.05 }],
  [/^improved skill attack power$/, { dmg: 0.15 }],
  [/^boosts attack power of added affinity attacks$/, { dmg: 0.1 }],
  [/^improved sorceries( \+\d)?$/, byLevel("dmg", [0.05, 0.085, 0.1])],
  [/^improved incantations( \+\d)?$/, byLevel("dmg", [0.05, 0.085, 0.1])],
  [/^improved .* (sorcery|incantations)$/, { dmg: 0.12 }],
  [/^improved roar & breath attacks( \+\d)?$/, byLevel("dmg", [0.15])],
  [/^improved (throwing pot|throwing knife|glintstone and gravity stone) damage( \+\d)?$/, byLevel("dmg", [0.15, 0.3, 0.35])],
  [/^improved perfuming arts( \+\d)?$/, byLevel("dmg", [0.15, 0.3, 0.35])],
  [/^improved guard counters( \+\d)?$/, byLevel("dmg", [0.17, 0.25, 0.29], { cond: true })],
  [/^improved critical hits( \+\d)?$/, byLevel("dmg", [0.18, 0.23], { cond: true })],
  [/^improved initial standard attack$/, { dmg: 0.15, cond: true }],
  [/^improved (greatbow|crossbow|ballista|bow) attack power$/, { dmg: 0.06 }],
  [/^improved (?!physical|non-physical|fire|magic|lightning|holy|affinity|melee|skill|charged).* attack power$/, { dmg: 0.09 }],
  [/^improved attack power with 3\+ bows equipped$/, { dmg: 0.1, cond: true }],
  [/^improved attack power with 3\+ .* equipped$/, { dmg: 0.2, cond: true }],
  // Offense, situational
  // x1.07 / x1.05 per kill, compounding (game data): at the kills combat.js PER_KILL assumes, 3 invaders and 2 prisoners
  [/^attack power up after defeating a night invader$/, { dmg: 0.2251 }],
  [/^attack power permanently increased for each evergaol/, { dmg: 0.1025 }],
  [/^taking attacks improves attack power( \+\d)?$/, byLevel("dmg", [0.15, 0.225, 0.25], { cond: true })],
  [/^improved attack power at full hp$/, { dmg: 0.1, cond: true }],
  [/^improved attack power at low hp$/, { dmg: 0.2, cond: true }],
  [/^switching weapons boosts attack power$/, { dmg: 0.1, cond: true }],
  [/^successive attacks boost attack power$/, { dmg: 0.09, cond: true }],
  [/^attack power increases after using grease items$/, { dmg: 0.1, cond: true }],
  [/^physical attack power increases after using grease items( \+\d)?$/, byLevel("dmg", [0.1, 0.17, 0.2], { cond: true })],
  [/^attack power up when facing .*-afflicted enemy( \+\d)?$/, byLevel("dmg", [0.1, 0.16, 0.2], { cond: true })],
  [/^(sleep|madness) in vicinity improves attack power( \+\d)?$/, byLevel("dmg", [0.12, 0.22], { cond: true })],
  [/^poison & rot in vicinity increases attack power$/, { dmg: 0.12, cond: true }],
  [/^status ailment gauges slowly increase attack power$/, { dmg: 0.04, cond: true }],
  // Defense
  [/^improved physical damage negation( \+\d)?$/, byLevel("neg", [0.1, 0.105, 0.12])],
  [/^(magic|fire|lightning|holy) damage negation up$/, { neg: 0.1 }],
  [/^improved (magic|fire|lightning|holy) damage negation \+\d$/, byLevel("neg", [undefined, 0.15, 0.16])],
  [/^improved affinity damage negation( \+\d)?$/, byLevel("neg", [0.06, 0.105, 0.12])],
  [/^improved damage negation at low hp( \+\d)?$/, byLevel("neg", [0.16, 0.2, 0.24], { cond: true })],
  [/^improved damage negation at full hp$/, { neg: 0.3, cond: true }],
  [/^improved poise & damage negation when knocked back/, { neg: 0.2, poise: 0.2, cond: true }],
  // Skill and Ultimate Art
  [/^character skill cooldown reduction( \+\d)?$/, byLevel("cdr", [0.1, 0.05, 0.075, 0.1, 0.15, 0.175])],
  [/^ultimate art auto charge( \+\d)?$/, byLevel("ult", [0.06, 0.05, 0.075, 0.1, 0.15, 0.175])],
  // Nightfarer effects
  [/^\[wylder\] improved mind, reduced vigor$/, { hp: -100, fp: 50 }],
  [/^\[guardian\] improved strength and dexterity, reduced vigor$/, { hp: -160 }],
  [/^\[guardian\] improved mind and faith, reduced vigor$/, { hp: -120, fp: 40 }],
  [/^\[guardian\] character skill boosts damage negation of nearby allies$/, { neg: 0.12, cond: true }],
  [/^\[ironeye\] improved vigor and strength, reduced dexterity$/, { hp: 100 }],
  [/^\[ironeye\] boosts thrusting counterattacks after executing art$/, { dmg: 0.2, cond: true }],
  [/^\[duchess\] improved vigor and strength, reduced mind$/, { hp: 60, fp: -70 }],
  [/^\[duchess\] improved mind and faith, reduced intelligence$/, { fp: 15 }],
  [/^\[duchess\] defeating enemies while art is active ups attack power$/, { dmg: 0.15, cond: true }],
  [/^\[duchess\] improved character skill attack power$/, { dmg: 0.2, cond: true }],
  [/^\[raider\] improved mind and intelligence, reduced vigor and endurance$/, { hp: -160, fp: 45 }],
  [/^\[raider\] improved arcane, reduced vigor$/, { hp: -80 }],
  [/^\[raider\] damage taken while using character skill improves attack power/, { dmg: 0.1, cond: true }],
  [/^\[revenant\] improved vigor and endurance, reduced mind$/, { hp: 100, fp: -55 }],
  [/^\[revenant\] power up while fighting alongside family$/, { dmg: 0.1, cond: true }],
  [/^\[revenant\] strengthens family and allies when ultimate art is activated$/, { dmg: 0.25, cond: true }],
  [/^\[recluse\] improved vigor, endurance, and dexterity, reduced intelligence and faith$/, { hp: 80 }],
  [/^\[recluse\] improved intelligence and faith, reduced mind$/, { fp: -65 }],
  [/^\[recluse\] suffer blood loss and increase attack power upon art activation$/, { dmg: 0.16, cond: true }],
  [/^\[recluse\] collecting affinity residue activates terra magica$/, { dmg: 0.15, cond: true }],
  [/^\[recluse\] collect affinity residues to negate affinity$/, { neg: 0.2, cond: true }],
  [/^\[recluse\] activating ultimate art raises max hp$/, { hp: 500, cond: true }],
  [/^\[executor\] improved vigor and endurance, reduced arcane$/, { hp: 100 }],
  [/^\[executor\] improved dexterity and arcane, reduced vigor$/, { hp: -140 }],
  [/^\[executor\] character skill boosts attack but lowers damage negation/, { dmg: 0.35, cond: true }],
  [/^\[scholar\] improved mind, reduced vigor$/, { hp: -60, fp: 45 }],
  [/^\[scholar\] allies targeted by character skill gain boosted attack$/, { dmg: 0.2, cond: true }],
  [/^\[undertaker\] improved dexterity, reduced vigor and faith$/, { hp: -100 }],
  [/^\[undertaker\] improved mind and faith, reduced strength$/, { fp: 45 }],
  [/^\[undertaker\] activating ultimate art increases attack power$/, { dmg: 0.18, cond: true }],
  [/^\[undertaker\] attack power increases by landing the final blow of a chain attack$/, { dmg: 0.16, cond: true }],
  [/^\[undertaker\] physical attacks boosted while assist effect from incantation is active/, { dmg: 0.19, cond: true }],
];

// How much an effect counts for a goal (categories.js id) whose effects can't be summed as one number: 1 is a typical effect,
// judged by the game's values where it has them (2 HP a second, 18% HP per critical hit, 5% gauge per kill ...) and by what
// build guides put first. [regex, { goal: worth }, situational?]
const at = (goal, levels) => (name) => ({ [goal]: levels[lvl(name)] ?? levels.at(-1) });
const both = (a, b) => (name) => ({ ...a(name), ...b(name) });
const WORTH = [
  // Ultimate Art gauge
  [/^defeating enemies fills more of the art gauge/, at("ultimate", [3, 3.9, 4.5])],
  [/^(art gauge charged from successful guarding|successful guarding fills more of the art gauge)/, at("ultimate", [2, 2.5, 3]), true],
  [/^(art gauge fills moderately upon critical hit|critical hits fill more of the art gauge)/, at("ultimate", [2, 2.5, 3]), true],
  [/art gauge greatly filled when ability/, { ultimate: 3 }],
  // Character skill
  [/additional character skill use/, { skill: 4 }],
  [/reduced cooldown time for character skill/, { skill: 2 }],
  [/executing art readies character skill/, { skill: 3 }],
  [/prevent slowing of character skill progress/, { skill: 2 }],
  // HP back
  [/^continuous hp recovery/, { heal: 1.5 }],
  [/^partial hp restoration upon post-damage/, both(at("heal", [2, 2.5, 3]), at("trade", [2, 2.5, 3]))],
  [/^hp recovery from successful guarding/, { heal: 1.5, guard: 1.5 }, true],
  [/^critical hit hp restoration/, { heal: 1 }, true],
  [/^hp restored when using medicinal boluses/, at("heal", [0.4, 0.5, 0.6]), true],
  [/^hp restoration upon thrusting counterattack/, at("heal", [0.6, 0.8, 1]), true],
  [/^gradual restoration by flask/, { heal: 0.7 }],
  [/^slowly restore hp for self and nearby allies/, { heal: 1.2, allyHeal: 1.2, allies: 1.2, lowHp: 1.2 }, true],
  [/^rot in vicinity causes continuous hp recovery|^poison & rot trigger continuous hp/, { heal: 1.5 }, true],
  // Team
  [/^flask also heals allies/, { allyHeal: 2, allies: 2 }],
  [/^items confer effect to all nearby allies/, { allyHeal: 2, allyBuff: 2.5, allies: 2.5 }],
  [/restores allies' hp when character skill/, { allyHeal: 2, allies: 2, skillPower: 1 }],
  [/slowly restores nearby allies' hp while art/, { allyHeal: 1.5, allies: 1.5, ultPower: 1 }],
  [/expend own hp to fully heal nearby allies/, { allyHeal: 2.5, allies: 2.5, ultPower: 1 }],
  [/contact with allies restores their hp/, { allyHeal: 2, allies: 2, ultPower: 1 }],
  [/damage negation for allies improved|boosts damage negation of nearby allies/, { allyBuff: 1.5, allies: 1.5 }],
  [/allies targeted by character skill gain boosted attack|strengthens family and allies/, { allyBuff: 2, allies: 2, summons: 2 }],
  [/^raised stamina recovery for nearby allies/, { allyBuff: 0.8, allies: 0.8 }],
  [/^increased rune acquisition for self and allies/, { allies: 0.7, runes: 0.7 }],
  // FP and stamina back
  [/^continuous fp recovery/, { fpRegen: 1.5 }],
  [/^reduced fp consumption/, at("fpRegen", [1, 1.6, 2])],
  [/^critical hit fp restoration|^fp recovery from successful guarding|^madness continually recovers fp/, { fpRegen: 1 }, true],
  [/^taking damage restores fp/, { fpRegen: 0.6, trade: 0.6 }, true],
  [/^stamina recovery upon landing attacks/, at("staminaRegen", [1, 1.5])],
  // Being hit, HP
  [/^taking attacks improves attack power/, at("trade", [2.9, 4.2, 4.6])],
  [/^improved poise & damage negation when knocked back/, { trade: 2 }],
  [/damage taken while using character skill improves|damage taken during art improves/, { trade: 2, skillPower: 1.5 }],
  [/^improved damage negation at full hp/, { fullHp: 3 }],
  [/^improved attack power at full hp/, { fullHp: 2 }],
  [/^improved damage negation at low hp/, at("lowHp", [1.6, 2, 2.4])],
  [/^improved attack power at low hp/, { lowHp: 3.7 }],
  // Loot
  [/^more runes from defeated enemies/, { runes: 2 }],
  [/^huge rune discount/, { runes: 2 }],
  [/^rune discount/, { runes: 1 }],
  [/^improved item discovery/, { runes: 1.5 }],
];

const cache = new WeakMap();
/** Known strength of an effect, or null. */
export function effectValue(effect) {
  if (!effect?.name) return null;
  if (cache.has(effect)) return cache.get(effect);
  const name = effect.name.replace(/\s*\(MMV\)$/, "").toLowerCase();
  let out = null;
  for (const [re, v] of RULES) {
    if (!re.test(name)) continue;
    out = typeof v === "function" ? v(name) : v;
    if (out) break;
  }
  for (const [re, w, cond] of WORTH) {
    if (!re.test(name.replace(/^\[[^\]]+\]\s*/, ""))) continue;
    out = { ...out, worth: typeof w === "function" ? w(name) : w, ...(cond && { cond: true }) };
    break;
  }
  cache.set(effect, out);
  return out;
}

/**
 * How each kind of value turns into scoring weight, relative to a typical effect (weight 1):
 * a x1.05 damage boost, 10% negation, +100 HP, +25 FP, +10 stamina, 75 resistance, 5% cooldown,
 * 5% Ultimate gauge, 5% poise. Damage multiplies, so it is weighed by its logarithm: two x1.05
 * effects then score the same as one x1.1025.
 */
export const DIMENSIONS = {
  dmg: { label: "damage", weigh: (v) => Math.log1p(v) / Math.log1p(0.05), show: (v) => `+${pct(v)} dmg`, total: "product" },
  neg: { label: "negation", weigh: (v) => v / 0.1, show: (v) => `+${pct(v)} negation`, total: "negation" },
  hp: { label: "max HP", weigh: (v) => v / 100, show: (v) => `${v > 0 ? "+" : ""}${v} HP`, total: "sum" },
  fp: { label: "max FP", weigh: (v) => v / 25, show: (v) => `${v > 0 ? "+" : ""}${v} FP`, total: "sum" },
  stamina: { label: "stamina", weigh: (v) => v / 10, show: (v) => `+${v} stamina`, total: "sum" },
  res: { label: "resistance", weigh: (v) => v / 75, show: (v) => `+${v} resist`, total: "sum" },
  cdr: { label: "cooldown", weigh: (v) => v / 0.05, show: (v) => `−${pct(v)} cooldown`, total: "product" },
  ult: { label: "Ultimate gauge", weigh: (v) => v / 0.05, show: (v) => `+${pct(v)} gauge`, total: "product" },
  poise: { label: "poise", weigh: (v) => v / 0.05, show: (v) => `−${pct(v)} poise dmg taken`, total: "negation" },
};

function pct(v) {
  const p = Math.round(v * 1000) / 10;
  return `${p}%`;
}

/** Combined value of several copies: damage multiplies, negation combines as 1 - prod(1 - v), the rest adds up. */
export function combine(dim, values) {
  const how = DIMENSIONS[dim].total;
  if (how === "sum") return values.reduce((a, v) => a + v, 0);
  if (how === "product") return values.reduce((a, v) => a * (1 + v), 1) - 1;
  return 1 - values.reduce((a, v) => a * (1 - v), 1);
}
