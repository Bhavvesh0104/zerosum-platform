import { buildApp } from "./app.js";
import { env } from "./env.js";
import { rebuildLeaderboardFromDb } from "./lib/redis.js";

const app = buildApp();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    app.log.info({ signal }, "Stopping API");
    try {
      await app.close();
    } catch {
      app.log.error("API shutdown failed");
      process.exitCode = 1;
    }
  });
}
try {
  await rebuildLeaderboardFromDb();
  await app.listen({ host: env.HOST, port: env.PORT });
} catch {
  app.log.error("API startup failed");
  await app.close();
  process.exitCode = 1;
}
