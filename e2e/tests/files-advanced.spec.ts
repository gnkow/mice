import {
  test,
  expect,
  repoPath,
  acceptConfirmModal,
  fileRowAction,
  fileNameLink,
} from '../fixtures'
import {
  createBranch,
  getFileEntry,
  putFile,
} from '../helpers/oxenApi'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(__dirname, '../fixtures')

test.describe('files advanced (F-05–F-15)', () => {
  test('file and folder row menus open metadata for the selected path and scope', async ({ page, seededRepo }) => {
    await putFile(seededRepo.namespace, seededRepo.repo, 'main', 'nested/file.txt', 'inside\n', 'seed nested')
    await page.goto(repoPath(seededRepo, '/tree/main'))
    for (const [name, title, tag] of [
      ['readme.txt', 'Metadata: readme.txt', 'file-tag'],
      ['nested', 'Metadata: nested/', 'folder-tag'],
    ]) {
      await fileRowAction(page, name, 'Edit Metadata')
      const dialog = page.getByRole('dialog', { name: title, exact: true })
      await expect(dialog).toBeVisible()
      await dialog.getByLabel('Metadata scope').selectOption('branch')
      await expect(dialog.getByLabel('Scope revision')).toHaveValue('main')
      await dialog.getByLabel('Add tag', { exact: true }).fill(tag)
      await dialog.getByRole('button', { name: 'Add tag', exact: true }).click()
      await expect(dialog.getByTestId('meta-tags')).toContainText(tag)
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    }
    await fileRowAction(page, 'nested', 'Edit Metadata')
    const dialog = page.getByRole('dialog', { name: 'Metadata: nested/', exact: true })
    await dialog.getByLabel('Metadata scope').selectOption('branch')
    await expect(dialog.getByTestId('meta-tags')).toContainText('folder-tag')
    await expect(dialog.getByTestId('meta-tags')).not.toContainText('file-tag')
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await fileNameLink(page, 'nested').click()
    await page.getByRole('button', { name: 'Metadata', exact: true }).click()
    const folderDialog = page.getByRole('dialog', { name: 'Metadata: nested/', exact: true })
    await folderDialog.getByLabel('Metadata scope').selectOption('branch')
    await expect(folderDialog.getByTestId('meta-tags')).toContainText('folder-tag')
  })

  test('TC-F-02b: Download button triggers browser download', async ({
    page,
    seededRepo,
  }) => {
    await page.goto(repoPath(seededRepo, '/blob/main/readme.txt'))
    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download', exact: true }).click()
    const download = await downloadPromise
    expect(await download.failure()).toBeNull()
    expect(download.suggestedFilename()).toBe('readme.txt')
  })

  test('TC-F-02c: image blob shows img preview', async ({
    page,
    seededRepo,
  }) => {
    const png = fs.readFileSync(path.join(fixtures, 'pixel.png'))
    await putFile(
      seededRepo.namespace,
      seededRepo.repo,
      'main',
      'assets/pixel.png',
      png,
      'add pixel',
      'pixel.png',
    )

    await page.goto(repoPath(seededRepo, '/blob/main/assets/pixel.png'))
    await expect(page.getByRole('heading', { name: 'pixel.png' })).toBeVisible()
    const img = page.locator('img.img-preview')
    await expect(img).toBeVisible({ timeout: 30_000 })
    await expect(img).toHaveAttribute('src', /blob:|data:/)
  })

  test('TC-F-04b: delete directory from tree', async ({ page, seededRepo }) => {
    await putFile(
      seededRepo.namespace,
      seededRepo.repo,
      'main',
      'nested/dir/file.txt',
      'inside\n',
      'seed nested',
    )

    await page.goto(repoPath(seededRepo, '/tree/main'))
    await expect(fileNameLink(page, 'nested')).toBeVisible({
      timeout: 15_000,
    })

    await fileRowAction(page, 'nested', 'Delete')
    await acceptConfirmModal(page)

    // Directory deletes remove the folder row (no deleted-hint stub for dirs).
    await expect(
      page.locator('a.file-name-link', { hasText: /^nested$/ }),
    ).toHaveCount(0, { timeout: 30_000 })
  })

  test('TC-F-16: Download (version store)', async ({ page, seededRepo }) => {
    await page.goto(repoPath(seededRepo, '/blob/main/readme.txt'))
    await page.getByTestId('blob-tab-details').click()
    await expect(page.locator('dt', { hasText: 'Content hash' })).toBeVisible({
      timeout: 15_000,
    })

    await page.locator('details.blob-ops-menu').getByText('More').click()
    const downloadPromise = page.waitForEvent('download', { timeout: 30_000 })
    await page
      .getByRole('menuitem', { name: 'Download (version store)' })
      .click()

    const downloadOrError = await Promise.race([
      downloadPromise.then((d) => ({ kind: 'download' as const, d })),
      page
        .locator('main .flash-error')
        .waitFor({ state: 'visible', timeout: 30_000 })
        .then(() => ({ kind: 'error' as const })),
    ])

    if (downloadOrError.kind === 'download') {
      expect(await downloadOrError.d.failure()).toBeNull()
    } else {
      await expect(page.locator('main .flash-error')).not.toHaveText('')
    }
  })

  test('F-05: move / rename file via tree dialog', async ({
    page,
    seededRepo,
  }) => {
    await page.goto(repoPath(seededRepo, '/tree/main'))
    await fileRowAction(page, 'readme.txt', 'Move')

    await expect(page.getByTestId('path-change-move')).toBeVisible()
    await page.getByLabel('Destination path').fill('docs/readme.txt')
    await page
      .getByTestId('path-change-move')
      .getByRole('button', { name: 'Move' })
      .click()

    await expect(page.locator('main .flash-success')).toContainText(/Moved/i, {
      timeout: 30_000,
    })
    await page.goto(repoPath(seededRepo, '/tree/main/docs'))
    await expect(fileNameLink(page, 'readme.txt')).toBeVisible({
      timeout: 15_000,
    })
  })

  test('F-06 F-07 F-12 F-15: blob metadata, refresh, version store, history', async ({
    page,
    seededRepo,
  }) => {
    await putFile(
      seededRepo.namespace,
      seededRepo.repo,
      'main',
      'readme.txt',
      'hello v2\n',
      'update readme',
    )

    await page.goto(repoPath(seededRepo, '/blob/main/readme.txt'))
    await expect(page.getByRole('heading', { name: 'readme.txt' })).toBeVisible()
    await page.getByTestId('blob-tab-details').click()
    await expect(page.locator('dt', { hasText: 'Content hash' })).toBeVisible()
    await expect(page.locator('dd.mono').first()).not.toHaveText('')

    await page.locator('details.blob-ops-menu').getByText('More').click()
    await page.getByRole('menuitem', { name: 'Refresh metadata' }).click()
    await expect(page.locator('main .flash-success')).toContainText(/Derived metadata refreshed/i, {
      timeout: 30_000,
    })

    await expect(page.locator('dt', { hasText: 'Stored hash' })).toBeVisible({
      timeout: 15_000,
    })
    await page.getByTestId('blob-tab-history').click()
    await expect(page.getByRole('heading', { name: /Versions from/ })).toBeVisible()
    await expect(page.getByRole('link', { name: /update readme/ })).toBeVisible()
  })

  test('F-08 F-14: export zip + download by hash tarball', async ({
    page,
    seededRepo,
  }) => {
    const entry = await getFileEntry(
      seededRepo.namespace,
      seededRepo.repo,
      'main',
      'readme.txt',
    )
    expect(entry?.hash).toBeTruthy()

    await page.goto(repoPath(seededRepo, '/import'))

    const zipDownload = page.waitForEvent('download')
    await page
      .locator('section', { hasText: 'Export zip' })
      .getByRole('button', { name: 'Download zip' })
      .click()
    const zip = await zipDownload
    expect(zip.suggestedFilename()).toMatch(/\.zip$/)

    await page
      .locator('details', { hasText: 'Download by content hash' })
      .locator('summary')
      .click()
    await page
      .locator('details', { hasText: 'Download by content hash' })
      .getByLabel(/Hashes/)
      .fill(entry!.hash!)
    const tgzDownload = page.waitForEvent('download')
    await page
      .locator('details', { hasText: 'Download by content hash' })
      .getByRole('button', { name: 'Download .tgz' })
      .click()
    const tgz = await tgzDownload
    expect(tgz.suggestedFilename()).toMatch(/\.tgz$/)
    await expect(page.locator('main .flash-success')).toContainText(/tarball/i)
  })

  test('F-09: URL import controls are gone (disabled)', async ({
    page,
    seededRepo,
  }) => {
    // Import form needs a non-validated tip (#173).
    await createBranch(seededRepo.namespace, seededRepo.repo, 'import-wip', 'main')
    await page.goto(repoPath(seededRepo, '/import?branch=import-wip'))
    await page.getByRole('tab', { name: 'Import' }).click()
    await expect(page.getByRole('heading', { name: 'Import from URL' })).toHaveCount(0)
    await expect(page.getByLabel('Download URL')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Import URL' })).toHaveCount(0)
    await expect(
      page.getByRole('heading', { name: 'Upload zip archive' }),
    ).toBeVisible()
  })

  test('F-09b: Import/Export has no Tree Upload shortcut (#172)', async ({
    page,
    seededRepo,
  }) => {
    await page.goto(repoPath(seededRepo, '/import?branch=main'))
    await expect(
      page.locator('a[href*="manage=upload"]'),
    ).toHaveCount(0)
  })

  test('F-173a: Import steers off validated main (#173)', async ({
    page,
    seededRepo,
  }) => {
    await createBranch(seededRepo.namespace, seededRepo.repo, 'steer-wip', 'main')
    await page.goto(repoPath(seededRepo, '/import?branch=main'))
    await page.getByRole('tab', { name: 'Import' }).click()
    const pick = page.getByTestId('import-branch-pick').locator('select')
    await expect(pick).toBeVisible({ timeout: 20_000 })
    await expect(pick).toHaveValue('steer-wip')
    const values = await pick.locator('option').evaluateAll((opts) =>
      opts.map((o) => (o as HTMLOptionElement).value),
    )
    expect(values).not.toContain('main')
    expect(values).toContain('steer-wip')
  })

  test('F-173b: Tree hides Manage Files write on validated tip (#173)', async ({
    page,
    seededRepo,
  }) => {
    await page.goto(repoPath(seededRepo, '/tree/main'))
    const manage = page.locator('details').filter({ hasText: 'Manage Files' })
    // Export-only chrome may remain; tip-changing Upload must not.
    if ((await manage.count()) > 0) {
      await manage.locator('summary').click()
      await expect(manage.getByRole('button', { name: /^Upload$/i })).toHaveCount(0)
      await expect(manage.getByRole('button', { name: /^Import$/i })).toHaveCount(0)
    } else {
      await expect(page.getByText(/validated/i).first()).toBeVisible()
    }
  })

  test('F-10: upload & unpack zip archive', async ({ page, seededRepo }) => {
    // Tip-changing import.zip cannot target validated main.
    await createBranch(seededRepo.namespace, seededRepo.repo, 'zip-wip', 'main')
    await page.goto(repoPath(seededRepo, '/import?branch=zip-wip'))
    await page.getByRole('tab', { name: 'Import' }).click()
    const section = page.locator('section', { hasText: 'Upload zip archive' })
    await section.locator('input[name="file"]').setInputFiles(
      path.join(fixtures, 'sample.zip'),
    )
    await section.getByLabel('Destination directory').fill('from-zip')
    await section.getByRole('button', { name: 'Unpack' }).click()
    await expect(page.locator('main .flash-success')).toContainText(/Zip unpacked/i, {
      timeout: 30_000,
    })

    await page.goto(repoPath(seededRepo, '/tree/zip-wip/from-zip'))
    await expect(page.getByRole('link', { name: /zip-src|unpacked/ })).toBeVisible({
      timeout: 15_000,
    })
  })

  test('F-10b: unpack stored zip from Data tab with dest + message', async ({
    page,
    seededRepo,
  }) => {
    await createBranch(seededRepo.namespace, seededRepo.repo, 'zip-row', 'main')
    await page.goto(
      repoPath(seededRepo, '/tree/zip-row?manage=import'),
    )
    const importModal = page.getByRole('dialog', { name: 'Import zip archive' })
    await importModal.locator('input[name="file"]').setInputFiles(
      path.join(fixtures, 'sample.zip'),
    )
    await importModal.getByRole('button', { name: 'Upload', exact: true }).click()
    await expect(page.getByRole('dialog', { name: 'Import zip archive' })).toHaveCount(0, {
      timeout: 30_000,
    })
    await expect(fileNameLink(page, 'sample.zip')).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.locator('a.hub-path-up')).toHaveCount(0)

    await fileRowAction(page, 'sample.zip', 'Unpack')

    const unpack = page.getByRole('dialog', { name: 'Unpack zip' })
    await unpack.getByLabel('Destination directory').fill('from-row')
    await unpack.getByLabel('Commit message').fill('Unpack sample from Data tab')
    await unpack.getByRole('button', { name: 'Unpack', exact: true }).click()

    await expect(page.getByText(/Unpacked sample\.zip/i)).toBeVisible({
      timeout: 30_000,
    })
    await page.goto(repoPath(seededRepo, '/tree/zip-row/from-row'))
    await expect(fileNameLink(page, /zip-src|unpacked/)).toBeVisible({
      timeout: 15_000,
    })
  })

  test('F-11: download by hash from blob page', async ({ page, seededRepo }) => {
    await page.goto(repoPath(seededRepo, '/blob/main/readme.txt'))
    await page.locator('details.blob-ops-menu').getByText('More').click()
    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: 'Download by hash' }).click()
    const download = await downloadPromise
    expect(await download.failure()).toBeNull()
    await expect(page.locator('main .flash-success')).toContainText(/Downloaded .* by content hash/i, {
      timeout: 15_000,
    })
  })

  test('F-03 path + tree export via Manage Files', async ({
    page,
    seededRepo,
  }) => {
    await putFile(
      seededRepo.namespace,
      seededRepo.repo,
      'main',
      'notes/a.txt',
      'a\n',
      'note a',
    )

    await page.goto(repoPath(seededRepo, '/tree/main?manage=export'))
    const dialog = page.getByRole('dialog', { name: 'Export' })
    await expect(dialog).toBeVisible({ timeout: 15_000 })
    const exportDl = page.waitForEvent('download')
    await dialog.getByRole('button', { name: 'Download zip' }).click()
    expect((await exportDl).suggestedFilename()).toMatch(/\.zip$/)
  })

  test('branch tip shown (B-03) after create on feature', async ({
    page,
    seededRepo,
  }) => {
    await createBranch(
      seededRepo.namespace,
      seededRepo.repo,
      'feature',
      'main',
    )
    await page.goto(repoPath(seededRepo, '/branches'))
    const row = page.locator('tr[data-branch="feature"]')
    await expect(row).toHaveAttribute('data-commit-id', /^[a-f0-9]{8,}$/)
  })
})
