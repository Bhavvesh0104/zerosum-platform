import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { benchmarkEnabled } from "../../env.js";
import { requireClientVersion } from "../../middleware/client-version.js";
import { ApiError } from "../../middleware/errors.js";
import { verifyHmac } from "../../middleware/hmac.js";
import { authenticate } from "../auth/tokens.js";
import { commitMatchResult } from "./commit.js";
import { reportMatch } from "./report.js";
import { dedicatedSchema, reportSchema } from "./summary.js";

export async function matchRoutes(app: FastifyInstance) {
  // Encapsulation confines byte capture to this one route.
  app.register(async server => {
    server.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    server.post<{ Body: Buffer }>("/matches", {
      preValidation: verifyHmac,
      config: benchmarkEnabled ? { rateLimit: false } : {},
    }, async (req, reply) => {
      const key = z.string().trim().min(1).max(128).parse(req.headers["idempotency-key"]);
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(req.body));
      } catch {
        throw new ApiError(400, "VALIDATION", "Invalid JSON");
      }
      const result = await commitMatchResult(key, dedicatedSchema.parse(payload), req.log);
      return reply.code(result.created ? 201 : 200).send(result.match);
    });
  });

  app.post("/matches/:matchId/report", { onRequest: requireClientVersion }, async (req, reply) => {
    const id = await authenticate(req.headers.authorization, true);
    const { matchId } = z.strictObject({ matchId: z.uuid().toLowerCase() }).parse(req.params);
    const result = await reportMatch(matchId, id, reportSchema.parse(req.body), req.log);
    return reply.code(result.code).send(result.body);
  });
}
