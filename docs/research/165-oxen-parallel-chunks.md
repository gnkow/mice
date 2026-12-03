# #165 Spike: oxen out-of-order / parallel chunk uploads

Spike for GitHub issue #165. It feeds the go/no-go on ticket 28 (#188, "Bounded parallel larger chunks"). The parent need is `.specs/06-data-transfer.md` Q19 (lines 83, 92, 236-239, 328): the owner chose parallel larger chunks first, conditional on oxen out-of-order support.

## Method and limits

- Primary sources: the Oxen docs, the `Oxen-AI/Oxen` source at tag `v0.70.0` (`dacc11b`, latest tag when the source pass was written, 2026-12-03), local Mice code, and a **live probe** against compose `oxen-server 0.67.2` (same day).
- Source links use `v0.70.0`. The legacy chunk handlers were also read at `v0.61.1` and are byte-identical (`controllers/versions/chunks.rs`, and `store_version_chunk` in `storage/local.rs`).
- Live probe (orchestrator, `podman exec mice_auth_1` → `http://oxen-server:3001`): confirmed session OOO (parts 3→1→2), parallel `Promise.all` of 3 parts, `part_size=10485760` / `part_window=102`, and legacy OOO chunk offsets + complete. Corroborates the docs/source claims below; idle-abort and 429-beyond-window were not timed in the probe.
- Source references are `repo/path:line`. `oxen:` means a path in `https://github.com/Oxen-AI/Oxen`, for example `oxen:crates/oxen-server/src/services/versions.rs:21` at tag `v0.70.0`.

## 1. What oxen accepts

### 1.1 Which API Mice uses today

- Mice uses only the **legacy** protocol: `POST versions/{id}/create`, then `PUT versions/{id}/chunks?offset=N`, then `POST versions/{id}/complete`.
  - Constants and calls: `web/src/lib/oxen/api.ts:1397` (`LARGE_CHUNK = 4 MiB`), `:1526` (create), `:1562` (chunk PUT), `:1613` (complete).
  - The chunk loop is strictly sequential: `for (const chunkOffset of offsets)` at `web/src/lib/oxen/api.ts:1555`, awaiting each PUT.
