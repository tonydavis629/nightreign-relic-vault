# Relic Vault

A local web app for **Elden Ring Nightreign** relics. It reads your save file (read-only), lets you browse
and search every relic, flags ones you can sell, and finds the best vessel + relic loadout for the effects
you want.

![Combo Finder](docs/combo.jpg)

## Run

Requires [Node.js](https://nodejs.org) 20+. No install step.

```
node server.mjs
```

On Windows you can double-click `Relic Vault.cmd` instead. It opens `http://localhost:5177` and loads your
save from `%APPDATA%\Nightreign\<SteamID>\NR0000.sl2`. The page updates on its own whenever the game saves.
You can also open or drag in any `.sl2` file.

Modded saves work too: `.co2` alt saves in the same folder (e.g. More Map Variations via ModEngine3) show up in
a save picker next to the normal one. `python -I scripts/extract-mmv-names.py` refreshes the names of effects
only MMV has (`public/data/mmv-names.json`); those are marked "(MMV)".

## Is it safe?

Yes. It never touches the game process or its memory, so Easy Anti-Cheat has nothing to detect. The save
file is only ever read, never written or locked, and the game keeps saving normally while it runs. Nothing
leaves your PC: the server only answers on localhost.

## Features

- Search all relics by name or effect, and filter by color or deep/normal.
- Relics are sorted like the in-game "Order Found", with the row and column where each one appears.
- Duplicate and outclassed relics are flagged, with a side-by-side "keep this one" comparison.
- NEW badges mark relics gained since your last visit.
- **Combo Finder**: pick a Nightfarer, then one of their builds, to get the 50 best loadouts across all of
  their vessels.
  - Builds can be created, renamed, duplicated and deleted, and every edit saves on its own.
  - A build is made of goals: DPS, big hits, ailments, stagger, Ultimate Art and skill spam, throwables, trading hits, survival,
    FP, healing and buffing the team, growth over a run, a weapon type and more. Each has an **importance slider**, and a bar
    shows what the build is made of (DPS 60%, Max HP 40%). Results are ordered by how well they match that mix: each goal is
    measured as a share of the most your relics could give it. Moving a slider reorders the results at once, and letting go
    searches again. An empty build offers ways people play that Nightfarer to start from.
  - Damage goals try every weapon, skill and spell the Nightfarer can use and keep the ones that end up strongest with the
    relics, next to weapons or spells in general (relics are picked before weapons drop) and the starting weapon. Goals that the
    same attack can serve (DPS + Stance-breaking) choose it together. Each relic effect is valued by what it adds to those
    attacks. An attack that needs an attribute swap is only offered when wearing the swap beats everything else. Any attack can
    be picked by hand in its details. Other goals count every effect that adds to them by its real strength from the community
    sheet. Situational boosts (after a kill, while a buff is up) count in full, at half (the default) or not at all; unless in
    full, boosts that need an ailment only count when the attack or the relics inflict it.
  - **Single effects** sit in the same list as goals: search for one (or press **+** next to it in a goal) and set its
    importance, or make it a **Must have**. Its own importance replaces the goal's for that effect. Each card says how much
    of the main goal it is worth giving up for it, and how the effect stacks.
  - Stacking effects that come in strengths (Physical Attack Up, +1 … +4) are one entry with a **Strength**
    slider (the minimum level; stronger ones count too) and a stack range.
  - Effects whose strengths add up but never stack with themselves (Defeating enemies fills more of the Art
    gauge, +1, +2) get an importance per strength. A second copy of the same strength counts once.
  - Avoided effects (usually curses) are **Blocked** or count against a combo by a slider, plus a penalty for
    curses that aren't listed. A curse whose copies add up can be capped at **Max 1** (one copy allowed, never two).
  - Results found this visit come back at once when you return to a build, as long as it and your relics haven't changed.
  - Each result shows how far every goal gets, and which single effects it has.
  - **At level 15**: the weapon attacks, skills and spells a result does best, with your Nightfarer's level 15 stats
    and every weapon fully upgraded, listed by the build's own goals together (DPS next to stagger, the biggest hit, damage per
    FP ...). Each combo also shows HP, effective HP, FP, defenses and more. A relic boost only counts for the attacks
    it really applies to. Weapons also get **First R1 (repeated)**: the chain's first swing alone, started over each time,
    the only hit Improved Initial Standard Attack boosts. Buffs that grow with each kill count at a typical run's kills
    (3 Night Invaders: x1.07 each, compounding; 2 evergaol prisoners). Numbers come from the game's own files (and MMV's on a modded save), before enemy defenses;
    after a patch, `python scripts/extract-combat.py` rebuilds them (see the notes at its top).
    Click an attack for its details: every hit, where its numbers come from, and what each relic effect adds to it.
    `python scripts/extract-art.py` adds the game's icons and descriptions to your own copy (they are not in the repo).
  - Columns fold to the side, and **Full width** leaves just the results.

![Relic browser](docs/relics.jpg)

## Troubleshooting

If the Combo Finder says "Search failed" or "Ran without background workers", click **Copy debug report** and
paste it into a [GitHub issue](https://github.com/tonydavis629/nightreign-relic-vault/issues), along with any
`404` or `500` lines from the terminal window running the server. The report has your browser, the search size
and the worker error; it contains no save data.

## Development

```
npm test                 # parser, sell detection, combo search, read-only guarantees
npm run update-data      # refresh item/effect data after a game patch
```

## Credits

Which effects stack follows the community
[relic stacking sheet](https://docs.google.com/spreadsheets/d/1meXOw4jR1hh7YXVMeijWwSDIXnCw6Tk4hTZPq2qvyK4)
(`public/data/stacking.json` holds the corrections to the game data, and best guesses for MMV effects).

Save-format research and game data come from
[RelicBrowser](https://github.com/metinc/nightreign-relic-browser) by Metin Çelik (MIT, see
`UPSTREAM-LICENSE`). Relic Vault is a local rewrite: the combo search is ported from its Rust engine and
diff-tested against it, with several bugs fixed.

Not affiliated with FromSoftware or Bandai Namco.
