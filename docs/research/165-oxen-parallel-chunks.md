# Spike #165 — Oxen out-of-order / parallel chunks

**Parent:** #7 (PLAT-DATA)  
**Gates:** #188 Bounded parallel larger chunks  
**Oxen under test:** `oxen-server 0.67.2` (compose `oxen/oxen-server:latest`, probed 2026-12-03)

## Question

Does oxen accept out-of-order or parallel chunk uploads, and what does that imply for resume / BFF offset tracking?

## Two APIs

| API | Paths | Status in docs | Mice today |
| --- | --- | --- | --- |
| **Upload session (current)** | `POST …/versions/uploads` → `PUT …/versions/uploads/{id}/parts/{n}` | Documented; preferred | Classified in BFF (`oxenTransferPath.ts`); **not used by web client** |
| **Legacy chunks** | `POST …/versions/{hash}/create` → `PUT …/chunks?offset=` → `POST …/complete` | **Deprecated**, removal planned | Used by `web/src/lib/oxen/api.ts` (`LARGE_CHUNK = 4 MiB`, sequential) |

Sources: [Large File Upload](https://docs.oxen.ai/http-api/large-file-upload) (note at end: older create/chunks/complete deprecated); `auth/src/packages/authz/lib/oxenTransferPath.ts`; `web/src/lib/oxen/api.ts`.

## Findings (live probe on compose oxen 0.67.2)

Physical repo under test: UUID namespace/repo on the oxen volume (Mice `demo/sample`).

### Upload session API — **yes, bounded parallel / OOO**

Begin response (25 MiB file):

- `part_size`: **10485760** (10 MiB, server-chosen)
- `num_parts`: 3
- `part_window`: **102**

Behaviour observed:

1. **Out-of-order:** parts sent as 3 → 1 → 2 all returned 200; final part closed with `completed: true`.
2. **Parallel:** `Promise.all` of parts 1..3 all returned 200; one response carried `completed: true`.
3. Docs: a part past `earliest_unchecked + part_window` gets **429** + `Retry-After`; duplicate part while still storing also 429; after complete, parts get **404**; idle abort ~1 minute with no parts ([docs](https://docs.oxen.ai/http-api/large-file-upload)).

### Legacy offset API — **OOO also works (but deprecated)**

8 MiB file, 4 MiB chunks: PUT `offset=4194304` then `offset=0`, then complete → all **200**. So legacy is not strictly sequential on 0.67.2, but it is not the contract Mice should build #188 on.

## Resume / BFF offset tracking

| Concern | Implication |
| --- | --- |
| Client checkpoint (#170) | Today: contiguous `nextOffset` (`uploadResume.ts`). Parallel needs a **set of accepted part numbers** (or bitmap), not a single high-water offset. |
| Durability | Oxen stores parts; BFF stays proxy. Re-PUT of an already-stored part is safe (docs). |
| Lost final response | Begin again → `already_stored` if the file finished (docs). |
| Abandon / cancel (#171 / #189) | Still BFF Intent/Outcome concerns; upload-session idle abort is oxen-side (~1 min). Align TTL / cancel with session id, not only legacy version hash. |
| Chunk size | Server dictates `part_size` (10 MiB here). “Larger chunks” for #188 means **follow begin’s `part_size`**, not hard-code 4 MiB. |
| SHA-256 / audit | Create Intent / complete Outcome / SHA-256 verify (#168) today assume legacy create→complete. #188 must re-thread those onto begin/parts (complete is implicit on last part). |

## Go / no-go for #188

**Go for #188** — on the **upload-session** API (`versions/uploads` + parts), with client concurrency ≤ `part_window` and resume tracked by part set; do not extend the deprecated create/chunks/complete path for parallelism.

### Recommended next action

1. Implement #188 by migrating the large-upload client to upload sessions (bounded parallel ≤ `part_window`, use server `part_size`).
2. Update resume checkpoint + audit lifecycle for session ids / last-part complete.
3. Leave legacy path only as fallback until migration proves green, then remove.

## Probe evidence (commands)

Live probes executed via `podman exec mice_auth_1 node` against `http://oxen-server:3001` on 2026-12-03; results summarized above.
