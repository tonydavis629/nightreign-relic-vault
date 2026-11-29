import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { METRICS, vitals, attackRows, collectModifiers, describeModifier, explainAttack, overTime, rankRows } from "../public/js/combat.js";
import { aimStrengths, effectStrengths, planTargets, sliceOf } from "../public/js/targets.js";
import { searchEntries } from "../public/js/builds.js";
import { findCombos } from "../public/js/balance.js";
import { categoryById } from "../public/js/categories.js";
import { runSearch } from "../public/js/combo-core.js";
import { Color } from "../public/js/game-data.js";
import { loadGameData, makeRelic } from "./helpers.mjs";

const gd = loadGameData({ mmv: true });
const load = (name) => JSON.parse(readFileSync(new URL(`../public/data/combat-${name}.json`, import.meta.url)));
const data = load("vanilla");
const WYLDER = 0, RECLUSE = 6;

/** Relic effects by name, as they sit on a relic: the game's id plus the app's effect. */
const relic = (...names) => names.map((n) => {
  const id = Object.keys(data.effects).map(Number).concat(Object.keys(data.startArts).map(Number)).filter((i) => i >= 6000000 && i < 8000000 && gd.effectFromId(i).name === n).pop();
  assert.ok(id, `no game data for ${n}`);
  return { id, effect: gd.effectFromId(id) };
});
const run = (nf, names = [], situational = 0) => attackRows(gd, data, nf, relic(...names), situational).rows;
const find = (rows, name, move) => {
  const r = rows.find((x) => x.name === name && x.move === move);
  assert.ok(r, `${name} · ${move}`);
  return r;
};
const ratio = (nf, names, name, move, field = "damage", situational = 0) => find(run(nf, names, situational), name, move)[field] / find(run(nf), name, move)[field];
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-3, `${msg ?? ""} ${a} vs ${b}`);

test("both data files have what the page needs", () => {
  for (const name of ["vanilla", "mmv"]) {
    const d = load(name);
    assert.equal(Object.keys(d.heroes).length, 10);
    assert.ok(d.weapons.length > 500 && d.spells.length > 100 && Object.keys(d.effects).length > 300, name);
    for (const w of d.weapons) if (w.mv) assert.ok(d.movesets[w.mv], `${w.n} ${w.mv}`);
    for (const moves of Object.values(d.movesets)) for (const m of moves) assert.ok(m.t > 0.2 && m.t < 15 && m.h.length, JSON.stringify(m));
    for (const s of d.spells) for (const c of s.c) assert.ok(c.t > 0.2 && c.h.every((h) => h.f), s.n);
  }
});

test("attack power at level 15: base x upgrade x (1 + scaling), by hand for Wylder's Greatsword", () => {
  // 80 x 1.79; Strength 50 and Dexterity 40 on the 24/49/74/99 -> 96/168/216/240 curve, scaling 54 and 44
  const str = 1.68 + (2.16 - 1.68) * (1 / 25), dex = 0.96 + (1.68 - 0.96) * (16 / 25);
  const r = find(run(WYLDER), "Wylder's Greatsword", "R1 chain");
  near(r.ar, 80 * 1.79 * (1 + 0.54 * str + 0.44 * dex), "attack power");
  near(r.damage, r.ar * (1 + 1.01 + 1.02 + 1.1), "four swings");
  near(r.rate, r.damage / r.time);
  assert.ok(r.dps <= r.rate + 1e-9, "stamina can only hold it back");
  assert.ok(!run(RECLUSE).some((x) => x.name === "Wylder's Greatsword"), "only its own Nightfarer gets it");
});

test("a relic boost only counts for the attacks it applies to", () => {
  const gs = ["Wylder's Greatsword"];
  near(ratio(WYLDER, ["Physical Attack Up +3"], ...gs, "R1 chain"), 1.105);
  near(ratio(WYLDER, ["Fire Attack Power Up +4"], ...gs, "R1 chain"), 1, "no fire on it");
  near(ratio(RECLUSE, ["Fire Attack Power Up +4"], "Giantsflame Take Thee", "Incantation"), 1.12);
  near(ratio(RECLUSE, ["Improved Giants' Flame Incantations"], "Giantsflame Take Thee", "Incantation"), 1.12);
  near(ratio(RECLUSE, ["Improved Giants' Flame Incantations"], "Catch Flame", "Incantation"), 1, "another school");
  near(ratio(RECLUSE, ["Improved Giants' Flame Incantations"], "Comet", "Sorcery"), 1);
  near(ratio(WYLDER, ["Improved Guard Counters"], ...gs, "R1 chain"), 1);
  assert.ok(ratio(WYLDER, ["Improved Guard Counters"], ...gs, "Guard counter") > 1.1);
  const initial = ratio(WYLDER, ["Improved Initial Standard Attack"], ...gs, "R1 chain");
  assert.ok(initial > 1.02 && initial < 1.06, `only the first of four swings: ${initial}`);
  near(ratio(WYLDER, ["Improved Katana Attack Power"], ...gs, "R1 chain"), 1);
  near(ratio(WYLDER, ["Improved Katana Attack Power"], "Uchigatana", "R1 chain"), 1.09);
});

