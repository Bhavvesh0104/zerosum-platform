import { buildApp } from "./app.js";
import { env } from "./env.js";

const app = buildApp();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    app.log.info({ signal }, "Stopping API");
    await app.close();
  });
}
try {
  await app.listen({ host: env.HOST, port: env.PORT });
} catch {
  app.log.error("API startup failed");
  await app.close();
  process.exitCode = 1;
}
