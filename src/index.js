import { createApp } from "./app.js";
import { createCompiler } from "./compiler.js";
import { createArtifactStore } from "./storage.js";

const port = positiveInteger(process.env.PORT ?? "8080", "PORT");
const timeoutMs = positiveInteger(process.env.COMPILE_TIMEOUT_MS ?? "120000", "COMPILE_TIMEOUT_MS");
const artifactStore = createArtifactStore({
  endpoint: process.env.ENDPOINT,
  region: process.env.REGION ?? "auto",
  bucket: process.env.BUCKET,
  accessKeyId: process.env.ACCESS_KEY_ID,
  secretAccessKey: process.env.SECRET_ACCESS_KEY,
  urlStyle: process.env.BUCKET_URL_STYLE ?? "virtual",
});
const compiler = createCompiler({
  cliPath: process.env.ARDUINO_CLI_PATH ?? "arduino-cli",
  cliVersion: process.env.ARDUINO_CLI_VERSION ?? "1.5.1",
  coreVersion: process.env.ESP32_CORE_VERSION ?? "3.3.8",
  fqbn: process.env.ARDUINO_FQBN ?? "esp32:esp32:esp32s3",
  timeoutMs,
  uploadArtifact: artifactStore.upload,
});
const app = createApp({
  apiKey: process.env.COMPILER_API_KEY,
  compile: compiler.compile,
  ready: async () => (await Promise.all([compiler.ready(), artifactStore.ready()])).every(Boolean),
});

const server = app.listen(port, "::", () => {
  console.info(JSON.stringify({ message: "Compiler API started", port, toolchain: compiler.toolchain }));
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    console.info(JSON.stringify({ message: "Shutdown signal received", signal }));
    server.close((error) => {
      if (error) {
        console.error(JSON.stringify({ message: "Graceful shutdown failed", error: error.message }));
        process.exitCode = 1;
      }
    });
  });
}

function positiveInteger(raw, name) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}