test("stacking, attributes and situational boosts", () => {
  near(ratio(RECLUSE, ["Improved Giants' Flame Incantations", "Improved Giants' Flame Incantations"], "Giantsflame Take Thee", "Incantation"),
    relic("Improved Giants' Flame Incantations")[0].effect.stacks ? 1.12 ** 2 : 1.12);
  assert.ok(ratio(WYLDER, ["Strength +3"], "Wylder's Greatsword", "R1 chain", "ar") > 1.004);
  assert.equal(attackRows(gd, data, WYLDER, relic("Strength +3"), 0).stats[3], 53);
  const hit = ["Taking attacks improves attack power"], gs = ["Wylder's Greatsword", "R1 chain"];
  near(ratio(WYLDER, hit, ...gs, "damage", 0), 1, "ignored");
  near(ratio(WYLDER, hit, ...gs, "damage", 1), 1.15, "full");
  near(ratio(WYLDER, hit, ...gs, "damage", 0.5), 1.075, "half");
  // Scholar's Dexterity swap, from the game's own table
  const scholar = attackRows(gd, data, 8, relic("[Scholar] Improved Endurance and Dexterity, Reduced Intelligence and Arcane"), 0);
  assert.deepEqual(scholar.stats, [41, 20, 31, 14, 58, 24, 15, 30]);
  // A curse that builds rot on yourself is not rot on your attacks; "Attacks Inflict Rot" is
  const rot = (names) => find(run(WYLDER, names, 1), "Wylder's Greatsword", "R1 chain").buildup;
  assert.equal(rot([]), 0);
  // Built up by the attack's own hits, so a greatsword gets some of it, not the top tier, situational or not
  const successive = (s) => ratio(WYLDER, ["Successive Attacks Boost Attack Power"], ...gs, "damage", s);
  assert.ok(successive(1) > 1.005 && successive(1) < 1.09, `${successive(1)}`);
  near(successive(0), successive(1), "not a situation");
  for (const m of Object.entries(data.effects)) {
    const name = gd.effectFromId(Number(m[0]))?.name ?? "";
    if (m[1].some((x) => x.sb)) assert.match(name, /^Attacks Inflict|^Attack/i, name);
  }
  // Another Nightfarer's effects do nothing
  const other = gd.effectsByKey.find((e) => e?.nightfarer === 3);
  const id = Object.keys(data.effects).map(Number).find((i) => gd.effectFromId(i) === other) ?? 0;
  assert.equal(collectModifiers(gd, data, [{ id, effect: other }], WYLDER, 1).length, 0);
});

test("a relic can put a skill on the starting armament only", () => {
  const rows = run(WYLDER, ["Changes compatible armament's skill to Hoarfrost Stomp at start of expedition"]);
  assert.ok(rows.some((r) => r.name === "Wylder's Greatsword" && r.move === "Hoarfrost Stomp"));
  assert.ok(!run(WYLDER).some((r) => r.name === "Wylder's Greatsword" && r.move === "Hoarfrost Stomp"));
});

test("spells: the wind-up is shorter with more Dexterity", () => {
  const time = (dex) => {
    const d = { ...data, heroes: { ...data.heroes, 6: { ...data.heroes[6], s: data.heroes[6].s.map((v, i) => (i === 4 ? dex : v)) } } };
    return attackRows(gd, d, RECLUSE, [], 0).rows.find((r) => r.name === "Comet" && r.move === "Sorcery").time;
  };
  assert.ok(time(10) > time(40) && time(40) > time(70));
  near(time(70), time(99), "capped at 70");
});

test("ranking: filters, one row per weapon and attack, and no rate for attacks that need a set-up", () => {
  const rows = run(WYLDER);
  for (const metric of Object.keys(METRICS)) {
    const top = rankRows(rows, { metric }, 30);
    assert.ok(top.length >= 3, metric);
    assert.ok(top.every((r, i) => i === 0 || r.value <= top[i - 1].value), metric);
    assert.equal(new Set(top.map((r) => `${r.name}|${r.move}`)).size, top.length, metric);
  }
  assert.ok(!rankRows(rows, { metric: "dps" }, 500).some((r) => /guard counter|jump|running/i.test(r.move)));
  assert.ok(rankRows(rows, { metric: "burst", text: "guard counter" }).length);
  assert.ok(rankRows(rows, { kind: "sorcery" }).every((r) => r.kind === "sorcery"));
  assert.ok(rankRows(rows, { element: "2" }).every((r) => r.elements[2] >= r.damage * 0.4));
  assert.ok(rankRows(rows, { type: "Katana" }).every((r) => r.type === 13));
  assert.ok(rankRows(rows, { metric: "guard" }).every((r) => r.negation.length === 5));
});

