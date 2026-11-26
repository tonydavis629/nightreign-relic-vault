import assert from "node:assert/strict";
import { test } from "node:test";
import { archetypesOf } from "../public/js/archetypes.js";
import { fromStored, ownPriorities, searchEntries, signature, summary, toStored, wantsAnything } from "../public/js/builds.js";
import { CATEGORIES, categoryById, categoryEffects, categoryWeights, memberStrength } from "../public/js/categories.js";
import { buildSearch, runSearch } from "../public/js/combo-core.js";
import { combine, effectValue } from "../public/js/effect-values.js";
import { Color, EffectType } from "../public/js/game-data.js";
import { effectBySlug, loadGameData, makeRelic } from "./helpers.mjs";

const gd = loadGameData({ mmv: true });
const SCHOLAR = 8;
const red = { name: "Red x3", slots: [Color.Red, Color.Red, Color.Red, Color.Red, Color.Red, Color.Red] };
const named = (cat, name) => categoryEffects(gd, categoryById(cat)).some((e) => e.name === name);
const byName = (name) => gd.effectsByKey.find((e) => e && e.name === name);

test("categories: stable unique ids, never curses, every one has members", () => {
  const ids = CATEGORIES.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const c of CATEGORIES) {
    const members = categoryEffects(gd, c);
    assert.ok(members.length > 0, `${c.id} is empty`);
    assert.ok(members.every((e) => e.type !== EffectType.Debuff), `${c.id} has a curse`);
  }
});

test("categories: membership by name", () => {
  assert.ok(named("fire", "Fire Attack Power Up +3"));
  assert.ok(named("fire", "Fire Pots in possession at start of expedition"));
  assert.ok(!named("fire", "Fire Damage Negation Up"), "negation is Defense, not Fire");
  assert.ok(named("defense", "Fire Damage Negation Up"));
  assert.ok(named("throwing", "Improved Throwing Pot Damage +2"));
  assert.ok(named("weapon.katana", "Improved Attack Power with 3+ Katana Equipped"));
  assert.ok(named("weapon.greatsword", "Improved Greatsword Attack Power"));
  assert.ok(!named("weapon.greatsword", "Improved Curved Greatsword Attack Power"));
  assert.ok(!named("weapon.spear", "Changes compatible armament's incantation to Lightning Spear at start of expedition"));
  assert.ok(named("strength", "Strength +3"));
  assert.ok(!named("strength", "[Undertaker] Improved Mind and Faith, Reduced Strength"), "a stat swap that lowers it");
  assert.ok(named("bleed", "Attacks Inflict Blood Loss +2"));
  assert.ok(!named("bleed", "Improved Blood Loss Resistance"), "resistance is Defense");
});

test("categories: Attack power keeps to boosts that apply whatever the weapon or ailment", () => {
  assert.ok(named("attack", "Physical Attack Up +4"));
  assert.ok(named("attack", "Attack power up after defeating a Night Invader"));
  assert.ok(!named("attack", "Improved Throwing Pot Damage +2"));
  assert.ok(!named("attack", "Improved Attack Power with 3+ Spears Equipped"));
  assert.ok(!named("attack", "Improved Katana Attack Power"));
  assert.ok(!named("attack", "Attack power up when facing poison-afflicted enemy +2"));
  assert.ok(named("poison", "Attack power up when facing poison-afflicted enemy +2"));
});

test("categories: HP leaves out effects that lower it", () => {
  assert.ok(named("hp", "Vigor +3"));
  assert.ok(named("hp", "[Ironeye] Improved Vigor and Strength, Reduced Dexterity"));
  assert.ok(!named("hp", "[Wylder] Improved Mind, Reduced Vigor"));
  assert.ok(!named("hp", "Attack Boost [Lifeforms Born of Falling Stars]"));
});

