import type { Context } from 'hono'
import { hasAuthorQueryParam, injectAuthorFormData, injectAuthorJson, isAuthorFreeBinaryRoute } from '../../authentication/index.js'
import type { SessionUser } from '../../authentication/principal.js'
import {
  buildZipImportManifest,
  extractMessageFromForm,
  extractMessageFromJson,
  extractRepoCreateFromJson,
  getTransferLimits,
} from '../../audit/index.js'
import type { TransferManifest } from '../../audit/index.js'
import {
  BodyTooLargeError,
  collectBytesWithLimit,
  contentLengthExceedsLimit,
  enforceByteLimit,
  maxBytesForTransferKind,
  parseContentLength,
  transferBodyKind,
} from './transferBodyLimits.js'
import type { ZipUnpackLimitDecision } from './zipUnpackLimits.js'
import { zipUnpackLimitsFromSettings } from './zipUnpackLimits.js'
import { scanZipUnpackLimits } from './zipUnpackScan.js'

export type ZipUnpackRejection = Extract<ZipUnpackLimitDecision, { allow: false }>

/** What the proxy learned from the request body, with author fields forced to the Principal. */
export type InterpretedBody = {
  body: BodyInit | undefined
  /**
   * Body as hashed for the electronic signature: JSON before author injection;
   * non-JSON mutations use `{}` (path/method/reason bind the write; author fields are server-forced).
   */
  signatureBody: unknown
  message?: string
  createNs?: string
  createRepo?: string
  bodyWorkspaceId?: string
  moveNewPath?: string
  copyFrom?: string
  restoreFrom?: string
  /** Applied after authorization so unauthorized Principals get 403, not 400. */
  rejection?: string
  /** When rejection is body_too_large, the cap that was exceeded (#166). */
  bodyTooLargeMaxBytes?: number
  /** When rejection is zip_unpack_limits, the scan decision (#174). */
  zipUnpackRejection?: ZipUnpackRejection
  /** SHA-256 transfer manifest for a scanned zip import (#176). */
  zipTransferManifest?: TransferManifest
}