test("explain: each boost's own share, what it applies to, and what does nothing", () => {
  const effects = relic("Improved Giants' Flame Incantations", "Improved Giants' Flame Incantations", "Fire Attack Power Up +4", "Physical Attack Up +3", "Faith +3")
    .map((e, i) => ({ ...e, source: { name: `Relic ${i}` } }));
  const rows = attackRows(gd, data, RECLUSE, effects, 0).rows;
  const id = rows.find((r) => r.name === "Giantsflame Take Thee" && r.move === "Incantation").id;
  const x = explainAttack(gd, data, RECLUSE, effects, 0, id);
  near(x.row.damage, rows.find((r) => r.id === id).damage, "same number as the list");
  near(x.bare.damage, find(run(RECLUSE), "Giantsflame Take Thee", "Incantation").damage);
  const of = (name) => x.boosts.find((b) => b.effect.name === name);
  near(of("Fire Attack Power Up +4").damage, 1.12);
  assert.equal(of("Improved Giants' Flame Incantations").copies, 2);
  assert.deepEqual(of("Improved Giants' Flame Incantations").sources.map((s) => s.name), ["Relic 0", "Relic 1"]);
  assert.deepEqual(of("Improved Giants' Flame Incantations").text, [{ gives: "+12% damage", to: "Giants' Flame incantations", when: "" }]);
  assert.ok(of("Faith +3").damage > 1 && of("Faith +3").damage < 1.05, "through spell power");
  assert.deepEqual(x.unused.map((b) => b.effect.name), ["Physical Attack Up +3"]);
  near(x.row.hits.reduce((sum, h) => sum + h.damage * h.n, 0), x.row.damage, "the hits add up");
  assert.ok(x.boosts.every((b, i) => i === 0 || b.damage <= x.boosts[i - 1].damage));
});

test("explain: every attack in the list can be opened, for every Nightfarer", () => {
  for (const nf of Object.keys(data.heroes).map(Number)) {
    const effects = relic("Strength +3", "Physical Attack Up +3").map((e) => ({ ...e, source: { name: "R" } }));
    const rows = attackRows(gd, data, nf, effects, 0.5).rows;
    assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, "ids are unique");
    for (const r of rows.filter((_, i) => i % 97 === 0)) {
      const x = explainAttack(gd, data, nf, effects, 0.5, r.id);
      near(x.row.damage, r.damage, r.id);
      assert.ok(x.bare, r.id);
    }
  }
});

test("modifiers are described in words", () => {
  const say = (name) => Object.entries(data.effects).filter(([i]) => gd.effectFromId(Number(i))?.name === name && Number(i) >= 6000000)[0][1].map((m) => describeModifier(gd, data, m));
  assert.equal(say("Physical Attack Up +3")[0].gives, "+10.5% physical damage");
  assert.equal(say("Improved Initial Standard Attack")[0].to, "the first swing of a chain");
  assert.equal(say("Improved Katana Attack Power")[0].to, "katana attacks");
  assert.equal(say("Strength +3")[0].gives, "Strength +3");
});

test("spell power matches the published numbers for Wylder at level 1 (Intelligence 2)", () => {
  const d = { ...data, heroes: { 0: { n: "Wylder", s: [8, 4, 3, 5, 4, 2, 2, 10] } } };
  // Base-rarity spell power: Carian Regal Scepter 145 (legendary only, so no upgrades to undo)
  const only = { ...d, weapons: d.weapons.filter((w) => w.n === "Carian Regal Scepter") };
  assert.equal(Math.floor(attackRows(gd, only, 0, [], 0).rows.find((r) => r.kind === "sorcery").power * 100), 145);
});

const rows0 = (nf) => attackRows(gd, data, nf, [], 0).rows;
test("what a Nightfarer is bad at is not listed, unless asked for or there is nothing else", () => {
  const kinds = (nf) => new Set(rows0(nf).filter((r) => r.suited && r.spell).map((r) => r.kind));
  assert.deepEqual([...kinds(3)], ["sorcery"], "Duchess");
  assert.deepEqual([...kinds(6)].sort(), ["incantation", "sorcery"], "Recluse");
  assert.deepEqual([...kinds(5)], ["incantation"], "Revenant");
  assert.equal(kinds(0).size, 0, "Wylder");
  const top = rankRows(run(3), {}, 30);
  assert.ok(top.length && top.every((r) => r.suited && r.kind !== "incantation"));
  assert.ok(rankRows(run(3), { text: "Lightning Spear" }).length, "by name");
  assert.ok(rankRows(run(0), { kind: "incantation" }).length, "by kind, when none suits");
});

/** Relics with one effect each, in every colour. */
const rack = (...names) => names.flatMap((n) => [102, 103, 104, 105].map((itemId) => { const e = relic(n)[0]; return { ...makeRelic(gd, itemId, e.effect), effectIds: [e.id], isDeep: false }; }));
const context = (nf, relics) => ({ relics, vessels: gd.nightfarers[nf].vessels, pool: [...new Map(relics.flatMap((r) => r.effects.flat().map((effect, i) => [r.effectIds[i], { id: r.effectIds[i], effect }]))).values()] });
const planned = (nf, ids, relics = rack("Physical Attack Up +3", "Magic Attack Power Up +2", "Improved Sorceries")) =>
  planTargets(gd, data, nf, ids.map((id, i) => ({ id, rank: 3 + i, exclude: [] })), [], 0.5, context(nf, relics));

