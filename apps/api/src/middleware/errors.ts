import type { FastifyInstance } from "fastify";
import { ZodError } from "zod";

export class ApiError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
  }
}

export function registerErrors(app: FastifyInstance) {
  app.setNotFoundHandler(() => { throw new ApiError(404, "NOT_FOUND", "Route not found"); });
  app.setErrorHandler((err, req, reply) => {
    const requestId = req.id;
    if (err instanceof ZodError) {
      const details = err.issues.map(({ path, code }) => ({ path, code }));
      return reply.code(400).send({ error: { code: "VALIDATION", message: "Invalid input", requestId, details } });
    }
    if (err instanceof ApiError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message, requestId } });
    }
    const status = err instanceof Error && "statusCode" in err ? err.statusCode : undefined;
    if (typeof status === "number" && status >= 400 && status < 500) {
      const limited = status === 429;
      return reply.code(status).send({ error: {
        code: limited ? "RATE_LIMIT" : "BAD_REQUEST",
        message: limited ? "Too many requests" : "Invalid request",
        requestId,
      } });
    }
    req.log.error("Internal request failure");
    return reply.code(500).send({ error: { code: "INTERNAL", message: "Internal server error", requestId } });
  });
}
