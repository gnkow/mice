import { test, expect, repoPath, fileNameLink } from '../fixtures'
import { createBranch, createWorkspace } from '../helpers/oxenApi'
import { mintSession } from '../helpers/session'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import type { Page } from '@playwright/test'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(__dirname, '../fixtures')
const sampleTxt = path.join(fixtures, 'sample.txt')
const wsNote = path.join(fixtures, 'ws-note.txt')

/** oxen large-upload threshold is 4 MiB — synthesize a file over that. */
function makeChunkyTemp(): string {
  const file = path.join(os.tmpdir(), `mice-e2e-chunky-${Date.now()}.bin`)
  const fd = fs.openSync(file, 'w')
  const chunk = Buffer.alloc(1024 * 1024, 0xab)
  for (let i = 0; i < 5; i++) fs.writeSync(fd, chunk)
  fs.closeSync(fd)
  return file
}

/** Large uploads merge via workspace tip-change — complete the reason/sign dialog when it opens. */
async function completeUploadCeremonyIfShown(page: Page): Promise<void> {
  const reasonDialog = page.getByRole('dialog', {
    name: /Reason and signature required|Signature Required/i,
  })
  const appeared = await reasonDialog
    .waitFor({ state: 'visible', timeout: 15_000 })
    .then(() => true)
    .catch(() => false)
  if (!appeared) return
  await reasonDialog
    .getByLabel('Reason')
    .fill('E2E large upload commit onto non-validated branch')
  await reasonDialog.getByRole('button', { name: /^Sign$/i }).click()
  const signDialog = page.getByRole('dialog', { name: /Electronic signature/i })
  await expect(signDialog).toBeVisible({ timeout: 20_000 })
  await signDialog.getByRole('button', { name: /^Sign$/i }).click()
}

async function openUploadModal(
  page: Page,
  seededRepo: { namespace: string; repo: string },
  branch = 'main',
) {
  await page.goto(
    repoPath(seededRepo, `/tree/${encodeURIComponent(branch)}?manage=upload`),
  )
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Upload' })).toBeVisible({
    timeout: 30_000,
  })
  return dialog
}