test("damage goals aim at the attacks that end up strongest", async () => {
  assert.deepEqual(sliceOf("attack"), { metric: "dps", kit: "kit" });
  assert.deepEqual(sliceOf("weapon.katana"), { metric: "dps", type: "Katana" });
  assert.equal(sliceOf("runes"), null);
  assert.ok(sliceOf("hp").vital);
  const wylder = await planned(WYLDER, ["attack"]);
  assert.ok(wylder.every((p) => p.groups[0].rows.every((r) => !r.spell)), "no spells for Wylder");
  assert.ok(!wylder[0].extra && wylder[0].groups[0].rows.length > 1, "a kind of weapon first: a run hands out its weapons");
  assert.ok(wylder.every((p) => p.groups[0].rows.length > 1 || p.groups[0].rows[0].weapon?.h || p.groups[0].rows[0].spell), "single weapons only for the starting armament");
  assert.ok(wylder.some((p) => p.label === "Weapons in general") && wylder.some((p) => p.label.startsWith("Wylder's Greatsword")));
  const duchess = await planned(3, ["attack"]);
  assert.ok(duchess.every((p) => p.groups[0].rows.every((r) => r.kind !== "incantation")));
  assert.ok(duchess.some((p) => p.label === "Sorceries in general"));
  for (const [nf, own] of [[1, "Guardian's Halberd"], [2, "Ironeye's Bow"], [4, "Raider's Greataxe"], [7, "Executor's Blade"], [8, "Scholar's Thrusting Sword"]]) {
    assert.ok((await planned(nf, ["attack"])).some((p) => p.label.startsWith(own)), own);
  }
  assert.ok(!(await planned(RECLUSE, ["attack"])).some((p) => p.label.includes("Staff")), "nobody builds for hitting with a staff");
  assert.ok((await planned(3, ["incantation"]))[0].groups[0].rows.every((r) => r.kind === "incantation"), "asked for by name");
  // The relics decide: with boosts for one school, its spells move up
  const carian = await planned(3, ["sorcery"], rack("Improved Carian Sword Sorcery", "Vigor +3"));
  assert.match(carian[0].label, /Carian|Adula/);
  // The same attacks serve both
  const both = await planned(RECLUSE, ["fire", "sorcery"]);
  assert.ok(both.every((p) => p.groups.length === 1 && p.groups[0].rows.every((r) => r.kind === "sorcery" && r.elements[2] > 0)));
  assert.deepEqual((await planned(WYLDER, ["attack", "stance"]))[0].groups.map((g) => g.cats.map((c) => c.id)), [["attack", "stance"]]);
  assert.equal((await planned(WYLDER, ["weapon.katana", "weapon.dagger"]))[0].groups.length, 2, "no attack is both");
  // A picked attack is kept
  const id = run(3).find((r) => r.name === "Comet").id;
  const picked = await planTargets(gd, data, 3, [{ id: "attack", rank: 9, exclude: [], target: { id, name: "Comet" } }], [], 0);
  assert.deepEqual(picked.map((p) => p.groups[0].rows.map((r) => r.name)), [["Comet"]]);
});

test("an attribute swap on the relics opens up the weapon types its stats suit, as a plan that wears it", async () => {
  const REVENANT = 5, swap = "[Revenant] Improved Strength, Reduced Faith";
  assert.ok((await planned(REVENANT, ["attack"], rack("Physical Attack Up +3"))).every((p) => !p.needs));
  const opened = (await planned(REVENANT, ["attack"], rack("Physical Attack Up +3", swap))).find((p) => p.needs);
  assert.equal(opened.needs.effect.name, swap);
  assert.ok(opened.groups[0].rows.length > 1 && opened.groups[0].rows.every((r) => !r.suited), "a kind of weapon, out of reach without it");
  assert.match(opened.label, /Improved Strength, Reduced Faith/);
  // Faith instead of Intelligence doesn't make Duchess better than her sorceries
  const duchess = await planned(3, ["attack"], rack("Physical Attack Up +3", "Magic Attack Power Up +2", "[Duchess] Improved Mind and Faith, Reduced Intelligence"));
  assert.ok(duchess.every((p) => p.groups[0].rows.every((r) => r.kind !== "incantation")));
});

