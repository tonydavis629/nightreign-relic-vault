// How important a build's goals and effects are to it. Set with a slider (importance 1 to 12); stored as a rank, its mirror
// image: 1 = most important ... 12 = least.
// Each rank is a step of 0.25 in scoring weight, from ×3 (rank 1) down to ×0.25 (rank 12).
// The old High / Normal / Low levels land exactly on ranks 5 / 9 / 11 (×2 / ×1 / ×0.5).

export const MAX_RANK = 12;
export const DEFAULT_RANK = 9;
const LEGACY = { high: 5, normal: 9, low: 11 };

export const weightForRank = (rank) => 3 - (clampRank(rank) - 1) * 0.25;

export function clampRank(rank) {
  const n = Math.round(Number(rank));
  return Number.isFinite(n) ? Math.min(MAX_RANK, Math.max(1, n)) : DEFAULT_RANK;
}

/** Rank for a stored entry or preset value: a number 1-12, "high"/"normal"/"low", or a legacy weight. */
export function rankOf({ rank, priority, weight } = {}) {
  if (rank !== undefined) return clampRank(rank);
  if (typeof priority === "number") return clampRank(priority);
  if (typeof priority === "string" && LEGACY[priority]) return LEGACY[priority];
  if (typeof weight === "number") return clampRank(1 + (3 - weight) / 0.25);
  return DEFAULT_RANK;
}

/** Slider position (1 to 12) of a rank, and back. */
export const importanceOf = (rank) => MAX_RANK + 1 - clampRank(rank);
export const rankForImportance = (importance) => clampRank(MAX_RANK + 1 - Number(importance));
/** Where a new goal or effect starts: the middle of the slider. */
export const NEW_RANK = 7;

/** Points lost for each copy of an avoided effect: half its rank's weight (rank 1 -1.5 ... rank 9 -0.5 ... rank 12 -0.125). */
export const avoidPenaltyForRank = (rank) => weightForRank(rank) / 2;

/** Scoring weight of a wanted effect. Required effects (at least one stack) score like rank 1. */
export const wantedWeight = (entry) => (entry.minStacks > 0 ? weightForRank(1) : weightForRank(entry.rank));
