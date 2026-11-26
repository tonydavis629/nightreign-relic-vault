// Ways people play each Nightfarer, from build guides and community discussions: one click fills in a build's goals
// ([category id, priority from 1]), which can then be changed freely. The goals decide the relics; nothing here names one.

const ANYONE = [
  { name: "Team healer", goals: [["allyHeal", 1], ["ultimate", 6], ["heal", 9], ["ehp", 9]] },
  { name: "Team buffer", goals: [["allyBuff", 1], ["debuff", 4], ["ultimate", 6], ["ehp", 9]] },
  { name: "Tank", goals: [["ehp", 1], ["heal", 4], ["defense", 6], ["aggro", 9]] },
  { name: "Farming & growth", goals: [["runes", 1], ["snowball", 4], ["onKill", 8]] },
];

const BY_NIGHTFARER = [
  [ // Wylder
    { name: "Best damage", goals: [["attack", 1], ["ehp", 9]] },
    { name: "Ult spam", goals: [["ultimate", 1], ["ultPower", 6], ["attack", 9]] },
    { name: "Grapple spam", goals: [["skill", 1], ["skillPower", 4], ["attack", 9]] },
    { name: "Trading bruiser", goals: [["attack", 1], ["trade", 4], ["ehp", 8]] },
    { name: "Bleed", goals: [["bleed", 1], ["skillPower", 6], ["skill", 8]] },
  ],
  [ // Guardian
    { name: "Guard counters", goals: [["guardCounter", 1], ["guard", 4], ["ultimate", 8]] },
    { name: "Shield tank", goals: [["guard", 1], ["aggro", 4], ["ehp", 6], ["heal", 8]] },
    { name: "Whirlwind", goals: [["skillPower", 1], ["kit", 4], ["skill", 4], ["weapon.halberd", 6]] },
    { name: "Ult support", goals: [["ultimate", 1], ["allyHeal", 4], ["allyBuff", 6]] },
  ],
  [ // Ironeye
    { name: "Bow damage", goals: [["weapon.bow", 1], ["fullHp", 9]] },
    { name: "Marking", goals: [["skill", 1], ["debuff", 4], ["weapon.bow", 6]] },
    { name: "Poison", goals: [["poison", 1], ["afflicted", 4], ["skillPower", 6]] },
    { name: "Ult spam", goals: [["ultimate", 1], ["ultPower", 4], ["weapon.bow", 8]] },
    { name: "Thrusting counters", goals: [["counter", 1], ["ultPower", 4], ["ultimate", 8]] },
  ],
  [ // Duchess
    { name: "Best damage", goals: [["attack", 1], ["fp", 9]] },
    { name: "Sorceress", goals: [["sorcery", 1], ["fpRegen", 8], ["fp", 8]] },
    { name: "Restage daggers", goals: [["weapon.dagger", 1], ["skillPower", 4], ["skill", 6]] },
    { name: "Stealth crits", goals: [["crit", 1], ["stealth", 6], ["ultimate", 6]] },
    { name: "Ult spam", goals: [["ultimate", 1], ["ultPower", 4], ["attack", 8]] },
  ],
  [ // Raider
    { name: "One big hit", goals: [["strike", 1], ["ehp", 6]] },
    { name: "Trading bruiser", goals: [["attack", 1], ["trade", 4], ["ehp", 4]] },
    { name: "Stagger", goals: [["stance", 1], ["attack", 8], ["ehp", 8]] },
    { name: "Retaliate", goals: [["skillPower", 1], ["trade", 4], ["poise", 6], ["skill", 8]] },
    { name: "Totem", goals: [["ultimate", 1], ["ultPower", 4], ["ehp", 8]] },
  ],
  [ // Revenant
    { name: "Incantations", goals: [["incantation", 1], ["fpRegen", 8], ["fp", 8]] },
    { name: "Summoner", goals: [["summons", 1], ["kit", 6], ["fp", 9]] },
    { name: "Ult support", goals: [["allyHeal", 1], ["ultimate", 4], ["ultPower", 6]] },
    { name: "Strength melee", goals: [["physical", 1], ["strength", 4], ["ehp", 8]] },
  ],
  [ // Recluse
    { name: "Sorceress", goals: [["sorcery", 1], ["fpRegen", 8], ["fp", 8]] },
    { name: "Incantations", goals: [["incantation", 1], ["fpRegen", 8], ["fp", 8]] },
    { name: "Cocktails", goals: [["kit", 1], ["magic", 4], ["fpRegen", 8]] },
    { name: "Soulblood Song", goals: [["ultimate", 1], ["ultPower", 4], ["sorcery", 6]] },
  ],
  [ // Executor
    { name: "Dual katana bleed", goals: [["bleed", 1], ["weapon.katana", 4], ["trade", 8]] },
    { name: "Deflect", goals: [["guard", 1], ["skillPower", 4], ["heal", 6]] },
    { name: "Crucible beast", goals: [["ultPower", 1], ["ultimate", 4], ["ehp", 8]] },
    { name: "Ailments", goals: [["afflicted", 1], ["poison", 4], ["attack", 6], ["arcane", 8]] },
    { name: "Critical hits", goals: [["crit", 1], ["attack", 6], ["ultimate", 8]] },
  ],
  [ // Scholar
    { name: "Throwing pots", goals: [["pots", 1], ["allyBuff", 8], ["startItems", 9]] },
    { name: "Item support", goals: [["allyBuff", 1], ["allyHeal", 4], ["skill", 8]] },
    { name: "Communion", goals: [["ultimate", 1], ["ultPower", 4], ["ehp", 8]] },
    { name: "Ailments", goals: [["afflicted", 1], ["rot", 4], ["arcane", 6]] },
    { name: "Best damage", goals: [["attack", 1], ["ehp", 9]] },
  ],
  [ // Undertaker
    { name: "Ult chaining", goals: [["ultimate", 1], ["ultPower", 4], ["skill", 6], ["attack", 8]] },
    { name: "Chain finisher", goals: [["attack", 1], ["kit", 4], ["trade", 8]] },
    { name: "Trading bruiser", goals: [["attack", 1], ["trade", 4], ["ehp", 6]] },
    { name: "Stagger", goals: [["stance", 1], ["attack", 6], ["ehp", 8]] },
  ],
];

/** Playstyles to start a build from: [{ name, goals }]. */
export const archetypesOf = (nightfarer) => [
  ...(BY_NIGHTFARER[nightfarer] ?? []),
  ...ANYONE.map((a) => ({ ...a, shared: true })),
];
export const NIGHTFARERS_WITH_ARCHETYPES = BY_NIGHTFARER.length;