test("throwables: their own boosts, and more of them to throw", async () => {
  const relics = rack("Improved Throwing Pot Damage +1", "Fire Attack Power Up +4", "Improved Sorceries");
  const [plan] = await planned(WYLDER, ["pots"], relics);
  assert.equal(plan.label, "Throwing pots");
  const { pool } = context(WYLDER, relics);
  const [aim] = aimStrengths(gd, data, WYLDER, plan, plan.groups[0].cats, [], pool, 0);
  const of = (n) => aim.strengths.get(gd.effectsByKey.find((e) => e?.name === n));
  near(of("Improved Throwing Pot Damage +1"), Math.log(1.3) / Math.log(1.05));
  near(of("Fire Attack Power Up +4"), Math.log(1.12) / Math.log(1.05) / 4, "one kind of pot in four");
  assert.equal(of("Improved Sorceries"), undefined);
});

test("stance-breaking is valued by poise damage, in general plans by the average", async () => {
  const relics = rack("Physical Attack Up +4", "Improved Stance-Breaking when Two-Handing", "Improved Katana Attack Power");
  const plan = (await planned(WYLDER, ["attack", "stance"], relics)).find((p) => p.key === "any:weapon");
  const { pool } = context(WYLDER, relics);
  const [attack, stance] = aimStrengths(gd, data, WYLDER, plan, plan.groups[0].cats, [], pool, 0);
  const of = (g, name) => g.strengths.get(gd.effectsByKey.find((e) => e?.name === name)) ?? 0;
  assert.ok(of(stance, "Improved Stance-Breaking when Two-Handing") >= 0 && of(stance, "Physical Attack Up +4") === 0);
  assert.ok(of(attack, "Physical Attack Up +4") > 1.5, "helps nearly every weapon");
  assert.ok(of(attack, "Improved Katana Attack Power") < 0.4, "helps one weapon type of many");
});

test("Improved Melee Attack Power counts for weapon hits only", () => {
  near(ratio(WYLDER, ["Improved Melee Attack Power"], "Wylder's Greatsword", "R1 chain"), 1.06);
  near(ratio(3, ["Improved Melee Attack Power"], "Comet", "Sorcery"), 1);
});

test("effects are worth what they add to that attack", () => {
  const comet = run(3).find((r) => r.name === "Comet" && r.move === "Sorcery").id;
  const pool = relic("Lightning Attack Power Up +4", "Magic Attack Power Up +4", "Intelligence +3", "Physical Attack Up +4", "Improved Giants' Flame Incantations");
  const s = effectStrengths(gd, data, 3, [], pool, 0, comet);
  const of = (name) => s.get(gd.effectsByKey.find((e) => e?.name === name));
  assert.equal(of("Lightning Attack Power Up +4"), undefined);
  assert.equal(of("Physical Attack Up +4"), undefined);
  near(of("Magic Attack Power Up +4"), Math.log(1.12) / Math.log(1.05));
  assert.ok(of("Intelligence +3") > 0 && of("Intelligence +3") < 1);
  const cats = [{ id: "attack", rank: 9, exclude: [] }];
  const build = { wanted: [], avoid: [], categories: cats, situational: "half" };
  const { entries } = searchEntries(gd, build, () => [], [{ cats, strengths: s }]);
  assert.deepEqual(entries.map((e) => gd.effectByKey(e.effectKey).name).sort(), ["Intelligence +3", "Magic Attack Power Up +4"]);
});

test("conditions that can't hold for an attack don't count", () => {
  const gs = ["Wylder's Greatsword", "R1 chain"];
  near(ratio(WYLDER, ["Improved Attack Power with 3+ Hammers Equipped"], ...gs, "damage", 1), 1, "3+ hammers on a greatsword");
  near(ratio(WYLDER, ["Improved Attack Power with 3+ Greatswords Equipped"], ...gs, "damage", 1), 1.2);
  const blood = "Attack power up when facing poison-afflicted enemy +2";
  near(ratio(WYLDER, [blood], ...gs, "damage", 0.5), 1, "nothing here inflicts poison");
  near(ratio(WYLDER, [blood], ...gs, "damage", 1), 1.2, "counted in full");
  const poison = data.weapons.find((w) => w.st?.[0] && w.mv && !w.h);
  // An attack that poisons the boss itself counts the boost for as long as the poison is on (Fulghor: no resistance above 154)
  const on = find(run(WYLDER, [blood], 0.5), poison.n, "R1 chain").ailment;
  assert.ok(on.procs >= 1 && on.uptime > 0.5 && on.uptime < 1, JSON.stringify(on));
  near(ratio(WYLDER, [blood], poison.n, "R1 chain", "damage", 0.5), 1 + 0.2 * on.uptime, poison.n);
  // A boss immune to poison: never poisoned, no boost
  const immune = { ...data, enemy: Object.keys(data.enemies.list).find((k) => data.enemies.list[k].r[0] >= 999) };
  const rows = (names) => find(attackRows(gd, immune, WYLDER, relic(...names), 0.5).rows, poison.n, "R1 chain").damage;
  near(rows([blood]) / rows([]), 1, "immune to poison");
});

