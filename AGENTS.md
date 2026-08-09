# Makeable Compiler contributor notes

- Keep this service private behind `makeable-api`; never expose compilation directly to browsers.
- The compiler uploads firmware to object storage and returns metadata; only `makeable-api` writes artifact metadata to PostgreSQL.
- Preserve the fixed FQBN and pinned toolchain. Toolchain upgrades must be intentional and update the build key metadata.
- Never accept arbitrary Arduino CLI flags, package URLs, library downloads, filesystem paths, or shell commands from requests.
- Never log source code, bearer tokens, Wi-Fi credentials, or compiled binary content.
- Keep compilation synchronous and single-concurrency until measured traffic requires a durable queue.
- Run `npm test` before handing off changes. Run a Docker smoke compile when Docker is available.
