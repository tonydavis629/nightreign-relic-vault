// Effect categories, shown as "traits" in the Combo Finder: "Fire damage", "Max HP & healing", "Throwing pots" ...
// A build ranks the traits it wants to maximize instead of listing every effect. Each effect in it then scores like a
// wanted effect, weighed by its real strength where known (effect-values.js): in "Attack power",
// Physical Attack Up +3 (x1.105) counts about twice as much as a x1.05 effect.
//
// Membership comes from name patterns, so new effects (game patches, MMV) are picked up on their own.
// Curses are never members, nor are effects whose known value for the category is negative (a stat swap
// that lowers Vigor is not "HP"). An effect can be in several categories.
//
// Each rule: id (stored in builds, keep stable), name, section, match (regex on the effect name without its
// "[Nightfarer] " prefix or " (MMV)" suffix, lower case) or test(effect, name), optional not (regex that removes matches), optional
// dim (which effect-values.js value weighs members), optional also (extra search words for the picker).
import { EffectType } from "./game-data.js";
import { DIMENSIONS, effectValue } from "./effect-values.js";

const WEAPONS = [
  ["dagger", "Daggers", "daggers?"],
  ["straightSword", "Straight swords", "straight swords?"],
  ["greatsword", "Greatswords", "(?<!curved )greatswords?"],
  ["colossalSword", "Colossal swords", "colossal swords?"],
  ["curvedSword", "Curved swords", "curved swords?"],
  ["curvedGreatsword", "Curved greatswords", "curved greatswords?"],
  ["katana", "Katana", "katana"],
  ["twinblade", "Twinblades", "twinblades?"],
  ["thrustingSword", "Thrusting swords", "(?<!heavy )thrusting swords?"],
  ["heavyThrustingSword", "Heavy thrusting swords", "heavy thrusting swords?"],
  ["axe", "Axes", "(?<!great)axes?"],
  ["greataxe", "Greataxes", "greataxes?"],
  ["hammer", "Hammers", "(?<!great )hammers?"],
  ["greatHammer", "Great hammers", "great hammers?"],
  ["flail", "Flails", "flails?"],
  ["spear", "Spears", "(?<!great |lightning )spears?"],
  ["greatSpear", "Great spears", "great spears?"],
  ["halberd", "Halberds", "halberds?"],
  ["reaper", "Reapers", "reapers?"],
  ["fist", "Fists", "fists?"],
  ["claw", "Claws", "(?<!beast )claws?"],
  ["whip", "Whips", "whips?"],
  ["colossalWeapon", "Colossal weapons", "colossal weapons?|colossal armaments?"],
  ["bow", "Bows", "(?<!great|cross)bows?"],
  ["greatbow", "Greatbows", "greatbows?"],
  ["crossbow", "Crossbows", "crossbows?"],
  ["ballista", "Ballistas", "ballistas?"],
  ["staff", "Staves", "staves|staff"],
  ["seal", "Sacred seals", "sacred seals?"],
  ["shield", "Shields", "shields?|greatshields?"],
];

/** Boosts tied to one weapon type ("Improved Katana Attack Power", "... with 3+ Katana Equipped"). */
const WEAPON_BOOST = "equipped|improved (\\w+ )*\\w*(sword|katana|axe|hammer|flail|spear|halberd|reaper|fist|claw|whip|weapon|twinblade|dagger|pike|bow|ballista)s? attack power";

/** "Attributes" categories: the stat by name, minus stat swaps that lower it ("..., Reduced Strength"). */
const stat = (id, name) => ({ id, section: "Attributes", name, match: new RegExp(`\\b${id}\\b`), not: new RegExp(`reduced[^,]*\\b${id}`) });