test("max HP from Vigor, as the game's curve gives it", () => {
  const RAIDER = 4; // Vigor 56
  const hp = (names) => vitals(gd, data, RAIDER, relic(...names), 0).hp;
  near(hp([]), 1080 + (1580 - 1080) * (6 / 25));
  near(hp(["Vigor +3"]) - hp([]), 60);
  assert.ok(hp(["Increased Maximum HP"]) > hp([]));
  const shields = (situational) => vitals(gd, data, RAIDER, relic("Max HP Up with 3+ Greatshields Equipped"), situational).hp;
  near(shields(0.5), hp([]), "nobody is holding three greatshields");
  assert.ok(shields(1) > hp([]));
});

test("importance: combos are ordered by how well they match the mix of goals", async () => {
  const RAIDER = 4;
  const game = (name) => relic(name)[0];
  const make = (...names) => { const r = makeRelic(gd, 102, ...names.map((n) => game(n).effect)); return { ...r, effectIds: names.map((n) => game(n).id) }; };
  const relics = [make("Physical Attack Up +4"), make("Physical Attack Up +4"), make("Physical Attack Up +4"), ...[1, 2, 3].map(() => make("Vigor +3", "Increased Maximum HP"))];
  const build = (a, b, more) => ({ nightfarer: RAIDER, includeDeep: true, wanted: [], avoid: [], situational: "half", categories: [{ id: "strike", rank: a, exclude: [] }, { id: "hp", rank: b, exclude: [] }], ...more });
  const vessel = { name: "Three red", slots: [Color.Red, Color.Red, Color.Red, Color.Blue, Color.Blue, Color.Blue] };
  const find = (b) => findCombos({ gd, data, build: b, relics, vessels: [vessel], situational: 0.5, membersOf: () => [], search: async (input) => ({ ...runSearch(input), ms: 0 }) });
  const weapons = (r) => r.combos.find((c) => c.plan === r.around.find((x) => x.key === "any:weapon").plan); // attacks the physical relics help
  const counts = (c) => [c.relics.filter((r) => r?.effects[0][0].name.startsWith("Phys")).length, c.relics.filter((r) => r?.effects[0][0].name.startsWith("Vigor")).length];
  const r = await find(build(6, 6));
  const [p, v] = counts(weapons(r));
  assert.ok(p >= 1 && v >= 1 && p + v === 3, `a bit of both: ${p} + ${v}`);
  for (const s of weapons(r).shares.values()) assert.ok(s > 0.2 && s < 1);
  for (let k = 0; k < r.around.length; k++) assert.ok(r.combos[k].place === 0 && r.combos[k].fit >= (r.combos[k + 1].place ? 0 : r.combos[k + 1].fit), "best for each attack first, by match");
  // The slider moves the result its way, all the way at the ends
  assert.deepEqual(counts(weapons(await find(build(1, 12)))), [3, 0]);
  assert.deepEqual(counts(weapons(await find(build(12, 1)))), [0, 3]);
  let last = -1;
  for (const [a, b] of [[12, 1], [9, 3], [6, 6], [3, 9], [1, 12]]) {
    r.arrange(build(a, b)); // without searching again
    const [now] = counts(weapons(r));
    assert.ok(now >= last, "more important never gets less");
    last = now;
  }
  assert.equal(last, 3);
  // A goal's bar is measured against the strongest attack for it, even when the build goes for another
  const shares = (await find({ ...build(1, 12), categories: [{ id: "stance", rank: 1, exclude: [] }, { id: "attack", rank: 12, exclude: [] }] })).combos[0];
  assert.ok(shares.shares.get("attack") < 0.8, `${shares.shares.get("attack")}`);
  // Goals counted by effects list them, whichever goal was searched for first
  const counted = await findCombos({ gd, data, build: { ...build(6, 6), categories: [{ id: "strike", rank: 6, exclude: [] }, { id: "vigor", rank: 6, exclude: [] }] }, relics, vessels: [vessel], situational: 0.5, membersOf: (c) => (c.id === "vigor" ? [game("Vigor +3").effect] : []), search: async (input) => ({ ...runSearch(input), ms: 0 }) });
  assert.equal(counted.categories.find((c) => c.id === "vigor").members.length, 1);
  // A single effect counts next to the goals, by its own importance
  const fp = make("Mind +3");
  const wants = (rank) => ({ wanted: [{ effectKey: fp.effects[0][0].key, minStacks: 0, maxStacks: 1, rank }] });
  relics.push(fp);
  const has = (found) => weapons(found).relics.includes(fp);
  assert.ok(has(await find(build(12, 12, wants(1)))) && !has(await find(build(1, 1, wants(12)))));
});

test("goals for the same attacks pick the attack together, by importance", async () => {
  const best = async (a, b) => (await planTargets(gd, data, 4, [{ id: "attack", rank: a, exclude: [] }, { id: "stance", rank: b, exclude: [] }], [], 0, context(4, [])))[0].groups[0].rows[0];
  const [dps, both, stagger] = [await best(1, 12), await best(6, 6), await best(12, 1)];
  const poise = METRICS.poise.value;
  assert.ok(dps.dps >= both.dps && both.dps >= stagger.dps, `${dps.dps} ${both.dps} ${stagger.dps}`);
  assert.ok(poise(dps) <= poise(both) && poise(both) <= poise(stagger) && poise(dps) < poise(stagger));
});

