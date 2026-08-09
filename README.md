# Makeable Compiler

Private Express service untuk mengompilasi trusted Makeable Arduino source menjadi merged ESP32-S3 firmware, mengunggah binary ke private S3-compatible storage, lalu mengembalikan metadata kepada `makeable-api`.

```text
makeable-api --Bearer--> compiler --PUT--> object storage
      |                     |
      |                     └── returns build key, storage key,
      |                         SHA-256, size, toolchain, manifest
      └── persists metadata in PostgreSQL
```

Compiler tidak mengakses application database dan tidak boleh dipanggil browser. Ia synchronous, stateless, dan hanya menjalankan satu compile per instance.

## Current API

| Method | Path | Auth | Fungsi |
| --- | --- | --- | --- |
| `GET` | `/healthz` | Tidak | Node process liveness. |
| `GET` | `/readyz` | Tidak | Arduino core dan storage readiness. |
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

Storage key hanya dikirim ke trusted API. Current Go API kemudian menghapus key tersebut dari browser manifest dan menyediakan authenticated proxy download route. Ia belum memakai customer presigned URL flow.

## Request limits

- exactly one `.ino`;
- maximum 16 source files total;
- allowed extensions: `.ino`, `.c`, `.cpp`, `.h`, `.hpp`, `.s`;
- maximum combined source: 512 KiB;
- maximum JSON body: 1 MiB;
- filename tidak boleh memuat directory/path;
- FQBN harus sama persis dengan configured FQBN;
- arbitrary CLI flags, build properties, library downloads, package URLs, dan shell commands tidak diterima.

## Compile lifecycle

1. Validate dan normalize request.

2. Sort file names dan hitung deterministic build key dari source + toolchain metadata.

3. Buat private temporary build directory.

4. Tulis source files; file `.ino` menjadi `sketch.ino`.

5. Jalankan `arduino-cli compile` melalui `execFile` dengan timeout dan output limit.

6. Cari generated `.merged.bin`.

7. Hitung SHA-256 dan upload ke deterministic storage key.

8. Return metadata dan manifest offset `0x0`.

9. Hapus temporary directory pada `finally`.

Compile error dapat mengandung sanitized compiler detail untuk trusted API caller. Source code dan binary tidak ditulis ke application log.

## Concurrency

Satu process menerima satu compile aktif. Request concurrent menerima:

```http
503 Service Unavailable
Retry-After: 5
```

dengan code `compiler_busy`.

Queue/retry bukan tanggung jawab service ini. Current API belum menghormati `Retry-After` dan belum memiliki durable worker; itu adalah known integration gap.

## Structure

```text
src/
├── index.js       # configuration, dependency wiring, listen, shutdown
├── app.js         # Express routes, bearer auth, busy guard, error mapping
├── compiler.js    # trust-boundary validation dan Arduino CLI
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

Current tests mencakup request boundary, auth/health route, dan deterministic storage key. Mereka belum menjalankan Arduino CLI sebenarnya.

## Docker smoke compile

Gunakan workspace Compose untuk integration yang paling lengkap:

```bash
cd /home/bayuzzs/makeable-workspace
docker compose up --build --detach minio minio-setup compiler
```

Kemudian gunakan contoh direct request dari `LOCAL_DEVELOPMENT.md` di root umbrella workspace.

Smoke compile harus dijalankan setelah toolchain/core/library change. Artifact juga harus dites pada physical ESP32-S3 sebelum dipromosikan untuk customer.

## Environment

| Variable | Required | Default |
| --- | --- | --- |
| `PORT` | Tidak | `8080` |
| `COMPILER_API_KEY` | Ya | - |
| `COMPILE_TIMEOUT_MS` | Tidak | `120000` |
| `ARDUINO_CLI_PATH` | Tidak | `arduino-cli` |
| `ARDUINO_CLI_VERSION` | Tidak | `1.5.1` |
| `ESP32_CORE_VERSION` | Tidak | `3.3.8` |
| `ARDUINO_FQBN` | Tidak | `esp32:esp32:esp32s3` |
| `ENDPOINT` | Ya | - |
| `ACCESS_KEY_ID` | Ya | - |
| `SECRET_ACCESS_KEY` | Ya | - |
| `BUCKET` | Ya | - |
| `REGION` | Tidak | `auto` |
| `BUCKET_URL_STYLE` | Tidak | `virtual` |

## Docker and Railway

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
