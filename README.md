# Makeable Compiler

Private Express service that compiles trusted Makeable Arduino source into merged ESP32-S3 firmware, uploads the binary to private S3-compatible storage, and then returns metadata to `makeable-api`.

```mermaid
sequenceDiagram
    autonumber
    participant API as makeable-api
    participant Compiler as makeable-compiler<br/>(Express / Node.js)
    participant CLI as arduino-cli<br/>(ESP32 Core)
    participant Storage as Object Storage<br/>(S3 / MinIO)
    participant DB as PostgreSQL

    API->>Compiler: POST /v1/compile (Bearer Auth, FQBN, Source)
    activate Compiler
    Compiler->>CLI: Compile sketch to .merged.bin
    activate CLI
    CLI-->>Compiler: Binary artifact
    deactivate CLI
    Compiler->>Storage: PUT .merged.bin (Deterministic Storage Key)
    Storage-->>Compiler: 200 OK
    Compiler-->>API: Return buildKey, storageKey, SHA-256, size, toolchain, manifest
    deactivate Compiler
    API->>DB: Persist firmware build & artifact metadata
```

The compiler does not access the application database and must not be called by a browser. It is synchronous, stateless, and runs only one compilation at a time per instance.

## Current API

| Method | Path | Auth | Function |
| --- | --- | --- | --- |
| `GET` | `/healthz` | No | Node process liveness. |
| `GET` | `/readyz` | No | Arduino core and storage readiness. |
| `POST` | `/v1/compile` | Bearer key | Validate, compile, upload, return metadata. |

Request:

```json
{
  "fqbn": "esp32:esp32:esp32s3",
  "files": [
    {
      "name": "main.ino",
      "content": "void setup() {}\nvoid loop() {}"
    }
  ]
}
```

Response:

```json
{
  "buildKey": "sha256...",
  "toolchain": {
    "arduinoCli": "1.5.1",
    "esp32Core": "3.3.8",
    "fqbn": "esp32:esp32:esp32s3",
    "sourceDateEpoch": "0"
  },
  "artifact": {
    "storageKey": "firmware/<build-key>/<artifact-sha256>.bin",
    "sha256": "sha256...",
    "sizeBytes": 4194304,
    "manifest": {
      "chip": "esp32s3",
      "segments": [
        {
          "offset": "0x0",
          "storageKey": "firmware/<build-key>/<artifact-sha256>.bin",
          "sha256": "sha256...",
          "sizeBytes": 4194304
        }
      ]
    }
  }
}
```

The storage key is sent only to the trusted API. The current Go API then removes the key from the browser manifest and provides an authenticated proxy download route. It does not yet use a customer presigned-URL flow.

## Request limits

- exactly one `.ino`;
- maximum 16 source files total;
- allowed extensions: `.ino`, `.c`, `.cpp`, `.h`, `.hpp`, `.s`;
- maximum combined source: 512 KiB;
- maximum JSON body: 1 MiB;
- a filename must not contain a directory or path;
- the FQBN must exactly match the configured FQBN;
- arbitrary CLI flags, build properties, library downloads, package URLs, and shell commands are not accepted.

## Compile lifecycle

1. Validate and normalize the request.

2. Sort file names and calculate a deterministic build key from the source and toolchain metadata.

3. Create a private temporary build directory.

4. Write the source files; the `.ino` file becomes `sketch.ino`.

5. Run `arduino-cli compile` through `execFile` with timeout and output limits.

6. Find the generated `.merged.bin`.

7. Calculate the SHA-256 hash and upload the binary to a deterministic storage key.

8. Return metadata and a manifest with offset `0x0`.

9. Delete the temporary directory in `finally`.

Compilation errors may include sanitized compiler details for the trusted API caller. Source code and binaries are not written to the application log.

## Concurrency

One process accepts one active compilation. Concurrent requests receive:

```http
503 Service Unavailable
Retry-After: 5
```

with the code `compiler_busy`.

Queueing and retries are not the responsibility of this service. The current API honors `Retry-After` for `compiler_busy` and makes up to three attempts, but it does not yet have a durable worker.

## Structure

```text
src/
├── index.js       # configuration, dependency wiring, listen, shutdown
├── app.js         # Express routes, bearer auth, busy guard, error mapping
├── compiler.js    # trust-boundary validation and Arduino CLI
└── storage.js     # S3 client, readiness, deterministic upload
test/
Dockerfile
railway.toml
```

## Local tests

```bash
npm ci
npm test
```

Current tests cover request boundaries, authentication and health routes, and deterministic storage keys. They do not yet run the actual Arduino CLI.

## Docker smoke compile

Use the workspace Compose configuration for the most complete integration test:

```bash
cd /home/bayuzzs/makeable-workspace
docker compose up --build --detach minio minio-setup compiler
```

Then use the direct-request example from `LOCAL_DEVELOPMENT.md` in the umbrella workspace root.

A smoke compile must be run after a toolchain, core, or library change. The artifact must also be tested on a physical ESP32-S3 before it is promoted for customers.

## Environment

| Variable | Required | Default |
| --- | --- | --- |
| `PORT` | No | `8080` |
| `COMPILER_API_KEY` | Yes | - |
| `COMPILE_TIMEOUT_MS` | No | `120000` |
| `ARDUINO_CLI_PATH` | No | `arduino-cli` |
| `ARDUINO_CLI_VERSION` | No | `1.5.1` |
| `ESP32_CORE_VERSION` | No | `3.3.8` |
| `ARDUINO_FQBN` | No | `esp32:esp32:esp32s3` |
| `ENDPOINT` | Yes | - |
| `ACCESS_KEY_ID` | Yes | - |
| `SECRET_ACCESS_KEY` | Yes | - |
| `BUCKET` | Yes | - |
| `REGION` | No | `auto` |
| `BUCKET_URL_STYLE` | No | `virtual` |

## Docker and Railway

For the private AWS ECS deployment used with `makeable-api`, see [AWS_DEPLOYMENT.md](AWS_DEPLOYMENT.md).

Docker image:

- uses Node 24 Bookworm Slim;
- verifies Arduino CLI archive checksum;
- pins Arduino CLI 1.5.1 and ESP32 core 3.3.8;
- installs no toolchain dependency during request handling;
- runs as non-root `compiler` user.

Railway deployment:

- do not generate a public domain;

- use private networking from Go API;

- configure a private Railway Bucket or compatible S3 endpoint;

- allocate enough memory for ESP32 toolchain, starting around 2 GB and adjusting from metrics;

- health check uses `/readyz`.

Readiness currently runs `arduino-cli core list` and a storage list request every time. Cache/lighten this check if probe frequency becomes operationally expensive.

## Security rules

- Treat the source as trusted operator content, not arbitrary customer code.
- Never accept path, CLI flag, package URL, or shell command from request.
- Never expose compiler publicly.
- Never log source, bearer token, storage credential, Wi-Fi credential, or firmware bytes.
- Keep Wi-Fi/user secrets out of shared firmware; provision after flashing.
- Use platform CPU/memory/time limits.
- Re-evaluate sandbox isolation before accepting customer-authored code.
- Preserve pinned toolchain and include intentional version changes in build metadata.