- Nothing under `web/src` or `auth/src` calls `versions/uploads`. The new API appears in the BFF only as an authz path classification (`auth/src/packages/authz/lib/oxenTransferPath.ts:102-106`).
- The docs call the legacy endpoints "deprecated and will be removed in a future release" and say to use upload sessions for new code (https://docs.oxen.ai/http-api/large-file-upload, "When to use this").
- Oxen's own deprecation register shows **deprecated in 0.64.0, removal scheduled for 0.71.0** (moved from 0.69.0 because clients older than 0.64.0 still use it) (`oxen:docs/deprecations.md`, row "Version file uploads in chunks").
- Upload sessions first shipped in 0.64.0. `git tag --contains` on the commit that added `controllers/versions/uploads.rs` (`044fbb9`, 2026-10-14) lists `v0.64.0` first.
- The latest tag is **0.70.0**, so the next minor release removes the API Mice depends on.

### 1.2 Pinned version in this repo

- `compose.yaml:11` uses `image: oxen/oxen-server:latest`, which is not pinned. The pinned-routes fixture says the same: `auth/src/fixtures/oxen-server-routes.pinned.json:2`.
- Code comments refer to a "live oxen-server 0.61.1" (`web/src/lib/oxen/api.ts:824`, `:1747`). That is older than the 0.64.0 deprecation. A fresh `docker compose pull` would currently get 0.70.0.
- Which version a given dev or prod stack actually runs is unknown and drifts. The UI shows it from `GET /api/version` (`web/src/pages/SettingsPage.tsx:141`).

### 1.3 Legacy offset API: does it allow out-of-order or parallel chunks?

Verdict: **yes at the storage layer, by accident of design, with no guard rails. It will be removed in 0.71.0.**

- `PUT /chunks?offset=` has no ordering state. It reads the body and calls `store_version_chunk(version_id, offset, bytes)` (`oxen:crates/oxen-server/src/controllers/versions/chunks.rs:32-55`).
- Local storage writes each chunk to its own path derived from the offset. It returns Ok without writing if that path already exists, so a repeated PUT is idempotent (`oxen:crates/liboxen/src/storage/local.rs:433-448`).
- The write guard from `repo_locks::begin_write` explicitly "excludes no other writer", so concurrent chunk PUTs are not serialised by it (`oxen:crates/liboxen/src/core/repo_locks.rs:8-9`, used at `chunks.rs:35`).
- At complete, the server only checks `list_version_chunks().len() == num_chunks`, then calls `combine_version_chunks` (`chunks.rs:94-108`).
  - `combine_version_chunks` sorts chunks by numeric offset and concatenates them, then deletes the chunk dir (`local.rs:485-531`). Arrival order is irrelevant.
  - The handler never validates a chunk's offset or length against the file, and the file size is not known to the server. `create` is a no-op that returns `resource_found` (`chunks.rs:134-136`).
- The data-integrity guard is the expected hash passed to `AtomicFile::with_hash(expected_hash)` in `combine_version_chunks` (`local.rs:~520-525`). I did not trace whether the hash is verified before the rename.

**Failure modes on legacy**
- Wrong, overlapping or mis-sized chunks are not detected until combine. The count check (`chunks.rs:97`) sees only the number of files. Mice also depends on chunk offsets being exactly multiples of a fixed chunk size.
- `complete` fails with `400 "Number of chunks does not match…"` if any chunk is missing (`chunks.rs:97-105`).
- A chunk the client re-sends with different bytes is silently ignored because the first copy wins (`local.rs:441`).
- `create` is a no-op (`chunks.rs:134-136`). A "re-create" cannot reset a version directory in 0.70.0. The comment at `web/src/lib/oxen/api.ts:1541-1543` about re-create wiping chunks describes older behaviour.
- Chunk size is chosen by the client, and the server imposes no limit apart from `PayloadConfig`. The BFF cap is the real limit: 8 MiB (`auth/src/packages/proxy/lib/transferBodyLimits.ts:10`). It can be raised through `TRANSFER_CHUNK_MAX_BYTES` (`:42-43`).
- Chunks are held on disk and persist until `complete`, so they survive restarts and long pauses. Nothing expires them. There is no endpoint to list received chunks (no route in `oxen:crates/oxen-server/src/services/versions.rs:8-56`).

### 1.4 Upload sessions (`versions/uploads` + parts): out-of-order and parallel

Verdict: **yes, officially supported, bounded by `part_window`.**

- Docs: "Parts may arrive out of order, but only so far ahead: a part is accepted while its number is less than the first part not yet checked plus `part_window`. Send parts in order and keep no more than `part_window` of them in flight." (https://docs.oxen.ai/http-api/large-file-upload, "Sending parts in parallel")
- Source: the same rule is implemented in `receive_part` (`oxen:crates/liboxen/src/repositories/versions/uploads.rs:265-305`; the window check is at `:291`).
- Upstream test `test_version_upload_stores_parts_out_of_order` (`oxen:crates/liboxen/src/repositories/versions/uploads.rs:563`) sends the last part first, then the middle parts, then resends a stored part, and checks the 429 behaviour.
- `part_window = (MAX_UPLOAD_MEMORY / part_size).max(1)` with a 1 GiB memory budget per upload (`uploads.rs:40`, `:212`). The docs example shows `part_size: 10485760` and `part_window: 102`.
- **The server chooses the part size.**
  - It is `max(stream_segment_size, ceil(size / 10_000))`, and on S3 it is at least 5 MiB (`uploads.rs:189-193`).
  - The default segment size is 10 MiB (`oxen:crates/liboxen/src/constants.rs:207`), overridable with the server env var `OXEN_STREAM_SEGMENT_SIZE` (`constants.rs:281-289`).
  - **The client cannot request larger chunks.** "Larger chunks" in #188 only happens through server configuration. A 1 TiB file gets about 110 MiB parts (`MAX_FILE_SIZE` at `constants.rs:213`, `MAX_PARTS = 10_000` at `oxen:crates/liboxen/src/storage/s3.rs:53`).
  - The BFF's 8 MiB body cap does not currently apply to session part PUTs. The cap regex only matches `/versions/{id}/chunks` (`transferBodyLimits.ts:27`). The default 10 MiB part would exceed it if it did.
- Responses and failure modes (docs "Errors" table, and `oxen:crates/oxen-server/src/errors.rs:414-433` for the 429):

| Situation | Response |
| --- | --- |
| Part too far ahead, or earlier copy still being stored | `429`, `Retry-After: 1` (hard-coded) |
| Part already stored | `200`, ignored (idempotent) |
| Part number out of range, wrong length, or hash mismatch | `400`. A hash mismatch discards the whole upload |
| Upload completed, aborted or unknown | `404`. Call begin again: `already_stored` if it completed, a new upload if it was aborted |
| Begin while the repo is in maintenance | `429` |

- There is no `complete` call. The part that finishes the file returns `completed: true` once it is hashed and published (`oxen:crates/oxen-server/src/controllers/versions/uploads.rs:136-146`).
- Session state is **in the oxen process's memory**: `static UPLOADS: HashMap` (`uploads.rs:48`).
  - An upload with no part arriving or being stored for 60 s (`IDLE_TIMEOUT`, `uploads.rs:43`) is aborted, and its stored parts are discarded.
  - `abort_idle_periodically()` runs every 10 s (`:46`, `oxen:crates/oxen-server/src/main.rs:895`). `abort_all()` runs on shutdown (`main.rs:966`).
  - An open upload also holds a repo write-gate guard for its lifetime (`uploads.rs:162`, `:227`), so exclusive maintenance operations wait on open uploads.
  - There is no endpoint to query upload progress, only `begin` and `part`. Neither the docs nor the routes at `services/versions.rs:34-41` expose one.
  - Two oxen replicas cannot share an upload, because it lives in one process's memory. Nothing in the source or docs suggests otherwise.

## 2. Implications for resume (#170) and BFF offset tracking

### 2.1 Current design (legacy)

- The browser stores a `nextOffset` high-water mark in `localStorage`. The comment says the BFF "stays a stateless proxy — oxen is the durable chunk store" (`web/src/lib/oxen/uploadResume.ts:1-9`; checkpoint saved at `api.ts:1580`; resume at `api.ts:1510`).
- Resume skips `create` and sends the suffix of chunks (`api.ts:1541-1550`).
- The BFF does not track offsets. It keeps an Intent at create, skips chunks, and writes the Outcome at complete (`auth/src/packages/audit/lib/chunkedUploadAudit.ts:126-149`; planner at `:20-59`).
- `.specs/06-data-transfer.md:36` says "Resume depends on oxen exposing received-chunk state; otherwise the BFF records offsets in PostgreSQL."

### 2.2 If #188 is built on the legacy API

- Parallelism works on the server. The client checkpoint must change from one `nextOffset` to a contiguous done prefix or a set of completed indices. Resending an already-stored chunk is a safe no-op (`local.rs:441`), so "resume from the contiguous prefix" is simple and correct. This needs no BFF or Postgres offset state.
- Cross-device and cross-instance resume still needs oxen-side state. Oxen does not expose it (no list-chunks route), so Postgres offsets, as `.specs/06-data-transfer.md:36` anticipates, would be the only server-side record.
- None of this survives 0.71.0, when the endpoints are removed.

### 2.3 If #188 is built on sessions

- **Resume regresses.** Session state lives in oxen memory and aborts 60 s after the last part activity or at process shutdown. There is no status endpoint to ask which parts oxen already has.
  - A `nextOffset` checkpoint is useless once the session expires. The client must call `begin` again and restart from part 1, because a new upload has no memory of old parts.
  - Resend-on-lost-response and brief network blips still work. Resume across a tab close, a laptop sleep longer than a minute, or an oxen restart does not.
  - Postgres offsets in the BFF cannot restore this. Oxen has no state to resume against.
  - This conflicts with user story 2, "resume an interrupted upload, so that I do not start over" (`.specs/06-data-transfer.md:16`). It also invalidates the #170 design. The owner must accept the regression or choose another path (for example the CLI) for resumable multi-GB files.
- **Offset tracking must move to part numbers and the server-assigned `part_size`.** The client no longer controls chunk size. Byte offset becomes `(part_number - 1) * part_size`, and `numChunks`, `completeNumChunks` and `chunksTotal` (`web/src/lib/oxen/uploadControl.ts:75`) come from the begin response.
- **BFF audit and verification must be reworked.** The following are inferences from the BFF code, not tested:
  - `begin` has no `upload_id` in the path. `classifyVersionsTransfer` returns phase `create` without an upload id for `POST /versions/uploads` (`oxenTransferPath.ts:98-115`), so `planTransferAudit` falls to `{mode:'normal'}` (`chunkedUploadAudit.ts:41-44`). Intent/Outcome would not span begin to final part.
  - There is no `complete` request. The Outcome would have to be written when a part response carries `completed:true`, and the upload id would have to be read from the begin response. The BFF also loses the point where it verifies the client SHA-256 claim before oxen finalises (`auth/src/packages/proxy/lib/proxy.ts:1198-1200` describes pre-complete verification, and `:1385-1400` the post-complete fallback).
  - With sessions the file is already stored under its hash when the last part returns, so a SHA-256 mismatch can only be reported afterwards, not refused before finalise. The blob is not on any branch unless `destination` is given. To keep that property, the client should omit `destination` and stage separately; today's flow already stages through a workspace merge (`uploadLargeFileToBranch`, `web/src/lib/oxen/api.ts:1673`).
  - The body-size classifier (`transferBodyLimits.ts:27`) and the SHA-256 claim at create (which for sessions would have to be added to the begin body) are extra work.
  - `deleteOxenIncompleteVersion` calls `DELETE /versions/{id}` (`auth/src/packages/proxy/lib/oxenIncompleteVersion.ts:12-16`). The routes at `oxen:crates/oxen-server/src/services/versions.rs:16` define `DELETE` only at the root (`clean`), so this call appears to return `missing`. Sessions clean up by timeout anyway, so abandon cleanup (#189) would need a different design. Cancel is already a BFF-local route (`oxenTransferPath.ts:87-96`).
- Parallel session uploads need a client queue that respects `part_window` and `Retry-After`. The BFF also needs a concurrency budget to avoid a per-user fan-out of 100+ simultaneous 10 MiB bodies, which is also oxen-side memory (up to 1 GiB per upload).

## 3. Summary against the acceptance criteria

1. **Out-of-order/parallel support:** The legacy offset API accepts it implicitly (per-offset chunk files, idempotent writes, sort-by-offset combine) but is deprecated since 0.64.0 and scheduled for removal in 0.71.0, with no integrity checks until combine. The session API supports it explicitly, bounded by `part_window` (about 102 parts at the default), with `429 + Retry-After` backpressure. Live oxen **0.67.2** in compose matched the session OOO/parallel behaviour.
2. **Resume/offset implications:** legacy resume keeps working with a prefix checkpoint and no BFF offset state. Sessions cannot resume across the 60 s idle timeout or an oxen restart, and the BFF audit and SHA-256 flow needs rework.
3. **Go/no-go:** see below.

## Go / No-go for #188

**Conditional GO: build #188 only on the upload-sessions API (`versions/uploads` + `parts`), never on the legacy `chunks?offset=` API that 0.71.0 removes. Do it after a prerequisite migration of Mice's large uploads to sessions, with `oxen/oxen-server` pinned to 0.64.0 or later.** Two caveats apply: the part size is server-controlled (set `OXEN_STREAM_SEGMENT_SIZE` to get "larger"), and resume across the 60 s idle timeout is lost, which the owner must accept.

**Recommended next action:**
1. Pin `oxen/oxen-server` in `compose.yaml` to a tested release (0.70.0 was the one analysed) and update `auth/src/fixtures/oxen-server-routes.pinned.json`.
2. Open a prerequisite ticket to migrate `uploadLargeFile` and the BFF audit, SHA-256 and body-limit hooks to sessions, sequentially first. Add a live-server integration test covering parallel parts, a 429, and a 404 after the 60 s idle abort.
3. Take the resume regression to the owner for a decision.
4. Then implement #188 on that foundation: a bounded worker pool that sends parts up to `part_window`, honours `Retry-After`, and uses the server `part_size`.
5. If sessions cannot be adopted, **do not** implement #188 on legacy. Defer it and recommend the CLI for very large files (`.specs/06-data-transfer.md:239`, option (c)).