test("effect values from the community sheet", () => {
  assert.deepEqual(effectValue(byName("Physical Attack Up +3")), { dmg: 0.105 });
  assert.equal(effectValue(byName("Physical Attack Up")).dmg, 0.04);
  assert.equal(effectValue(byName("Fire Attack Power Up +4")).dmg, 0.12);
  assert.deepEqual(effectValue(byName("Successive Attacks Boost Attack Power")), { dmg: 0.09, cond: true });
  // x1.07 per invader, compounding: counted at the 3 a run typically has
  assert.deepEqual(effectValue(byName("Attack power up after defeating a Night Invader")), { dmg: 0.2251 });
  assert.equal(effectValue(byName("Vigor +2")).hp, 40);
  assert.equal(effectValue(byName("Improved Poison Resistance +2")).res, 130);
  assert.equal(effectValue(byName("Improved Katana Attack Power")).dmg, 0.09);
  assert.equal(effectValue(byName("Improved Bow Attack Power")).dmg, 0.06);
  assert.equal(effectValue(byName("Improved Attack Power with 3+ Bows Equipped")).dmg, 0.1);
  assert.equal(effectValue(byName("Improved Attack Power with 3+ Katana Equipped")).dmg, 0.2);
  assert.equal(effectValue(byName("Dexterity +3")), null, "no known strength");
  // Damage multiplies; negation combines as 1 - prod(1 - v)
  assert.ok(Math.abs(combine("dmg", [0.1, 0.1]) - 0.21) < 1e-9);
  assert.ok(Math.abs(combine("neg", [0.1, 0.1]) - 0.19) < 1e-9);
});

test("member strength: Physical Attack Up +3 counts about twice a x1.05 effect; situational ones scale", () => {
  const attack = categoryById("attack");
  const p3 = byName("Physical Attack Up +3"), invader = byName("Successive Attacks Boost Attack Power");
  assert.ok(Math.abs(memberStrength(attack, p3) - Math.log(1.105) / Math.log(1.05)) < 1e-9);
  const w = (sit) => Object.fromEntries(categoryWeights(attack, [p3, invader], 2, sit).map((m) => [m.effect.name, m.weight]));
  assert.ok(w("full")[invader.name] > w("half")[invader.name]);
  assert.equal(w("off")[invader.name], undefined, "ignored");
  assert.equal(w("off")[p3.name], w("full")[p3.name], "always-on effects don't change");
});

test("search: in a category the stronger effect wins, and members add no stack requirements", () => {
  const attack = categoryById("attack");
  const p0 = byName("Physical Attack Up"), p4 = byName("Physical Attack Up +4"), invader = byName("Successive Attacks Boost Attack Power");
  const relics = [makeRelic(gd, 102, p0), makeRelic(gd, 102, invader), makeRelic(gd, 102, p4)];
  const members = categoryWeights(attack, [p0, p4, invader], 1, "half");
  const req = {
    nightfarer: SCHOLAR, selectedEffects: members.map((m) => m.effect), relics, deepRelics: [], enabledVessels: [{ ...red, slots: [Color.Red, Color.Blue, Color.Blue, Color.Blue, Color.Blue, Color.Blue] }],
    selectedEntries: members.map((m) => ({ effectKey: m.effect.key, minStacks: 0, maxStacks: 10, weight: m.weight, scoreOnly: true, exact: m.exact })),
  };
  const { input, relics: used } = buildSearch(gd, req);
  assert.equal(input.selected_effect_ranges.length, 0);
  assert.ok(input.exact_keys.includes(p4.key));
  // One red slot: the +4 relic must be the best pick
  const best = runSearch(input).combinations[0];
  assert.equal(used[best.idx6[0]].effects[0][0], p4);
  // With every slot open, all three are used, the +4 one weighing most
  const all = runSearch(buildSearch(gd, { ...req, enabledVessels: [red] }).input).combinations[0];
  assert.equal(all.idx6.slice(0, 3).filter((i) => i >= 0).length, 3);
});

test("search: an effect both wanted on its own and in a category scores with the higher weight", () => {
  const p4 = byName("Physical Attack Up +4");
  const req = {
    nightfarer: SCHOLAR, selectedEffects: [p4, p4], relics: [makeRelic(gd, 102, p4)], deepRelics: [], enabledVessels: [red],
    selectedEntries: [{ effectKey: p4.key, minStacks: 0, maxStacks: 10, weight: 3 }, { effectKey: p4.key, minStacks: 0, maxStacks: 10, weight: 0.5, scoreOnly: true, exact: true }],
  };
  const { input } = buildSearch(gd, req);
  assert.deepEqual(input.effect_weights, [[p4.key, 3]]);
  assert.equal(input.exact_keys, undefined, "the explicit entry's weight wins, so the level discount stays");
  assert.equal(input.selected_effect_ranges.length, 1);
});

