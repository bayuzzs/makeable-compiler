import { createHash, timingSafeEqual } from "node:crypto";
import express from "express";
import { ServiceError } from "./compiler.js";

export function createApp({ apiKey, compile, ready, logger = console }) {
  if (!apiKey) throw new Error("COMPILER_API_KEY is required");

  const app = express();
  let compiling = false;
  app.disable("x-powered-by");
  app.use(express.json({ limit: "4mb", strict: true }));
  app.use((request, response, next) => {
    const startedAt = Date.now();
    response.on("finish", () => {
      logger.info(
        JSON.stringify({
          message: "HTTP request",
          method: request.method,
          path: request.route?.path ?? request.path,
          status: response.statusCode,
          durationMs: Date.now() - startedAt,
        }),
      );
    });
    next();
  });

  app.get("/healthz", (_request, response) => response.json({ status: "ok" }));
  app.get("/readyz", async (_request, response) => {
    const isReady = await ready();
    response.status(isReady ? 200 : 503).json({ status: isReady ? "ok" : "unavailable" });
  });

  app.post("/v1/compile", authenticate(apiKey), async (request, response, next) => {
    if (compiling) {
      response.set("Retry-After", "5");
      return response.status(503).json({ error: { code: "compiler_busy", message: "Compiler is busy" } });
    }

    compiling = true;
    try {
      return response.json(await compile(request.body));
    } catch (error) {
      return next(error);
    } finally {
      compiling = false;
    }
  });

  app.use((_request, response) => {
    response.status(404).json({ error: { code: "not_found", message: "Route not found" } });
  });
  app.use((error, _request, response, _next) => {
    if (error.type === "entity.too.large") {
      return response.status(413).json({ error: { code: "body_too_large", message: "Request body is too large" } });
    }
    if (error instanceof SyntaxError && error.status === 400) {
      return response.status(400).json({ error: { code: "invalid_json", message: "Request body is not valid JSON" } });
    }
    if (error instanceof ServiceError) {
      const body = { error: { code: error.code, message: error.message } };
      if (error.details) body.error.details = error.details;
      return response.status(error.statusCode).json(body);
    }

    logger.error(JSON.stringify({ message: "Unhandled error", error: error.message }));
    return response.status(500).json({ error: { code: "internal_error", message: "Internal server error" } });
  });

  return app;
}

function authenticate(expectedToken) {
  const expectedDigest = createHash("sha256").update(expectedToken).digest();
  return (request, response, next) => {
    const authorization = request.get("authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const tokenDigest = createHash("sha256").update(token).digest();

    if (!timingSafeEqual(expectedDigest, tokenDigest)) {
      return response.status(401).json({ error: { code: "unauthorized", message: "Valid bearer token required" } });
    }
    return next();
  };
}