export async function interpretRequestBody(
  c: Context,
  user: SessionUser,
  method: string,
  pathname: string,
  searchParams: URLSearchParams,
  reqHeaders: Headers,
): Promise<InterpretedBody> {
  let body: BodyInit | undefined
  let signatureBody: unknown = {}
  const contentType = (c.req.header('content-type') ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase()
  let message: string | undefined
  let createNs: string | undefined
  let bodyWorkspaceId: string | undefined
  let createRepo: string | undefined
  let moveNewPath: string | undefined
  let copyFrom: string | undefined
  let restoreFrom: string | undefined
  let rejection: string | undefined
  let bodyTooLargeMaxBytes: number | undefined
  let zipUnpackRejection: ZipUnpackRejection | undefined
  let zipTransferManifest: TransferManifest | undefined
  const contentLength = parseContentLength(c.req.header('content-length'))

  if (method !== 'GET' && method !== 'HEAD') {
    if (contentType === 'multipart/form-data') {
      const transferKind = transferBodyKind(method, pathname, contentType)
      let form: FormData | undefined
      try {
        if (transferKind === 'zip_import') {
          const maxBytes = maxBytesForTransferKind(transferKind)
          if (contentLengthExceedsLimit(contentLength, maxBytes)) {
            rejection = 'body_too_large'
            bodyTooLargeMaxBytes = maxBytes
            await c.req.arrayBuffer().catch(() => undefined)
          } else {
            // Cap while reading so a missing/lying Content-Length cannot OOM the BFF.
            const bytes = await collectBytesWithLimit(c.req.raw.body, maxBytes)
            const ctHeader = c.req.header('content-type') ?? 'multipart/form-data'
            form = await new Response(Buffer.from(bytes), {
              headers: { 'content-type': ctHeader },
            }).formData()
          }
        } else {
          form = await c.req.formData()
        }
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          rejection = 'body_too_large'
          bodyTooLargeMaxBytes = err.maxBytes
        } else {
          rejection = 'multipart_malformed'
        }
      }
      if (form) {
        if (transferKind === 'zip_import' && !rejection) {
          const zipFile = form.get('file')
          if (zipFile != null && typeof zipFile !== 'string') {
            const zipBytes = Buffer.from(await zipFile.arrayBuffer())
            const settings = await getTransferLimits()
            const decision = scanZipUnpackLimits(
              zipBytes,
              zipUnpackLimitsFromSettings(settings),
            )
            if (!decision.allow) {
              rejection = 'zip_unpack_limits'
              zipUnpackRejection = decision
            } else {
              const manifest = buildZipImportManifest(zipBytes)
              if (manifest) zipTransferManifest = manifest
            }
          }
        }
        message = extractMessageFromForm(form)
        const copyField = form.get('copy_from')
        if (typeof copyField === 'string' && copyField.trim()) {
          copyFrom = copyField.trim().replace(/^\/+|\/+$/g, '')
        }
        const restoreField = form.get('restore_from')
        if (typeof restoreField === 'string' && restoreField.trim()) {
          restoreFrom = restoreField.trim()
        }
        // Mice-only hints for lineage; oxen-server must not see them.
        form.delete('copy_from')
        form.delete('restore_from')
        // Author fields are server-forced; ceremony binds method/path/reason, not multipart bytes.
        signatureBody = {}
        body = injectAuthorFormData(form, user)
        // Let fetch set multipart boundary
        reqHeaders.delete('content-type')
      }
    } else if (contentType === 'application/json') {
      const text = await c.req.text()
      if (text) {
        let parsed: Record<string, unknown> | undefined
        try {
          const value: unknown = JSON.parse(text)
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            parsed = value as Record<string, unknown>
          } else if (
            method === 'DELETE' &&
            /\/workspaces\/[^/]+\/(?:changes|files)\/?$/.test(pathname) &&
            Array.isArray(value) &&
            value.every((v) => typeof v === 'string')
          ) {
            // Unstage sends an all-string path array, which cannot carry author fields.
            body = text
            signatureBody = value
            reqHeaders.set('content-type', 'application/json')
          } else {
            rejection = 'json_not_object'
          }
        } catch {
          rejection = 'json_malformed'
        }
        if (parsed) {
          message = extractMessageFromJson(parsed)
          const created = extractRepoCreateFromJson(parsed)
          createNs = created.namespace
          createRepo = created.repo
          if (typeof parsed.workspace_id === 'string' && parsed.workspace_id.trim()) {
            bodyWorkspaceId = parsed.workspace_id.trim()
          }
          if (typeof parsed.new_path === 'string' && parsed.new_path.trim()) {
            moveNewPath = parsed.new_path.trim()
          }
          signatureBody = parsed
          body = JSON.stringify(injectAuthorJson(parsed, user))
          reqHeaders.set('content-type', 'application/json')
        }
      }
    } else if (contentType === 'application/octet-stream') {
      signatureBody = {}
      if (!isAuthorFreeBinaryRoute(method, pathname)) {
        rejection = 'binary_on_unlisted_route'
        // Drain so the socket does not stall; ignore size (already refused).
        await c.req.arrayBuffer().catch(() => undefined)
      } else {
        const transferKind = transferBodyKind(method, pathname, contentType)
        const maxBytes =
          transferKind != null ? maxBytesForTransferKind(transferKind) : null
        if (maxBytes != null && contentLengthExceedsLimit(contentLength, maxBytes)) {
          rejection = 'body_too_large'
          bodyTooLargeMaxBytes = maxBytes
          await c.req.arrayBuffer().catch(() => undefined)
        } else if (maxBytes != null && c.req.raw.body) {
          // Stream through with a running cap — do not buffer the whole chunk first.
          body = enforceByteLimit(c.req.raw.body, maxBytes)
        } else {
          body = c.req.raw.body ?? (await c.req.arrayBuffer())
        }
        reqHeaders.set('content-type', 'application/octet-stream')
      }
    } else if (contentType === 'application/gzip') {
      body = await c.req.arrayBuffer()
      signatureBody = {}
      if (!isAuthorFreeBinaryRoute(method, pathname)) rejection = 'binary_on_unlisted_route'
      reqHeaders.set('content-type', 'application/gzip')
    } else {
      // Author-bearing shapes are JSON/multipart; octet-stream and gzip are the author-free
      // allowlist. Any other non-empty body could smuggle author fields.
      const buf = await c.req.arrayBuffer()
      if (buf.byteLength) {
        rejection = 'unclassified_body'
      }
    }
  }

  if (
    !rejection &&
    method !== 'GET' &&
    method !== 'HEAD' &&
    hasAuthorQueryParam(searchParams)
  ) {
    rejection = 'author_in_query'
  }

  return {
    body,
    signatureBody,
    message,
    createNs,
    createRepo,
    bodyWorkspaceId,
    moveNewPath,
    copyFrom,
    restoreFrom,
    rejection,
    ...(bodyTooLargeMaxBytes != null ? { bodyTooLargeMaxBytes } : {}),
    ...(zipUnpackRejection != null ? { zipUnpackRejection } : {}),
    ...(zipTransferManifest != null ? { zipTransferManifest } : {}),
  }
}
