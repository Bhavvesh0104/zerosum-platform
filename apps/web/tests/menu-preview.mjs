// Browser-only fixture for inspecting the production build without a running API.
// Reload to restore the sample session after testing logout. No real account actions.
import { preview } from "vite";

const player = {
  id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  username: "Bhavvesh", eloRating: 1055, email: "preview@example.invalid",
  createdAt: "2026-01-01T12:00:00Z", email2faEnabled: true,
  wins: 0, losses: 0, rank: 1, kd: 0, byMap: [], byWeapon: [], byMapWeapon: [],
};
const routes = new Map([
  ["/health/ready", { status: "ready" }],
  ["/api/v1/auth/refresh", { player, accessToken: "preview" }],
  ["/api/v1/players/me", player],
  ["/api/v1/players/" + player.id, player],
  ["/api/v1/players/" + player.id + "/matches", { items: [], nextCursor: null }],
  ["/api/v1/leaderboard", { items: [player], currentPlayer: player, totalPlayers: 1 }],
  ["/api/v1/config/ranked", { mapPool: ["L_Eden", "L_Monolith", "L_Nexus"],
    weapons: { MP7: {}, MP5: {}, AK103: {}, M4A1: {} } }],
]);

const server = await preview({
  configFile: false,
  preview: { host: "127.0.0.1", port: 5199, strictPort: true },
  plugins: [{
    name: "menu-preview",
    configurePreviewServer(app) {
      app.middlewares.use((req, res, next) => {
        const path = req.url.split("?")[0];
        if (!path.startsWith("/api/") && !path.startsWith("/health/")) return next();
        if (path === "/api/v1/auth/logout") return res.writeHead(204).end();
        const data = routes.get(path);
        res.writeHead(data ? 200 : 403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(data ?? { error: { message: "Account changes are unavailable in the menu preview." } }));
      });
    },
  }],
});
console.log("Sample data only. Do not enter credentials. Reload to sign in again.");
server.printUrls();