test("builds: categories survive a save/load round trip", () => {
  const stored = {
    id: "c", name: "Cats", nightfarer: SCHOLAR, situational: "off",
    effects: [{ slug: "physicalAttackUp", min: 0, max: 10, priority: 3 }],
    categories: [{ id: "fire", priority: 2, exclude: ["firePotsInPossessionAtStartOfExpedition"] }, { id: "noSuchCategory", priority: 1 }],
  };
  assert.ok(effectBySlug(gd, "firePotsInPossessionAtStartOfExpedition"));
  const { build, missing } = fromStored(gd, stored);
  assert.equal(missing, 1);
  assert.equal(build.situational, "off");
  assert.deepEqual(build.categories, [{ id: "fire", rank: 2, exclude: [effectBySlug(gd, "firePotsInPossessionAtStartOfExpedition").key] }]);
  const again = fromStored(gd, JSON.parse(JSON.stringify(toStored(gd, build)))).build;
  assert.deepEqual(again, build);
  assert.equal(signature(again), signature(build));
  assert.equal(summary(build), "1 wanted · 1 goal");
  assert.ok(wantsAnything({ wanted: [], categories: build.categories }));
  assert.ok(!wantsAnything({ wanted: [], categories: [] }));
  // Old builds without categories default to half-strength situational boosts
  assert.equal(fromStored(gd, { id: "o", name: "Old", nightfarer: 0, effects: [] }).build.situational, "half");
});

const priorityBuild = (wanted, categories) => ({ wanted, categories, avoid: [], situational: "half" });
const allMembers = (c) => categoryEffects(gd, categoryById(c.id));
const weightsOf = (build) => {
  const { entries, effects } = searchEntries(gd, build, allMembers);
  const { input } = buildSearch(gd, { nightfarer: SCHOLAR, selectedEffects: effects, relics: [], deepRelics: [], enabledVessels: [red], selectedEntries: entries });
  const weights = new Map(input.effect_weights);
  return (name) => weights.get(byName(name).key) ?? 1;
};

test("own priority: a wanted effect leaves its trait, up or down, and the rest of the trait stays put", () => {
  const p2 = byName("Physical Attack Up +2");
  const cats = [{ id: "physical", rank: 5, exclude: [] }];
  const trait = weightsOf(priorityBuild([], cats));
  for (const rank of [1, 5, 12]) {
    const w = weightsOf(priorityBuild([{ effectKey: p2.key, minStacks: 0, maxStacks: 10, rank }], cats));
    const compare = (name) => Math.sign(Math.round((w(name) - trait(name)) * 1e6));
    const expected = Math.sign(5 - rank);
    assert.equal(compare("Physical Attack Up +2"), expected, `+2 at rank ${rank}`);
    assert.equal(compare("Physical Attack Up +4"), expected, `+4 counts as "+2 or stronger" at rank ${rank}`);
    assert.equal(compare("Physical Attack Up +1"), 0, "weaker levels stay with the trait");
    assert.ok(w("Physical Attack Up +4") > w("Physical Attack Up +2"), "stronger levels still score more");
  }
});

test("own priority: results still list the effect under its trait; required counts as rank 1", () => {
  const p0 = byName("Physical Attack Up"), p4 = byName("Physical Attack Up +4");
  const build = priorityBuild([{ effectKey: p0.key, minStacks: 1, maxStacks: 10, rank: 9 }], [{ id: "physical", rank: 5, exclude: [] }]);
  const { entries, categories } = searchEntries(gd, build, allMembers);
  assert.ok(categories[0].members.includes(p4));
  assert.equal(entries.filter((e) => !e.scoreOnly).length, 1);
  assert.equal(entries.find((e) => !e.scoreOnly).weight, 3);
  assert.equal(entries.filter((e) => e.effectKey === p4.key).length, 1, "scored once, not again by the trait");
  assert.equal(ownPriorities(gd, build.wanted).get(p4.key), build.wanted[0]);
});

test("own priority: an unrelated effect scores its plain priority", () => {
  const art = byName("Ultimate Art Auto Charge +1");
  const { entries } = searchEntries(gd, priorityBuild([{ effectKey: art.key, minStacks: 0, maxStacks: 10, rank: 5 }], []), allMembers);
  assert.deepEqual(entries.map((e) => [e.effectKey, e.weight]), [[art.key, 2]]);
});