const RULES = [
  // Offense
  { id: "attack", dim: "dmg", section: "Offense", name: "DPS", also: "all damage attack power dmg overall per second",
    match: /attack power|attacks? (up|boost)|boosts? attack|attack.*(increase|improve)|damage (boost|increase)|improved (critical hits|charge attacks|jump attacks|initial standard attack|chain attack|.*attack power)|power of |improved (melee|ranged)|huge damage|throwing (pot|knife).*damage|attacks? deal/,
    // Boosts that only apply to one weapon type, one ailment or one narrow kind of damage (pots, crits, guard
    // counters, a spell school ...) have their own categories: their big numbers only cover that slice of a
    // build, and several of them can't be active at once (3+ spears and 3+ daggers, poisoned and frostbitten)
    not: new RegExp(`damage negation|reduces attack|lower attack|impaired|throwing|knife|\\bpots?\\b|glintstone and gravity|perfum|roar|critical|crit\\b|guard counter|initial standard|skill attack|sorcer|incantation|afflicted|in vicinity|ailment|poison|\\brot\\b|frost|sleep|madness|blood loss|${WEAPON_BOOST}`) },
  { id: "strike", dim: "dmg", section: "Offense", name: "Single strike", also: "biggest hit one shot burst nuke heavy",
    match: /attack power|attacks? (up|boost)|improved (charge attacks|jump attacks|.*attack power)/, not: /damage negation|reduces attack|lower attack|impaired/ },
  { id: "sustained", dim: "dmg", section: "Offense", name: "Damage over a fight", also: "sustained dps fp long",
    match: /attack power|attacks? (up|boost)|fp consumption|maximum fp/, not: /damage negation|reduces attack|lower attack|impaired/ },
  { id: "burst", dim: "dmg", name: "Full combo damage", also: "burst chain whole attack",
    match: /attack power|attacks? (up|boost)/, not: /damage negation|reduces attack|lower attack|impaired/ },
  { id: "perFp", dim: "dmg", name: "Damage per FP", also: "efficiency mana cheap",
    match: /attack power|attacks? (up|boost)|fp consumption/, not: /damage negation|reduces attack|lower attack|impaired/ },
  { id: "physical", dim: "dmg", section: "Offense", name: "Physical damage", also: "physical attack melee",
    match: /physical attack|melee attack|two-?hand|two armaments/,
    not: /damage negation|fp restoration|hp restoration|stance|max (fp|hp) up|non-physical/ },
  { id: "fire", dim: "dmg", section: "Offense", name: "Fire damage", also: "flame magma heat",
    match: /\bfire\b|flame(?! of frenzy)|flaming|magma|eruption|heat|dragonfire|o, flame|black flames|roaring flames|savage flames/,
    not: /frenzied|frenzy|damage negation|shrouding/ },
  { id: "magic", dim: "dmg", section: "Offense", name: "Magic damage", also: "glintstone",
    match: /\bmagic\b|glint|carian|crystal|night shard|star(light|scourge)?\b|gravity|comet/,
    not: /damage negation|shrouding|crystal tear|hardtear|bubbletear|cracked tear|hidden tear/ },
  { id: "lightning", dim: "dmg", section: "Offense", name: "Lightning damage", also: "thunder",
    match: /lightning|thunder|storm of red/,
    not: /damage negation|shrouding/ },
  { id: "holy", dim: "dmg", section: "Offense", name: "Holy damage", also: "golden light",
    match: /\bholy\b|golden|light pillar|ring of light|sacred (blade|order)|wrath of gold|prayerful/,
    not: /damage negation|shrouding|lineage|order\b(?!.*holy)/ },
  { id: "affinity", dim: "dmg", section: "Offense", name: "Elemental damage", also: "affinity non-physical element",
    match: /non-physical attack|affinity attack|add (fire|holy|lightning|magic) to weapon|starting armament deals|sorcery\/incantation potency/ },
  { id: "crit", dim: "dmg", section: "Offense", name: "Critical hits", also: "crit backstab riposte",
    match: /critical|crit\b|crit\./ },
  { id: "charged", dim: "dmg", section: "Offense", name: "Charged attacks", also: "charge",
    match: /charged? (attack|slash|strike|thrust)|charge attacks|charging attacks/ },
  { id: "jump", dim: "dmg", section: "Offense", name: "Jump attacks", match: /jump/ },
  { id: "guardCounter", dim: "dmg", section: "Offense", name: "Guard counters", match: /guard counter/ },
  { id: "stance", section: "Offense", name: "Stance-breaking", also: "stagger poise damage",
    match: /stance-breaking|guard breaking/ },
  // Status ailments (inflicting them, or bonuses from them; resistances are under Defense)
  { id: "bleed", dim: "dmg", section: "Ailments", name: "Blood loss", also: "bleed hemorrhage",
    match: /blood loss|blood blade|bloodflies|bloodboil|blood lord/, not: /resistance|buildup/ },
  { id: "frost", dim: "dmg", section: "Ailments", name: "Frost", also: "frostbite ice cold",
    match: /frost|ice storm|chilling mist|hoarfrost/, not: /resistance|buildup/ },
  { id: "poison", dim: "dmg", section: "Ailments", name: "Poison", also: "toxic",
    match: /poison/, not: /resistance|buildup/ },
  { id: "rot", dim: "dmg", section: "Ailments", name: "Scarlet rot", also: "rot",
    match: /\brot\b|pest threads/, not: /resistance|buildup/ },
  { id: "sleep", dim: "dmg", section: "Ailments", name: "Sleep",
    match: /sleep/, not: /resistance|buildup/ },
  { id: "madness", dim: "dmg", section: "Ailments", name: "Madness", also: "frenzy frenzied",
    match: /madness|frenz/, not: /resistance|buildup/ },
  { id: "deathBlight", section: "Ailments", name: "Death blight", also: "death",
    match: /death blight|death lightning|destined death|sudden enemy death/, not: /resistance|buildup/ },
  // Spells and skills
  { id: "sorcery", dim: "dmg", section: "Spells & skills", name: "Sorceries", also: "spells magic intelligence",
    match: /sorcer|spell|glintblade|carian sword|staves|night shard|magma shot|briars of punishment|carian greatsword/ },
  { id: "incantation", dim: "dmg", section: "Spells & skills", name: "Incantations", also: "spells miracles faith",
    match: /incantation|spell|sacred seal|wrath of gold|lightning spear|o, flame|beast claw|dragonfire/ },
  { id: "ultimate", dim: "ult", name: "Ult spam", also: "ultimate art gauge charge",
    match: /art gauge|ultimate art (auto )?charge|ultimate art gauge/, not: /slows|impaired/ },
  { id: "ultPower", name: "Stronger Ultimate Art", also: "ultimate art totem",
    match: /totem stela|ultimate art|while art is active|\bart activation|activating art|executing art|art charge activation|during art/, not: /art gauge|auto charge|impaired/ },
  { id: "skill", dim: "cdr", name: "Skill spam", also: "character skill cooldown",
    match: /skill cooldown|cooldown time for character skill|additional character skill use|readies character skill|slowing of character skill/, not: /increased character skill/ },
  { id: "skillPower", name: "Stronger character skill", also: "character skill",
    match: /character skill/, not: /cooldown|additional character skill use|readies|slowing/ },
  // Defense
  // Physical damage is most of what is taken: an effect counts by the share of incoming damage it covers
  { id: "defense", dim: "neg", share: (n) => (/physical/.test(n) ? 0.6 : /affinity|non-physical/.test(n) ? 0.4 : /\b(magic|fire|lightning|holy)\b/.test(n) ? 0.1 : 1), section: "Defense", name: "Damage negation", also: "defense defence armor armour",
    match: /damage negation|dmg negation|negate damage|harden skin|nullify attacks|endure|indomitable vow/,
    not: /impaired|lower|reduced/ },
  { id: "elemental", dim: "neg", share: (n) => (/\b(magic|fire|lightning|holy)\b/.test(n) ? 0.25 : 1), name: "Elemental defense", also: "affinity negation magic fire lightning holy",
    match: /(affinity|non-physical|magic|fire|lightning|holy) (attack )?(damage|dmg) negation|^improved damage negation/, not: /impaired|lower|reduced/ },
  { id: "resist", dim: "res", section: "Defense", name: "Ailment resistance", also: "resistances immunity",
    match: /resistance|ailments/, not: /down|reduced/ },
  { id: "poise", dim: "poise", section: "Defense", name: "Poise", also: "hyperarmor stagger",
    match: /poise/ },
  { id: "guard", section: "Defense", name: "Guarding & deflecting", also: "block shield parry",
    match: /guard(?!ian)|shielding|parr(y|ies)|greatshield/, not: /guard breaking|dormant power/ },
  { id: "dodge", section: "Defense", name: "Dodging", also: "roll evasion",
    match: /dodg|evasion/, not: /drain|more damage|lower/ },
  { id: "stealth", section: "Defense", name: "Stealth & less aggro", also: "targeted invisible",
    match: /less likely to be targeted|stealth|difficult to spot|conceals|invisib|invulnerab/ },
  { id: "aggro", name: "Draw aggro", also: "taunt attention tank targeted", match: /draw enemy attention|target of enemy aggression|lur(e|ing)/ },
  // Survival and resources
  { id: "ehp", dim: "hp", section: "Survival", name: "Effective HP", also: "tank tanky survive toughness physical",
    match: /maximum hp|vigor|physical damage negation/, not: /reduced|near death/ },
  { id: "hp", dim: "hp", section: "Survival", name: "Max HP", also: "health vigor",
    match: /\bhp\b|heal|flask|vigor|bolus|holy ground|life/,
    not: /attack power at|damage negation at|boost based on current hp|attack.*full hp|\bfp\b|reduces attack|death reduces|attack boost|hp down|drains hp|reduced[^,]*vigor|(?<!self and nearby )allies|not for self/ },
  { id: "heal", name: "HP recovery", also: "heal regen flask lifesteal",
    match: /hp (restor|recover)|restor\w* .*\bhp\b|\bheal|flask hp|continuous hp recovery|hp restored|restoration by flask|holy ground/,
    not: /upon (?!successive|post|thrusting)[a-z]+( [a-z]+)* attacks|reduced|buildup|(?<!self and nearby )allies/ },
  { id: "fpRegen", name: "FP recovery & cost", also: "fp regen mana",
    match: /fp (restor|recover|consum)|continuous fp|fp cost|restores fp/, not: /upon (?!successive)[a-z]+( [a-z]+)* attacks|increases spell fp/ },
  { id: "fp", dim: "fp", section: "Survival", name: "FP", also: "mana mind focus",
    match: /\bfp\b|\bmind\b|sorcerer's rise/, not: /reduced[^,]*\bmind/ },
  { id: "stamina", dim: "stamina", section: "Survival", name: "Stamina", also: "endurance",
    match: /stamina|endurance/, not: /reduced[^,]*\bendurance|drains more|increased drain|(?<!self and nearby )allies|not for self/ },
  // Attributes
  stat("vigor", "Vigor"),
  stat("mind", "Mind"),
  stat("endurance", "Endurance"),
  stat("strength", "Strength"),
  stat("dexterity", "Dexterity"),
  stat("intelligence", "Intelligence"),
  stat("faith", "Faith"),
  stat("arcane", "Arcane"),
  // Items
  { id: "pots", dim: "dmg", name: "Throwing pots", also: "fire pot lightning pot consumables", match: /\bpots?\b|small pouch/ },
  { id: "knives", dim: "dmg", name: "Throwing knives", also: "daggers darts consumables", match: /throwing (knife|daggers)|darts in possession|small pouch/ },
  { id: "stones", dim: "dmg", name: "Glintstone & gravity stones", also: "consumables", match: /glintstone (and|scraps)|gravity stone|small pouch/ },
  { id: "perfume", dim: "dmg", name: "Perfumes", also: "perfuming arts aromatics spraymist", match: /perfum|spraymist|aromatic|small pouch/ },
  { id: "throwing", dim: "dmg", section: "Items", name: "Any throwables", also: "pots darts knives consumables",
    match: /\bpots?\b|throwing|darts|glintstone scraps|gravity stone|starlight shards|crystal darts|glintstone and gravity|items confer/ },
  { id: "grease", dim: "dmg", section: "Items", name: "Greases & aromatics", also: "buff items perfume",
    match: /grease|aromatic|perfum|spraymist/ },
  { id: "tears", section: "Items", name: "Crystal tears", also: "flask wondrous physick",
    match: /tear in possession|hardtear|bubbletear/ },
  { id: "startItems", section: "Items", name: "Starting items", also: "start expedition",
    match: /in possession at start/ },
  // What a Nightfarer brings, how a fight is fought, the team, the run
  { id: "kit", name: "Own ability effects", also: "nightfarer signature passive unique kit",
    test: (e, n) => e.nightfarer !== undefined && !/reduced (vigor|mind|endurance|strength|dexterity|intelligence|faith|arcane)/.test(n) },
  { id: "summons", name: "Summons & spirits", also: "family revenant helen frederick sebastian wraith", match: /\bfamily\b|wraith|vengeful spirits|summons/, not: /calling bell/ },
  { id: "startWeapon", name: "Starting weapon & spells", also: "armament skill sorcery incantation hoarfrost stomp", match: /starting armament|compatible armament/ },
  { id: "weaponSkill", dim: "dmg", name: "Weapon skills", also: "ash of war art skill attack",
    match: /skill attack power|compatible armament's skill|skill fp cost/, not: /character skill/ },
  { id: "afflicted", dim: "dmg", name: "Exploit ailments", also: "poisoned frostbitten rotting enemies vicinity",
    match: /afflicted|against (poisoned|frostbitten)|poisoned enemies|in vicinity (increases|improves)|ailment gauges|poisoned targets|frostbitten targets/ },
  { id: "trade", name: "Trading hits", also: "taking damage hyperarmor post-damage rally",
    match: /post-damage|taking (attacks|damage)|damage (is )?taken|knocked back|hit with character skill|endure/, not: /buildup|more damage taken/ },
  { id: "fullHp", name: "Staying at full HP", also: "no hit", match: /at full hp/ },
  { id: "lowHp", name: "Fighting at low HP", also: "red hp clutch", match: /\blow hp\b|hp is low/ },
  // Also a goal to aim at: weapons played as whole chains, never re-starting on the first swing (targets.js)
  { id: "fastAttacks", dim: "dmg", name: "Chains & successive attacks", also: "combo chain multi-hit fast",
    match: /successive|chain attack|upon landing attacks/ },
  { id: "moveAttacks", dim: "dmg", name: "Running, rolling & backstep attacks", also: "dash", match: /(dash|rolling|backstep) ?(attacks?|s\b)|backsteps|surge sprint landings/ },
  { id: "counter", dim: "dmg", name: "Thrusting counters", also: "counterattack pierce", match: /thrusting counter/ },
  { id: "roar", dim: "dmg", name: "Roars & breath", also: "dragon communion bestial", match: /roar & breath|\broar/ },
  { id: "ranged", dim: "dmg", name: "Ranged attacks", also: "projectile arrows bow crossbow precision aiming",
    match: /projectile|precision aiming|improved ranged|\b(great|cross)?bow attack power|ballista attack power|rain of arrows/ },
  { id: "onKill", name: "Rewards for kills", also: "defeating mobs farming", match: /\bdefeating\b/ },
  { id: "allyHeal", name: "Heal allies", also: "healer support team revive",
    match: /allies' hp|heals? (nearby )?allies|hp for (self and nearby )?allies|allies restores|items confer|holy ground/ },
  { id: "allyBuff", name: "Buff & protect allies", also: "support team co-op",
    match: /(for|of|and|nearby|all) (nearby )?allies|allies targeted/, not: /\bhp\b|rune|item discovery|attack boost from|heal/ },
  { id: "debuff", name: "Weaken enemies", also: "support debuff weak point",
    match: /reduce enemy|lowers enemy|weak point|reduced ailment resistance for targets/ },
  { id: "snowball", name: "Grow over the run", also: "permanent evergaol invader great enemy scaling",
    match: /permanently|for each (great enemy|evergaol)|night invader/ },
  { id: "staminaRegen", name: "Stamina recovery & cost", also: "endurance regen", match: /stamina recover|recovers? stamina|stamina consumption|improved stamina recovery/,
    not: /(?<!self and nearby )allies|not for self/ }, // only what the Nightfarer gets
  { id: "runes", section: "Items", name: "Runes & loot", also: "money shop discovery treasure",
    match: /rune(?! of the strong)|item discovery|treasure|shop|discover/, not: /reduced/ },
  { id: "allies", section: "Items", name: "Any team effect", also: "allies co-op party support",
    match: /all(y|ies)\b|nearby allies/, not: /attack boost from/ },
];

// Where each goal is listed, in order: what a build can be about first, plain attributes and weapon types last
const SECTIONS = {
  Damage: ["attack", "sustained", "burst", "perFp", "physical", "magic", "fire", "lightning", "holy", "affinity", "weaponSkill", "sorcery", "incantation", "ranged"],
  "Big hits": ["strike", "charged", "jump", "guardCounter", "crit", "counter", "moveAttacks", "roar"],
  "Ailments & stagger": ["bleed", "frost", "poison", "rot", "sleep", "madness", "deathBlight", "afflicted", "stance"],
  "Ultimate, skill & kit": ["ultimate", "ultPower", "skill", "skillPower", "kit", "summons", "startWeapon"],
  "How you fight": ["trade", "guard", "fullHp", "lowHp", "fastAttacks", "onKill", "dodge", "stealth"],
  "Throwables & items": ["pots", "knives", "stones", "perfume", "throwing", "grease", "tears", "startItems"],
  Survive: ["ehp", "hp", "heal", "defense", "elemental", "poise", "resist"],
  "FP & stamina": ["fp", "fpRegen", "stamina", "staminaRegen"],
  Team: ["allyHeal", "allyBuff", "debuff", "aggro", "allies"],
  "Runes & growth": ["runes", "snowball"],
};
const sectionOf = (id, fallback) => Object.keys(SECTIONS).find((s) => SECTIONS[s].includes(id)) ?? fallback;
const place = (id) => { const i = Object.values(SECTIONS).flat().indexOf(id); return i < 0 ? Infinity : i; };

export const CATEGORIES = Object.freeze([
  ...RULES.slice().sort((x, y) => (place(x.id) === place(y.id) ? 0 : place(x.id) - place(y.id))).map((r) => Object.freeze({ ...r, section: sectionOf(r.id, r.section) })),
  ...WEAPONS.map(([id, name, re]) => Object.freeze({
    id: `weapon.${id}`, dim: "dmg", section: "Weapon types", name, also: "weapon",
    match: new RegExp(`\\b(${re})\\b`), not: /dormant power helps discover/,
  })),
]);

export const categoryById = (id) => CATEGORIES.find((c) => c.id === id) ?? null;

/** Effect name as the rules see it: no "[Nightfarer] " prefix or " (MMV)" suffix, lower case. */
const plainName = (e) => e.name.replace(/^\[[^\]]+\]\s*/, "").replace(/\s*\(MMV\)$/, "").toLowerCase();

const memberCache = new WeakMap();
/** Every effect in the category (all Nightfarers, MMV included). Curses never count. */
export function categoryEffects(gd, category) {
  let cache = memberCache.get(gd);
  if (!cache) memberCache.set(gd, (cache = new Map()));
  if (!cache.has(category.id)) {
    const list = gd.effectsByKey.filter((e) => {
      if (!e || e.unknown || e.type === EffectType.Debuff) return false;
      const name = plainName(e);
      if (category.test ? !category.test(e, name) : !category.match.test(name)) return false;
      if ( category.not && category.not.test(name)) return false;
      const v = category.dim && effectValue(e)?.[category.dim];
      return !(v < 0);
    });
    cache.set(category.id, list);
  }
  return cache.get(category.id);
}

/** Categories `effect` belongs to. */
export const categoriesOf = (gd, effect) => CATEGORIES.filter((c) => categoryEffects(gd, c).includes(effect));

/** How much ONE effect is worth within a category, relative to a typical effect (1), or null when unknown. */
export function memberStrength(category, effect) {
  const known = effectValue(effect);
  if (known?.worth?.[category.id] !== undefined) return known.worth[category.id];
  if (!category.dim) return null;
  const v = known?.[category.dim];
  return typeof v === "number" ? DIMENSIONS[category.dim].weigh(v) * (category.share?.(plainName(effect)) ?? 1) : null;
}

/** Ways to count effects that only work in some situations (after a kill, vs afflicted enemies ...). */
export const SITUATIONAL = {
  full: { label: "Full", factor: 1, title: "Situational boosts count at full strength, whatever they need" },
  half: { label: "Half", factor: 0.5, title: "Situational boosts count at half strength. Boosts against an ailment only when the attack or relics inflict it" },
  off: { label: "Ignore", factor: 0, title: "Situational boosts don't count" },
};

/**
 * Scoring weight per member effect for one wanted category: the category's priority weight times the effect's
 * strength (1 when unknown), times the situational factor for effects that need a situation.
 * Returns [{ effect, weight, exact }] for the given members; exact = the weight already reflects its strength
 * (the search then skips its generic "weaker level" discount).
 */
export function categoryWeights(category, members, priorityWeight, situational = "half") {
  const factor = SITUATIONAL[situational]?.factor ?? 0.5;
  const out = [];
  for (const effect of members) {
    const s = memberStrength(category, effect);
    const cond = effectValue(effect)?.cond;
    const w = priorityWeight * (s ?? 1) * (cond ? factor : 1);
    if (w > 0) out.push({ effect, weight: w, exact: s !== null });
  }
  return out;
}