test.describe('upload (unified size-aware flow)', () => {
  test('TC-F-13: multi-file upload via Manage Files', async ({
    page,
    seededRepo,
  }) => {
    const dialog = await openUploadModal(page, seededRepo)
    await dialog.locator('input[name="file"]').setInputFiles([sampleTxt, wsNote])
    await dialog.getByLabel('Destination directory').fill('multi')
    await dialog.getByRole('button', { name: 'Upload' }).click()

    const ok = page.locator('.manage-files-toast.flash-success, .flash-success').first()
    await expect(ok).toContainText(/Uploaded 2 file/, { timeout: 120_000 })
    await expect(ok).toContainText('sample.txt')
    await expect(ok).toContainText('ws-note.txt')
  })

  test('L-03: interrupted large upload resumes from checkpoint', async ({
    page,
    seededRepo,
  }) => {
    await createBranch(seededRepo.namespace, seededRepo.repo, 'resume-wip', 'main')
    await mintSession(page, { mfa: true })
    const chunky = makeChunkyTemp()
    const chunkyName = path.basename(chunky)
    try {
      const dialog = await openUploadModal(page, seededRepo, 'resume-wip')
      await dialog.locator('input[name="file"]').setInputFiles(chunky)
      let chunkPuts = 0
      await page.route('**/versions/**/chunks**', async (route) => {
        if (route.request().method() !== 'PUT') {
          await route.continue()
          return
        }
        chunkPuts += 1
        if (chunkPuts === 2) {
          await route.fulfill({ status: 503, body: 'injected interrupt' })
          return
        }
        await route.continue()
      })
      await dialog
        .getByLabel('Commit message')
        .fill('E2E resume after injected chunk failure')
      await dialog.getByRole('button', { name: 'Upload' }).click()
      await expect(page.locator('p.error').first()).toBeVisible({ timeout: 120_000 })
      await page.unroute('**/versions/**/chunks**')

      const dialog2 = await openUploadModal(page, seededRepo, 'resume-wip')
      await dialog2.locator('input[name="file"]').setInputFiles(chunky)
      await dialog2
        .getByLabel('Commit message')
        .fill('E2E resume after injected chunk failure')
      await dialog2.getByRole('button', { name: 'Upload' }).click()
      await completeUploadCeremonyIfShown(page)
      const ok = page.locator('.manage-files-toast.flash-success, .flash-success').first()
      await expect(ok).toContainText(/Uploaded 1 file/, { timeout: 120_000 })
      await expect(ok).toContainText(/resumed from/i)
      await page.goto(repoPath(seededRepo, '/tree/resume-wip'))
      await expect(fileNameLink(page, chunkyName)).toBeVisible({ timeout: 30_000 })
    } finally {
      fs.unlinkSync(chunky)
    }
  })

  test('L-05: Cancel posts BFF cancel during large upload (#189)', async ({
    page,
    seededRepo,
  }) => {
    await createBranch(seededRepo.namespace, seededRepo.repo, 'cancel-wip', 'main')
    await mintSession(page, { mfa: true })
    const chunky = makeChunkyTemp()
    try {
      const dialog = await openUploadModal(page, seededRepo, 'cancel-wip')
      await dialog.locator('input[name="file"]').setInputFiles(chunky)
      await dialog.getByLabel('Commit message').fill('E2E Cancel hits BFF cancel')

      let cancelPosts = 0
      await page.route('**/versions/**/cancel', async (route) => {
        if (route.request().method() === 'POST') cancelPosts += 1
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'ok',
            status_message: 'resource_deleted',
            chunks: 'cleaned',
          }),
        })
      })
      await page.route('**/versions/**/chunks**', async (route) => {
        if (route.request().method() !== 'PUT') {
          await route.continue()
          return
        }
        await new Promise((r) => setTimeout(r, 800))
        await route.continue()
      })

      await dialog.getByRole('button', { name: 'Upload' }).click()
      await expect(dialog.getByRole('button', { name: /^Stop$/i })).toBeVisible({
        timeout: 60_000,
      })
      await dialog.getByRole('button', { name: /^Cancel$/i }).click()
      await expect(dialog).toBeHidden({ timeout: 30_000 })
      await expect.poll(() => cancelPosts, { timeout: 15_000 }).toBeGreaterThan(0)
    } finally {
      fs.unlinkSync(chunky)
    }
  })

  test('L-04: Stop pauses without cancel; Resume continues (#189)', async ({
    page,
    seededRepo,
  }) => {
    await createBranch(seededRepo.namespace, seededRepo.repo, 'stop-wip', 'main')
    await mintSession(page, { mfa: true })
    const chunky = makeChunkyTemp()
    const chunkyName = path.basename(chunky)
    try {
      const dialog = await openUploadModal(page, seededRepo, 'stop-wip')
      await dialog.locator('input[name="file"]').setInputFiles(chunky)
      await dialog
        .getByLabel('Commit message')
        .fill('E2E Stop then Resume without server cancel')

      let cancelPosts = 0
      await page.route('**/versions/**/cancel', async (route) => {
        if (route.request().method() === 'POST') cancelPosts += 1
        await route.continue()
      })
      // Slow first chunk PUTs so Stop is clickable mid-flight.
      let chunkPuts = 0
      await page.route('**/versions/**/chunks**', async (route) => {
        if (route.request().method() !== 'PUT') {
          await route.continue()
          return
        }
        chunkPuts += 1
        if (chunkPuts <= 2) await new Promise((r) => setTimeout(r, 800))
        await route.continue()
      })

      await dialog.getByRole('button', { name: 'Upload' }).click()
      await expect(dialog.getByRole('button', { name: /^Stop$/i })).toBeVisible({
        timeout: 60_000,
      })
      await dialog.getByRole('button', { name: /^Stop$/i }).click()
      await expect(dialog.getByRole('button', { name: /^Resume$/i })).toBeVisible({
        timeout: 60_000,
      })
      await expect(dialog.getByTestId('upload-status')).toContainText(/Stopped/i)
      // Stay paused briefly — must not auto-resume or POST cancel.
      await page.waitForTimeout(1500)
      await expect(dialog.getByRole('button', { name: /^Resume$/i })).toBeVisible()
      expect(cancelPosts).toBe(0)

      await page.unroute('**/versions/**/chunks**')
      await dialog.getByRole('button', { name: /^Resume$/i }).click()
      await completeUploadCeremonyIfShown(page)
      const ok = page.locator('.manage-files-toast.flash-success, .flash-success').first()
      await expect(ok).toContainText(/Uploaded 1 file/, { timeout: 120_000 })
      expect(cancelPosts).toBe(0)
      await page.goto(repoPath(seededRepo, '/tree/stop-wip'))
      await expect(fileNameLink(page, chunkyName)).toBeVisible({ timeout: 30_000 })
    } finally {
      fs.unlinkSync(chunky)
    }
  })

  test('L-01: chunked path used for large files', async ({
    page,
    seededRepo,
  }) => {
    // Tip-changing merge cannot target validated main — use a working branch.
    await createBranch(seededRepo.namespace, seededRepo.repo, 'upload-wip', 'main')
    await mintSession(page, { mfa: true })
    const chunky = makeChunkyTemp()
    const chunkyName = path.basename(chunky)
    try {
      const dialog = await openUploadModal(page, seededRepo, 'upload-wip')
      await dialog.locator('input[name="file"]').setInputFiles(chunky)
      await dialog.getByLabel('Destination directory').fill('bulk')
      await dialog
        .getByLabel('Commit message')
        .fill('E2E large chunked upload onto upload-wip branch')
      await dialog.getByRole('button', { name: 'Upload' }).click()
      await completeUploadCeremonyIfShown(page)

      const ok = page.locator('.manage-files-toast.flash-success, .flash-success').first()
      await expect(ok).toContainText(/Uploaded 1 file/, { timeout: 120_000 })
      await expect(ok).toContainText(/chunked/)
      await expect(ok).toContainText(/chunks/)

      await page.goto(repoPath(seededRepo, '/tree/upload-wip/bulk'))
      await expect(fileNameLink(page, chunkyName)).toBeVisible({ timeout: 30_000 })
    } finally {
      fs.unlinkSync(chunky)
    }
  })

  test('L-02: large upload staged in stage section', async ({
    page,
    seededRepo,
  }) => {
    const ws = await createWorkspace(
      seededRepo.namespace,
      seededRepo.repo,
      'main',
      'large-ws',
    )
    const chunky = makeChunkyTemp()
    try {
      await page.goto(
        repoPath(seededRepo, `/stages/${encodeURIComponent(ws.id)}`),
      )
      const form = page.locator('section.panel', { hasText: 'Upload file' })
      await expect(form.getByRole('button', { name: 'Stage upload' })).toBeVisible({
        timeout: 30_000,
      })
      await form.locator('input[name="file"]').setInputFiles(chunky)
      await form.getByRole('button', { name: 'Stage upload' }).click()

      await expect(
        page.locator('.flash-success, [role="status"]').first(),
      ).toContainText(/Staged/i, { timeout: 120_000 })
    } finally {
      fs.unlinkSync(chunky)
    }
  })

  test('legacy /upload route opens unified Upload modal', async ({
    page,
    seededRepo,
  }) => {
    await page.goto(repoPath(seededRepo, '/upload'))
    await expect(
      page.getByRole('dialog').getByRole('heading', { name: 'Upload' }),
    ).toBeVisible({
      timeout: 30_000,
    })
  })
})