test("damage negation counts by what it covers: physical above a single element", () => {
  const cat = categoryById("defense");
  const s = (n) => memberStrength(cat, byName(n));
  assert.ok(s("Improved Physical Damage Negation +2") > s("Improved Affinity Damage Negation +2"));
  assert.ok(s("Improved Affinity Damage Negation +2") > s("Improved Fire Damage Negation +2"));
});

test("filler effects only break ties when scaled down", () => {
  const p4 = byName("Physical Attack Up +4");
  const req = { nightfarer: SCHOLAR, selectedEffects: [p4], relics: [makeRelic(gd, 102, p4, byName("Vigor +1"))], deepRelics: [], enabledVessels: [red], selectedEntries: [{ effectKey: p4.key, minStacks: 0, maxStacks: 10, weight: 1, scoreOnly: true, exact: true }] };
  const points = (filler) => runSearch(buildSearch(gd, { ...req, ...(filler && { filler }) }).input).combinations[0].points;
  assert.ok(points() > points(0.1) && points(0.1) > 1 && points(0.1) < 1.05);
});

test("playstyles: every goal exists and has effects the Nightfarer can use", () => {
  for (let nf = 0; nf < 10; nf++) {
    const list = archetypesOf(nf);
    assert.ok(list.length >= 8, `${nf}`);
    for (const a of list) for (const [id, rank] of a.goals) {
      const c = categoryById(id);
      assert.ok(c && rank >= 1 && rank <= 12, `${a.name}: ${id}`);
      if (!a.shared) assert.ok(categoryEffects(gd, c).some((e) => e.nightfarer === undefined || e.nightfarer === nf), `${nf} ${a.name}: ${id}`);
    }
  }
});

test("goals: drawing aggro and avoiding it are opposites; allies are not self", () => {
  assert.ok(named("aggro", "Draw enemy attention while guarding") && !named("stealth", "Draw enemy attention while guarding"));
  assert.ok(named("stealth", "Less Likely to Be Targeted") && !named("aggro", "Less Likely to Be Targeted"));
  assert.ok(named("allyHeal", "Flask Also Heals Allies") && !named("heal", "Flask Also Heals Allies"));
  assert.ok(named("allyBuff", "Items confer effect to all nearby allies") && !named("allyBuff", "Attack Boost from Nearby Allies"));
  assert.ok(named("trade", "Taking attacks improves attack power"));
  assert.ok(named("kit", "[Raider] Duration of Ultimate Art extended") && !named("kit", "[Raider] Improved Arcane, Reduced Vigor"));
  const worth = (id, name) => memberStrength(categoryById(id), byName(name));
  assert.ok(worth("ultimate", "Defeating enemies fills more of the Art gauge +1") > worth("ultimate", "Ultimate Art Auto Charge +3"));
  assert.ok(worth("heal", "Partial HP Restoration upon Post-Damage Attacks +2") > worth("heal", "Continuous HP Recovery"));
});

test("playstyle goals: ult spam, skill spam, pots and the rest pick the right effects", () => {
  assert.ok(named("ultimate", "Ultimate Art Auto Charge +3") && named("ultimate", "Defeating enemies fills more of the Art gauge +1"));
  assert.ok(!named("ultimate", "[Raider] Duration of Ultimate Art extended") && named("ultPower", "[Raider] Duration of Ultimate Art extended"));
  assert.ok(named("skill", "Character Skill Cooldown Reduction +2") && named("skill", "[Wylder] +1 additional Character Skill use"));
  assert.ok(named("skillPower", "[Duchess] Improved Character Skill Attack Power") && !named("skillPower", "Character Skill Cooldown Reduction +2"));
  assert.ok(named("pots", "Fire Pots in possession at start of expedition") && named("pots", "Small Pouch in possession at start of expedition") && !named("pots", "Improved Throwing Knife Damage"));
  assert.ok(named("heal", "Continuous HP Recovery") && named("heal", "Improved Flask HP Restoration") && !named("heal", "HP Restoration upon Axe Attacks"));
  assert.ok(named("fpRegen", "Continuous FP Recovery") && named("fpRegen", "Reduced FP Consumption"));
  assert.equal(CATEGORIES[0].id, "attack");
  assert.ok(CATEGORIES.every((c) => c.section));
});
