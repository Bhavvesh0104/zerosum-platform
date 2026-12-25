import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";

export const mapPool = ["L_Eden", "L_Monolith", "L_Nexus"] as const;
export const rules = {
  maxRounds: 3, roundsToWin: 2, killLimit: 5, timeLimitSec: 180,
  rating: {
    model: "bo3-v2", baseK: 32, closeK: 24, floor: 100, scale: 400,
    minPlayers: 100, tiers: [{ topPercent: 1, k: 16 }, { topPercent: 10, k: 24 }],
    killWeight: 0.25, killScale: 10, forfeitPenalty: 8,
  },
};

function weapon(rpm: number, near: number, mid: number, far: number,
  falloffMeters: [number, number], headshotMultiplier: number) {
  return { rpm, damage: { near, mid, far }, falloffMeters, headshotMultiplier };
}

const config = {
  mapPool, rules,
  weapons: {
    MP7: weapon(950, 22, 17, 14, [10, 22], 1.3),
    MP5: weapon(800, 24, 19, 15, [11, 22], 1.3),
    M4A1: weapon(810, 22, 19, 17, [27, 42], 1.3),
    AK103: weapon(600, 27, 23, 19, [28, 44], 1.4),
  },
};
export const weaponNames = Object.keys(config.weapons) as (keyof typeof config.weapons)[];
const configVersion = createHash("sha256").update(JSON.stringify(config)).digest("hex");

export async function configRoutes(app: FastifyInstance) {
  app.get("/config/ranked", async (_req, reply) => {
    reply.header("Cache-Control", "public, max-age=300");
    return { ...config, configVersion };
  });
}
