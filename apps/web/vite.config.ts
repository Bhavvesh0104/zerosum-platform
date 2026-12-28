import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";

const api = "http://127.0.0.1:3000";
// Opt-in for frontend-only work. Never forward local credentials or writes.
function publicStatsFallback(): Plugin {
  return {
    name: "public-stats-fallback",
    async configureServer(server) {
      const env = server.config.env;
      if (env.VITE_API_BASE_URL || loadEnv(server.config.mode, server.config.root, "DEV_").DEV_PUBLIC_STATS_FALLBACK !== "true") return;
      try {
        await fetch(api + "/health/ready", { signal: AbortSignal.timeout(2000) });
        return;
      } catch (error) {
        if (!(error instanceof TypeError && (error.cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED")) return;
      }

      server.config.logger.info("Local API offline. Using public ZeroSum stats. Restart Vite after starting the local API to sign in.");
      server.middlewares.use(async (req, res, next) => {
        const path = req.url ?? "";
        if (!/^\/(api|health)\//.test(path)) return next();
        if (req.method === "POST" && path === "/api/v1/auth/refresh?optional=1") {
          res.writeHead(204).end();
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Cache-Control", "no-store");
        const allowed = /^\/(health\/ready|api\/v1\/(config\/ranked|leaderboard|players\/[a-f0-9-]{36}(\/matches)?))(\?|$)/;
        if (req.method !== "GET" || !allowed.test(path)) {
          res.writeHead(503).end(JSON.stringify({ error: { message: "Start the local API and restart Vite to use account features." } }));
          return;
        }
        try {
          const upstream = await fetch("https://zerosum-api-7eyn.onrender.com" + path, {
            redirect: "error", signal: AbortSignal.timeout(60000),
          });
          const body = await upstream.text();
          res.writeHead(upstream.status).end(body);
        } catch {
          res.writeHead(503).end(JSON.stringify({ error: { message: "Public stats unavailable. Please retry." } }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwind(), publicStatsFallback()],
  server: { strictPort: true, proxy: { "/api": api, "/health": api } },
});
