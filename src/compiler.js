import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const allowedExtensions = new Set([".ino", ".c", ".cpp", ".h", ".hpp", ".s"]);
const maxFiles = 16;
const maxSourceBytes = 2 * 1024 * 1024;
const maxCompilerOutputBytes = 2 * 1024 * 1024;

export class ServiceError extends Error {
  constructor(statusCode, code, message, details) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function createCompiler({
  cliPath = "arduino-cli",
  cliVersion = "1.5.1",
  coreVersion = "3.3.8",
  fqbn = "esp32:esp32:esp32s3",
  timeoutMs = 120_000,
  uploadArtifact,
} = {}) {
  if (typeof uploadArtifact !== "function") throw new Error("uploadArtifact is required");
  const toolchain = { arduinoCli: cliVersion, esp32Core: coreVersion, fqbn, sourceDateEpoch: "0" };

  return {
    toolchain,
    ready: async () => {
      try {
        const { stdout } = await execFileAsync(cliPath, ["core", "list"], {
          timeout: 10_000,
          maxBuffer: 256 * 1024,
        });
        return stdout.includes("esp32:esp32") && stdout.includes(coreVersion);
      } catch {
        return false;
      }
    },
    compile: async (payload) => {
      const request = validateCompileRequest(payload, fqbn);
      const buildKey = calculateBuildKey(request, toolchain);
      const buildRoot = join(tmpdir(), `makeable-build-${buildKey}`);

      try {
        await rm(buildRoot, { recursive: true, force: true });
        await mkdir(buildRoot, { mode: 0o700 });
        const sketchDirectory = join(buildRoot, "sketch");
        const outputDirectory = join(buildRoot, "output");
        await mkdir(sketchDirectory);
        await mkdir(outputDirectory);

        for (const file of request.files) {
          const name = extname(file.name).toLowerCase() === ".ino" ? "sketch.ino" : file.name;
          await writeFile(join(sketchDirectory, name), file.content, { mode: 0o600 });
        }

        try {
          await execFileAsync(
            cliPath,
            [
              "compile",
              "--fqbn",
              fqbn,
              "--output-dir",
              outputDirectory,
              sketchDirectory,
            ],
            {
              cwd: buildRoot,
              timeout: timeoutMs,
              killSignal: "SIGKILL",
              maxBuffer: maxCompilerOutputBytes,
              env: { ...process.env, SOURCE_DATE_EPOCH: toolchain.sourceDateEpoch },
            },
          );
        } catch (error) {
          if (error.killed || error.signal === "SIGKILL") {
            throw new ServiceError(504, "compile_timeout", "Compilation timed out");
          }

          const output = sanitizeCompilerOutput(
            `${error.stdout ?? ""}\n${error.stderr ?? ""}`,
            request.files.map((file) => file.content),
            buildRoot,
          );
          throw new ServiceError(422, "compile_failed", "Sketch compilation failed", output);
        }

        const firmware = await readFirmwareArtifact(outputDirectory);
        let stored;
        try {
          stored = await uploadArtifact({ buildKey, content: firmware.content, sha256: firmware.sha256 });
        } catch {
          throw new ServiceError(502, "artifact_upload_failed", "Firmware compiled but could not be stored");
        }

        return {
          buildKey,
          toolchain,
          artifact: {
            storageKey: stored.storageKey,
            sha256: firmware.sha256,
            sizeBytes: firmware.sizeBytes,
            manifest: {
              chip: "esp32s3",
              segments: [{
                offset: "0x0",
                storageKey: stored.storageKey,
                sha256: firmware.sha256,
                sizeBytes: firmware.sizeBytes,
              }],
            },
          },
        };
      } finally {
        await rm(buildRoot, { recursive: true, force: true });
      }
    },
  };
}

export function sanitizeCompilerOutput(output, sources = [], buildRoot = "") {
  let safe = String(output ?? "");
  if (buildRoot) safe = safe.replaceAll(buildRoot, "<build>");
  safe = safe.replace(/\/tmp\/makeable-build-[^/\s:]+/g, "<build>");
  for (const source of sources) {
    if (!source) continue;
    safe = safe.replaceAll(source, "<source redacted>");
    for (const line of source.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length >= 12) safe = safe.replaceAll(trimmed, "<source line redacted>");
    }
  }
  return safe
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\b[0-9a-f]{96,}\b/gi, "<binary redacted>")
    .trim()
    .slice(-12_000);
}

export function validateCompileRequest(payload, supportedFqbn = "esp32:esp32:esp32s3") {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ServiceError(400, "invalid_request", "Request body must be a JSON object");
  }

  const fqbn = payload.fqbn ?? supportedFqbn;
  if (fqbn !== supportedFqbn) {
    throw new ServiceError(400, "unsupported_fqbn", `Only ${supportedFqbn} is supported`);
  }

  if (!Array.isArray(payload.files) || payload.files.length === 0 || payload.files.length > maxFiles) {
    throw new ServiceError(400, "invalid_files", `files must contain between 1 and ${maxFiles} source files`);
  }

  const names = new Set();
  let sourceBytes = 0;
  let inoFiles = 0;
  const files = payload.files.map((file) => {
    if (!file || typeof file !== "object" || Array.isArray(file)) {
      throw new ServiceError(400, "invalid_file", "Each file must be an object");
    }
    if (typeof file.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(file.name)) {
      throw new ServiceError(400, "invalid_filename", "File names may not contain directories or special characters");
    }

    const extension = extname(file.name).toLowerCase();
    if (!allowedExtensions.has(extension)) {
      throw new ServiceError(400, "unsupported_file", `Unsupported source extension: ${extension || "none"}`);
    }
    if (typeof file.content !== "string" || file.content.includes("\0")) {
      throw new ServiceError(400, "invalid_content", `${file.name} content must be a text string without null bytes`);
    }

    const normalizedName = file.name.toLowerCase();
    if (names.has(normalizedName)) {
      throw new ServiceError(400, "duplicate_filename", `Duplicate file name: ${file.name}`);
    }
    names.add(normalizedName);

    sourceBytes += Buffer.byteLength(file.content, "utf8");
    if (sourceBytes > maxSourceBytes) {
      throw new ServiceError(413, "source_too_large", `Source files may total at most ${maxSourceBytes} bytes`);
    }
    if (extension === ".ino") inoFiles += 1;

    return { name: file.name, content: file.content };
  });

  if (inoFiles !== 1) {
    throw new ServiceError(400, "invalid_sketch", "Exactly one .ino file is required");
  }

  files.sort((left, right) => left.name.localeCompare(right.name));
  return { fqbn, files };
}

function calculateBuildKey(request, toolchain) {
  return createHash("sha256")
    .update(JSON.stringify({ ...toolchain, files: request.files }))
    .digest("hex");
}

async function readFirmwareArtifact(outputDirectory) {
  const entries = await readdir(outputDirectory);
  const filename = entries.find((name) => name.endsWith(".merged.bin"));
  if (!filename) throw new ServiceError(500, "artifact_missing", "Compiler produced no merged flash artifact");

  const content = await readFile(join(outputDirectory, filename));
  if (content.byteLength === 0) throw new ServiceError(500, "artifact_missing", "Compiler produced an empty artifact");
  return {
    content,
    sizeBytes: content.byteLength,
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}