test("attacks are ranked by several goals at once, by importance", () => {
  const rows = run(WYLDER);
  const goals = (w) => [{ fits: (r) => r.kind === "weapon" && !/guard counter/i.test(r.move), value: METRICS.dps.value, weight: w }, { fits: () => true, value: METRICS.poise.value, weight: 3 - w }];
  const top = (w) => rankRows(rows, { goals: goals(w) }, 10)[0];
  assert.ok(top(2.9).values[0] >= top(1.5).values[0] && top(1.5).values[0] >= top(0.1).values[0]);
  assert.ok(top(0.1).values[1] >= top(1.5).values[1] && top(1.5).values[1] >= top(2.9).values[1]);
});

test("single strike aims at the biggest hit, set-ups included", async () => {
  const plan = await planned(4, ["strike"]);
  assert.ok(plan[0].groups[0].rows.every((r) => r.best > 0 && !r.spell));
  assert.ok(plan.some((p) => p.label.startsWith("Raider's Greataxe")));
});

test("knife boosts stay with thrown items, whatever number a modded weapon carries", () => {
  const mmv = load("mmv");
  const shield = attackRows(gd, mmv, WYLDER, [], 0).rows.find((r) => r.name === "Carian Thrusting Shield" && r.move === "Two-handed R1 chain");
  const knife = relic("Improved Throwing Knife Damage +1");
  assert.ok(Math.abs(attackRows(gd, mmv, WYLDER, knife, 0).rows.find((r) => r.id === shield.id).damage - shield.damage) < 1e-6);
});

test("every way to measure attacks is a goal", async () => {
  for (const [k, m] of Object.entries(METRICS)) assert.ok(categoryById(m.trait) && (k === "guard" || sliceOf(m.trait).metric === k), k);
  for (const id of ["charged", "jump", "guardCounter", "sustained", "burst", "perFp", "bleed", "frost"]) {
    assert.ok((await planned(WYLDER, [id])).length, id);
  }
  const counters = (await planned(WYLDER, ["guardCounter"]))[0].groups[0].rows;
  assert.ok(counters.every((r) => /guard counter/i.test(r.move)));
  assert.ok((await planned(WYLDER, ["bleed"]))[0].groups[0].rows.every((r) => r.builds[2] > 0));
});

test("over a fight, FP runs out", () => {
  const rows = run(3);
  const magma = rows.find((r) => r.name === "Roiling Magma" && r.key === "tap"), slicer = rows.find((r) => r.name === "Carian Slicer" && r.key === "tap");
  assert.ok(magma.dps > slicer.dps && magma.sustained < slicer.sustained);
  const sword = find(run(WYLDER), "Wylder's Greatsword", "R1 chain");
  assert.ok(sword.sustained <= sword.dps + 1e-9, "weapons cost no FP, but stamina runs low over a fight too");
});

test("DPS over 10 seconds: stamina is paid up front and waited for, FP stops the attack", () => {
  const row = { time: 1, damage: 100, stamina: 30, fp: 0 };
  // 90 stamina: three uses, then wait a second for each next one (30 per second): 6 uses in 10 s
  const tired = overTime(row, 10, { bar: 90, regen: 30 }, 100);
  near(tired.dps, 60);
  assert.equal(tired.uses, 6);
  assert.equal(tired.limit, "stamina");
  // Stamina back for its hits (30) covers the cost: no waiting
  near(overTime(row, 10, { bar: 90, regen: 30 }, 100, 30).dps, 100);
  // 100 FP at 30 a use: three uses, then nothing
  const spell = overTime({ ...row, stamina: 0, fp: 30 }, 10, { bar: 90, regen: 30 }, 100);
  near(spell.dps, 30);
  assert.equal(spell.limit, "FP");
});

test("stamina relics raise the DPS of attacks that run out, and only those", () => {
  // "Improved Stamina Recovery" (+8 a second) has a relic id outside the range relic() looks in
  const id = Object.keys(data.effects).map(Number).find((i) => data.effects[i].some((m) => m.rg === 8));
  const regen = [{ id, effect: gd.effectFromId(id) }];
  const rows = run(WYLDER), faster = attackRows(gd, data, WYLDER, regen, 0).rows;
  const same = (r) => faster.find((x) => x.id === r.id);
  const limited = find(rows, "Wylder's Greatsword", "Two-handed charged R2");
  assert.equal(limited.limit, "stamina", `${limited.stamina} stamina per use`);
  assert.ok(rows.filter((r) => r.limit === "stamina").some((r) => same(r).dps > r.dps * 1.01), "faster recovery: more uses in 10 s");
  for (const r of rows.filter((x) => x.limit === null && x.dps > 0)) near(same(r).dps, r.dps, `${r.name} ${r.move} never runs short`);
});

