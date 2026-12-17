import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type CommandRuntime from '@deepseek-ai/dsh-commands'
import { afterEach, describe, expect, it } from 'vitest'
import { createCordisHarness, executeTool } from './harness.ts'
import type { CordisHarness } from './harness.ts'

const TOOL_NAMES = [
  'llmwiki_status',
  'llmwiki_add_source',
  'llmwiki_list_sources',
  'llmwiki_read_source',
  'llmwiki_search',
  'llmwiki_list_pages',
  'llmwiki_read_page',
  'llmwiki_upsert_page',
  'llmwiki_lint',
]
const active: CordisHarness[] = []
afterEach(async () => Promise.all(active.splice(0).map(harness => harness.dispose())))

async function invoke(ctx: Context, name: string, args: unknown) {
  const result = await executeTool(ctx, name, args)
  if (result.isError) throw new Error(result.error.message)
  return result.value
}

function isUnknownRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function commandAgent(): Parameters<CommandRuntime['execute']>[0] {
  return { session: { append: () => ({ seq: 0 }) } } as unknown as Parameters<CommandRuntime['execute']>[0]
}

async function hashTree(root: string): Promise<string> {
  const hash = createHash('sha256')
  async function visit(directory: string, relative = ''): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    for (const entry of entries) {
      const logical = relative ? `${relative}/${entry.name}` : entry.name
      if (logical === '.index' || logical.startsWith('.index/')) continue
      const path = join(directory, entry.name)
      hash.update(logical).update(entry.isDirectory() ? 'directory' : await readFile(path))
      if (entry.isDirectory()) await visit(path, logical)
    }
  }
  await visit(root)
  return hash.digest('hex')
}

async function createHarness(): Promise<CordisHarness> {
  const harness = await createCordisHarness()
  active.push(harness)
  return harness
}

async function mountDependencies(harness: CordisHarness): Promise<void> {
  await Promise.all([
    harness.loader.create({ name: '@deepseek-ai/dsh-session-data-persisted' }),
    harness.loader.create({ name: '@deepseek-ai/dsh-session-projection' }),
    harness.loader.create({ name: '@deepseek-ai/dsh-tools' }),
    harness.loader.create({ name: '@deepseek-ai/dsh-tool-registry-native' }),
    harness.loader.create({ name: '@deepseek-ai/dsh-commands' }),
    harness.loader.create({ name: '@deepseek-ai/dsh-system-prompt' }),
  ])
  await harness.loader.await()
}

async function mountComposition(harness: CordisHarness): Promise<string> {
  const pending = harness.loader.create({ name: '@evegoodevening/dsh-llmwiki', config: { root: harness.root } })
  await Promise.resolve()
  await mountDependencies(harness)
  return pending
}

