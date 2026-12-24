import { expect, test } from "vitest";
import { rateMatch } from "../src/modules/matches/elo.js";

const side = (elo: number, rank: number, kills = 0) => ({ elo, rank, kills });
function win(kills: number, against: number, elo = 1000, opponent = 1000, decider = false) {
  return rateMatch(side(elo, 1, kills), side(opponent, 2, against), 2, decider ? "decider" : "sweep", "a");
}

test("integer conservation and floor across equal and mixed tiers, both orientations and draws", () => {
  for (const x of [100, 101, 107, 800, 1000, 2400]) {
    for (const y of [100, 103, 900, 1200, 2400]) {
      for (const rank of [1, 10, 100]) {
        for (const other of [2, 8, 90]) {
          for (const winner of ["a", "b", null] as const) {
            const { deltaA, deltaB } = rateMatch(side(x, rank, 10), side(y, other, 2),
              100, winner ? "sweep" : "draw", winner);
            expect(Number.isInteger(deltaA) && Number.isInteger(deltaB)).toBe(true);
            expect(deltaA + deltaB).toBe(0);
            expect(Math.min(x + deltaA, y + deltaB)).toBeGreaterThanOrEqual(100);
          }
        }
      }
    }
  }
});

test("round wins dominate bounded combat evidence, including timers and kill deficits", () => {
  expect([win(10,2), win(10,8), win(15,7,1000,1000,true), win(14,13,1000,1000,true)]
    .map(r => r.deltaA)).toEqual([17,15,13,10]);
  expect(win(1,0).deltaA).toBe(14);
  expect(win(6,12,1000,1000,true).deltaA).toBe(10);
  expect(win(100,0).deltaA).toBeLessThanOrEqual(18);
});

test("upsets pay more, favorites gain less and a mismatched draw pays the underdog", () => {
  expect([800,1000,1200].map(x => win(10,2,x).deltaA)).toEqual([25,17,8]);
  expect(rateMatch(side(800,2), side(1000,1), 2, "draw", null).deltaA).toBe(8);
});

const k = (size: number, rank: number) =>
  rateMatch(side(1000,rank), side(900,size), size, "sweep", "a").breakdown;

test("guard and inclusive percentile boundaries determine the harmonic mean", () => {
  expect(k(99,1).effectiveK).toBe(32);
  expect(k(100,1)).toMatchObject({ kA: 16, kB: 32, effectiveK: 64/3 });
  expect(k(100,2).kA).toBe(24);
  expect(k(100,10).kA).toBe(24);
  expect(k(100,11).kA).toBe(32);
});

test("floor caps both sides, forfeit burns only the remaining balance", () => {
  expect(win(10,2,100,103)).toMatchObject({ deltaA: 3, deltaB: -3 });
  expect(rateMatch(side(1000,1), side(1000,2), 2, "forfeit", "b"))
    .toMatchObject({ deltaA: -24, deltaB: 16, breakdown: { burned: 8 } });
  expect(rateMatch(side(119,1), side(119,2), 2, "forfeit", "a"))
    .toMatchObject({ deltaA: 16, deltaB: -19, breakdown: { burned: 3 } });
});