test("defenses: damage taken, effective HP", () => {
  const v = (names) => vitals(gd, data, WYLDER, relic(...names), 0);
  near(v(["Improved Physical Damage Negation +2"]).taken[0], 0.88);
  near(v(["Improved Physical Damage Negation +2"]).ehp, v([]).hp / 0.88);
  near(v(["Improved Affinity Damage Negation +2"]).taken[2], 0.88);
  near(1 / v(["Poise +3"]).poise, 0.85);
});

test("per-kill buffs count at a typical run's kills, whatever the situational setting", () => {
  // Night Invaders: x1.07 per kill, compounding, 10 tiers in the game; counted at 3 kills
  for (const situational of [0, 0.5, 1]) near(ratio(WYLDER, ["Attack power up after defeating a Night Invader"], "Wylder's Greatsword", "R1 chain", "damage", situational), 1.07 ** 3, `situational ${situational}`);
  // Evergaol prisoners: x1.05 per kill, counted at 2
  near(ratio(WYLDER, ["Attack power permanently increased for each evergaol prisoner defeated"], "Wylder's Greatsword", "R1 chain", "damage", 0.5), 1.05 ** 2);
});

test("First R1 (repeated): the chain's first swing alone, the only hit Improved Initial Standard Attack boosts", () => {
  const rows = run(WYLDER);
  const chain = find(rows, "Dagger", "R1 chain"), first = find(rows, "Dagger", "First R1 (repeated)");
  assert.ok(first.time > 0 && first.time < chain.time);
  near(ratio(WYLDER, ["Improved Initial Standard Attack"], "Dagger", "First R1 (repeated)"), 1.15);
  assert.ok(ratio(WYLDER, ["Improved Initial Standard Attack"], "Dagger", "R1 chain") < 1.05, "a sixth of the chain");
});

test("successive attacks build up only as fast as the attack lands hits", async () => {
  const { successiveRate, pointsPerHit } = await import("../public/js/combat.js");
  const acc = [[17, 1.05, 1.5, 0.5], [30, 1.065, 1.5, 0.3], [45, 1.09, 1.5, 0.3]];
  const stamina = { bar: 1e9, regen: 0 };
  const dagger = { kind: "weapon", type: 1, key: "r1", time: 3, stamina: 0 };
  const colossal = { kind: "weapon", type: 7, key: "r1", time: 6, stamina: 0 };
  assert.equal(pointsPerHit(dagger), 6);
  assert.equal(pointsPerHit({ ...dagger, key: "r2u" }), 0, "a dagger's heavies don't count");
  assert.equal(pointsPerHit({ ...colossal, key: "r2" }), 14);
  const fast = successiveRate(acc, dagger, 6, 10, stamina); // a hit every 0.5s
  const slow = successiveRate(acc, colossal, 3, 10, stamina); // a hit every 2s
  assert.ok(fast > 1.04 && fast < 1.09, `fast ${fast}`);
  assert.ok(slow < 1.01, `slow ${slow}`);
  assert.equal(successiveRate(acc, { ...dagger, kind: "sorcery" }, 6, 10, stamina), 1);
});

test("a chain's final blow keeps its boost up for chains only, situational or not", () => {
  const finisher = ["[Undertaker] Attack power increased by landing the final blow of a chain attack"];
  const UNDERTAKER = 9;
  const chain = attackRows(gd, data, UNDERTAKER, [], 0).rows.find((r) => r.kind === "weapon" && r.key === "r1" && r.swings > 1);
  const r2 = attackRows(gd, data, UNDERTAKER, [], 0).rows.find((r) => r.kind === "weapon" && r.key === "r2u");
  near(ratio(UNDERTAKER, finisher, chain.name, chain.move, "damage", 0), 1.16, "chain");
  near(ratio(UNDERTAKER, finisher, r2.name, r2.move, "damage", 1), 1, "an R2 lands no final blow");
});

test("a non-stacking effect: a second copy of one strength does nothing, different strengths add up", () => {
  // Stamina back on landing hits: modelled, non-stacking, in strengths
  const [base, plus1] = relic("Stamina Recovery upon Landing Attacks", "Stamina Recovery upon Landing Attacks +1");
  assert.equal(base.effect.stacks, false);
  assert.equal(base.effect.group, plus1.effect.group);
  const n = (list) => collectModifiers(gd, data, list, WYLDER, 1).length;
  assert.equal(n([base, base]), n([base]), "two copies of one strength");
  assert.equal(n([base, plus1]), n([base]) + n([plus1]), "two strengths");
  // Partial HP Restoration upon Post-Damage Attacks works the same way (community stacking sheet)
  const partial = ["partialHpRestorationUponPostDamageAttacks", "partialHPRestorationUponPostDamageAttacksPlus1", "partialHPRestorationUponPostDamageAttacksPlus2"]
    .map((slug) => gd.effectsByKey.find((e) => e?.slug === slug));
  assert.ok(partial.every((e) => e.stacks === false && e.group === partial[0].group));
  assert.deepEqual(partial.map((e) => e.level), [0, 1, 2]);
});
