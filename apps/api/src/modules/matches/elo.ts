import { rules } from "../config/ranked.js";

const model = rules.rating;
type Side = { elo: number; rank: number | null; kills: number };
type Outcome = "sweep" | "decider" | "draw" | "forfeit" | "custom";

function sensitivity(rank: number | null, size: number) {
  if (rank === null || size < model.minPlayers) return model.baseK;
  return model.tiers.find(t => rank * 100 <= size * t.topPercent)?.k ?? model.baseK;
}

// A and B always follow the stored player slots, independent of UUID lock order.
export function rateMatch(a: Side, b: Side, size: number, outcome: Outcome, winner: "a" | "b" | null) {
  const kA = sensitivity(a.rank, size);
  const kB = sensitivity(b.rank, size);
  const effectiveK = 2 * kA * kB / (kA + kB);
  const expectedA = 1 / (1 + 10 ** ((b.elo - a.elo) / model.scale));
  const scoreA = winner === null ? 0.5 : winner === "a" ? 1 : 0;
  const lead = Math.max(0, winner === "a" ? a.kills - b.kills : b.kills - a.kills);
  let margin = 1;
  if (outcome === "sweep" || outcome === "decider") {
    const anchor = outcome === "sweep" ? 1 : model.closeK / model.baseK;
    margin = anchor + model.killWeight * (Math.tanh(lead / model.killScale) - 0.5);
  }

  const raw = effectiveK * margin * (scoreA - expectedA);
  const rounded = Math.sign(raw) * Math.round(Math.abs(raw));
  const transferA = Math.max(model.floor - a.elo, Math.min(b.elo - model.floor, rounded)) || 0;
  const available = winner === "a" ? b.elo - transferA : a.elo + transferA;
  const burned = outcome === "forfeit" ? Math.min(model.forfeitPenalty, available - model.floor) : 0;
  return {
    deltaA: transferA - (winner === "b" ? burned : 0),
    deltaB: -transferA - (winner === "a" ? burned : 0),
    breakdown: {
      model: model.model, size, rankA: a.rank, rankB: b.rank, kA, kB, effectiveK,
      expectedA, margin, rounded, transferA, burned,
    },
  };
}
