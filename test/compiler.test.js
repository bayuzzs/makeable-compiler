import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { sanitizeCompilerOutput, ServiceError, validateCompileRequest } from "../src/compiler.js";
import { createArtifactStore } from "../src/storage.js";

const silentLogger = { info() {}, error() {} };

test("validates the compiler trust boundary", () => {
  const valid = validateCompileRequest({ files: [{ name: "main.ino", content: "void setup() {}\nvoid loop() {}" }] });
  assert.equal(valid.fqbn, "esp32:esp32:esp32s3");

  assert.throws(
    () => validateCompileRequest({ files: [{ name: "../secret.ino", content: "" }] }),
    (error) => error instanceof ServiceError && error.code === "invalid_filename",
  );
  assert.throws(
    () => validateCompileRequest({ files: [{ name: "main.cpp", content: "" }] }),
    (error) => error instanceof ServiceError && error.code === "invalid_sketch",
  );
  assert.doesNotThrow(() => validateCompileRequest({ files: [{ name: "main.ino", content: "a".repeat(512 * 1024 + 1) }] }));
  assert.doesNotThrow(() => validateCompileRequest({ files: [{ name: "main.ino", content: "é".repeat(1024 * 1024) }] }));
  assert.throws(
    () => validateCompileRequest({ files: [{ name: "main.ino", content: `${"é".repeat(1024 * 1024)}a` }] }),
    (error) => error instanceof ServiceError && error.statusCode === 413 && error.code === "source_too_large",
  );
});

test("sanitizes compile diagnostics without losing the actionable error", () => {
  const source = 'const char *wifiPassword = "never-log-this";\nvoid setup() {}';
  const output = "/tmp/makeable-build-secret/sketch/sketch.ino:1:10: error: const char *wifiPassword = \"never-log-this\";";
  const safe = sanitizeCompilerOutput(output, [source], "/tmp/makeable-build-secret");
  assert.match(safe, /<build>\/sketch\/sketch\.ino:1:10: error:/);
  assert.doesNotMatch(safe, /never-log-this|wifiPassword|makeable-build-secret/);
});

test("serves health and protects compilation", async (t) => {
  const result = { buildKey: "abc", artifact: { storageKey: "firmware/abc/firmware.bin" } };
  const app = createApp({
    apiKey: "test-secret",
    compile: async () => result,
    ready: async () => true,
    logger: silentLogger,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const unauthorized = await fetch(`${baseUrl}/v1/compile`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ files: [] }),
  });
  assert.equal(unauthorized.status, 401);

  const compiled = await fetch(`${baseUrl}/v1/compile`, {
    method: "POST",
    headers: { authorization: "Bearer test-secret", "content-type": "application/json" },
    body: JSON.stringify({ files: [{ name: "main.ino", content: "void setup() {} void loop() {}" }] }),
  });
  assert.equal(compiled.status, 200);
  assert.deepEqual(await compiled.json(), result);

  const expandedBody = await fetch(`${baseUrl}/v1/compile`, {
    method: "POST",
    headers: { authorization: "Bearer test-secret", "content-type": "application/json" },
    body: JSON.stringify({ files: [{ name: "main.ino", content: "a".repeat(1024 * 1024 + 1) }] }),
  });
  assert.equal(expandedBody.status, 200);

  const oversizedBody = await fetch(`${baseUrl}/v1/compile`, {
    method: "POST",
    headers: { authorization: "Bearer test-secret", "content-type": "application/json" },
    body: JSON.stringify({ files: [{ name: "main.ino", content: "a".repeat(4 * 1024 * 1024) }] }),
  });
  assert.equal(oversizedBody.status, 413);
  assert.equal((await oversizedBody.json()).error.code, "body_too_large");
});

test("uploads firmware to a deterministic storage key", async () => {
  const commands = [];
  const store = createArtifactStore(
    {
      endpoint: "https://storage.railway.app",
      region: "auto",
      bucket: "makeable-test",
      accessKeyId: "access-key",
      secretAccessKey: "secret-key",
    },
    { send: async (command) => commands.push(command) },
  );

  assert.equal(await store.ready(), true);
  const stored = await store.upload({ buildKey: "build-123", content: Buffer.from("firmware"), sha256: "abc123" });
  assert.deepEqual(stored, { storageKey: "firmware/build-123/abc123.bin" });
  assert.equal(commands[1].input.Bucket, "makeable-test");
  assert.equal(commands[1].input.Key, stored.storageKey);
  assert.equal(commands[1].input.Metadata.sha256, "abc123");
});