describe('real Loader composition from the scoped package specifier', () => {
  it('activates after dependencies regardless of row order and runs every registry surface', async () => {
    const harness = await createHarness()
    const pending = harness.loader.create({
      name: '@evegoodevening/dsh-llmwiki',
      config: { root: harness.root, maxResults: 2, maxSnippetBytes: 80 },
    })
    await Promise.resolve()
    expect(harness.ctx.llmwiki).toBeUndefined()
    await mountDependencies(harness)
    await pending
    await harness.loader.await()
    expect(harness.ctx.tools.getAll().map(schema => schema.name)).toEqual(TOOL_NAMES)

    const status = await invoke(harness.ctx, 'llmwiki_status', { irrelevant: true })
    expect(status).toEqual({
      initialized: false,
      sourceCount: 0,
      pageCount: 0,
      schemaText: null,
      index: { present: false, fresh: false, formatVersion: null, sectionCount: 0 },
    })
    expect(await invoke(harness.ctx, 'llmwiki_status', {})).toEqual(status)
    const sourceContent = 'alpha evidence'
    const source = await invoke(harness.ctx, 'llmwiki_add_source', { name: 'Loader evidence', content: sourceContent, origin: 'loader-e2e', unknown: 1 }) as { id: string }
    const sourceCatalog = await invoke(harness.ctx, 'llmwiki_list_sources', { limit: 2, unknown: '/tmp' })
    if (!isUnknownRecord(sourceCatalog)) throw new TypeError('Expected source catalog object')
    const rawSourceItems: unknown = sourceCatalog.items
    if (!Array.isArray(rawSourceItems)) throw new TypeError('Expected source catalog items array')
    const sourceItems: readonly unknown[] = rawSourceItems
    const sourceItem = sourceItems[0]
    if (!isUnknownRecord(sourceItem) || typeof sourceItem.capturedAt !== 'string') {
      throw new TypeError('Expected source catalog item with capturedAt string')
    }
    expect(sourceCatalog).toEqual({
      items: [{
        id: source.id,
        name: 'Loader evidence',
        mediaType: 'text/plain; charset=utf-8',
        byteCount: Buffer.byteLength(sourceContent),
        capturedAt: sourceItem.capturedAt,
        origin: 'loader-e2e',
      }],
      nextCursor: null,
    })
    await expect(invoke(harness.ctx, 'llmwiki_read_source', { id: source.id })).resolves.toMatchObject({ content: sourceContent })
    await invoke(harness.ctx, 'llmwiki_upsert_page', {
      expectedSha256: null, id: 'alpha', title: 'Alpha', summary: 'Loader composition.', sources: [source.id], body: '# Alpha\n\nalpha evidence', ignored: '/tmp',
    })
    const canonicalPage = `---\ntitle: "Alpha"\nsummary: "Loader composition."\nsources:\n  - "${source.id}"\n---\n\n# Alpha\n\nalpha evidence\n`
    const pageCatalog = await invoke(harness.ctx, 'llmwiki_list_pages', { limit: 2, ignored: true })
    expect(pageCatalog).toEqual({
      items: [{
        id: 'alpha',
        title: 'Alpha',
        summary: 'Loader composition.',
        sources: [source.id],
        byteCount: Buffer.byteLength(canonicalPage),
        sha256: createHash('sha256').update(canonicalPage).digest('hex'),
      }],
      nextCursor: null,
    })
    await expect(invoke(harness.ctx, 'llmwiki_search', { query: 'alpha' })).resolves.toHaveLength(1)
    await expect(invoke(harness.ctx, 'llmwiki_read_page', { id: 'alpha' })).resolves.toEqual({
      id: 'alpha',
      markdown: canonicalPage,
      sha256: createHash('sha256').update(canonicalPage).digest('hex'),
      metadata: { title: 'Alpha', summary: 'Loader composition.', sources: [source.id] },
    })
    await expect(invoke(harness.ctx, 'llmwiki_lint', {})).resolves.toMatchObject({ errorCount: 0 })
    const command = await harness.ctx.commands.execute(commandAgent(), '/wiki status', [], new AbortController().signal)
    expect(command?.result).toMatchObject({ kind: 'success' })
    expect(await readFile(join(harness.root, 'pages', 'alpha.md'), 'utf8')).toContain('alpha evidence')
    expect(await readFile(join(harness.root, 'sources', source.id, 'content'), 'utf8')).toBe('alpha evidence')
  }, 120_000)

  it('disables, removes, and re-enables without duplicates or changing durable wiki bytes', async () => {
    const harness = await createHarness()
    const id = await mountComposition(harness)
    const source = await invoke(harness.ctx, 'llmwiki_add_source', { name: 'Evidence', content: 'persistent alpha' }) as { id: string }
    await invoke(harness.ctx, 'llmwiki_upsert_page', { expectedSha256: null, id: 'alpha', title: 'Alpha', summary: 'Persistent.', sources: [source.id], body: '# Alpha\n\npersistent alpha' })
    const pageBytes = await readFile(join(harness.root, 'pages', 'alpha.md'))
    const pageHash = createHash('sha256').update(pageBytes).digest('hex')
    const before = await hashTree(harness.root)

    await harness.loader.resolve(id).update({ disabled: true })
    expect(harness.ctx.tools.getAll()).toEqual([])
    await harness.loader.resolve(id).update({ disabled: false })
    expect(harness.ctx.tools.getAll().map(schema => schema.name)).toEqual(TOOL_NAMES)
    expect((await harness.ctx.systemPrompt.assemble()).sections.filter(section => section.name === 'tool:llmwiki')).toHaveLength(1)
    expect(await invoke(harness.ctx, 'llmwiki_read_page', { id: 'alpha' })).toEqual({
      id: 'alpha',
      markdown: `---\ntitle: "Alpha"\nsummary: "Persistent."\nsources:\n  - "${source.id}"\n---\n\n# Alpha\n\npersistent alpha\n`,
      sha256: pageHash,
      metadata: { title: 'Alpha', summary: 'Persistent.', sources: [source.id] },
    })

    harness.loader.remove(id)
    await harness.loader.await()
    expect(harness.ctx.tools.getAll()).toEqual([])
    await harness.loader.create({ name: '@evegoodevening/dsh-llmwiki', config: { root: harness.root } })
    expect(harness.ctx.tools.getAll().map(schema => schema.name)).toEqual(TOOL_NAMES)
    expect((await harness.ctx.systemPrompt.assemble()).sections.filter(section => section.name === 'tool:llmwiki')).toHaveLength(1)
    expect(await hashTree(harness.root)).toBe(before)
  }, 120_000)

  it('keeps activation pending while a required service is missing and unloads when it disappears', async () => {
    const harness = await createCordisHarness()
    active.push(harness)
    const pending = harness.loader.create({ name: '@evegoodevening/dsh-llmwiki', config: { root: harness.root } })
    await Promise.resolve()
    expect(harness.ctx.llmwiki).toBeUndefined()
    await Promise.all([
      harness.loader.create({ name: '@deepseek-ai/dsh-session-data-persisted' }),
      harness.loader.create({ name: '@deepseek-ai/dsh-session-projection' }),
      harness.loader.create({ name: '@deepseek-ai/dsh-tools' }),
      harness.loader.create({ name: '@deepseek-ai/dsh-tool-registry-native' }),
      harness.loader.create({ name: '@deepseek-ai/dsh-commands' }),
    ])
    expect(harness.ctx.llmwiki).toBeUndefined()
    const systemPromptId = await harness.loader.create({ name: '@deepseek-ai/dsh-system-prompt' })
    await pending
    await harness.loader.await()
    expect(harness.ctx.llmwiki).toBeDefined()
    harness.loader.remove(systemPromptId)
    await harness.loader.await()
    expect(harness.ctx.llmwiki).toBeUndefined()
    expect(harness.ctx.systemPrompt).toBeUndefined()
    expect(harness.ctx.tools?.getAll() ?? []).toEqual([])
    await harness.loader.create({ name: '@deepseek-ai/dsh-system-prompt' })
    await harness.loader.await()
    expect(harness.ctx.llmwiki).toBeDefined()
    expect((await harness.ctx.systemPrompt.assemble()).sections.filter(section => section.name === 'tool:llmwiki')).toHaveLength(1)
    expect(harness.ctx.tools.getAll().map(schema => schema.name)).toEqual(TOOL_NAMES)
  }, 120_000)

  it('reports invalid package compositions without activating them and still permits valid entries', async () => {
    const harness = await createHarness()
    const errors: unknown[] = []
    const disposeExporter = harness.ctx.logger.exporter({
      export(message) {
        if (message.type === 'error') errors.push(...message.args as unknown[])
      },
    })
    try {
      const missingId = await harness.loader.create({ name: 'definitely-missing-llmwiki-package' })
      await harness.loader.await()
      expect(harness.loader.resolve(missingId).fiber).toBeUndefined()
      expect(errors).toContainEqual(expect.objectContaining({ code: 'ERR_MODULE_NOT_FOUND' }))
      await expect(harness.loader.create({ name: 'node:fs' })).rejects.toBeInstanceOf(Error)
      expect(harness.ctx.llmwiki).toBeUndefined()
      await mountComposition(harness)
      expect(harness.ctx.tools.getAll().map(schema => schema.name)).toEqual(TOOL_NAMES)
      expect(await invoke(harness.ctx, 'llmwiki_status', {})).toMatchObject({ initialized: false })
    } finally {
      await disposeExporter()
    }
  }, 120_000)
})
