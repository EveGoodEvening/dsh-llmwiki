import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionData from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime, { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolBatchInput } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { registerLlmWikiCommand } from '../src/command.ts'
import { resolveConfig } from '../src/config.ts'
import { LlmWikiError } from '../src/errors.ts'
import { pageId, sourceId } from '../src/ids.ts'
import { LLMWIKI_PROMPT_SECTION, registerLlmWikiPrompt } from '../src/prompt.ts'
import { presentLlmWikiCall, presentLlmWikiResult } from '../src/presentation.ts'
import { registerLlmWikiTools } from '../src/tools.ts'
import { createRuntimeHarness, createServiceHarness, executeTool, mountRuntimeServices, mountSourcePlugin } from './harness.ts'

const TOOL_NAMES = [
  'llmwiki_add_source',
  'llmwiki_lint',
  'llmwiki_list_pages',
  'llmwiki_list_sources',
  'llmwiki_read_page',
  'llmwiki_read_source',
  'llmwiki_search',
  'llmwiki_status',
  'llmwiki_upsert_page',
] as const
const TOOL_REGISTRATION_ORDER = [
  'llmwiki_status',
  'llmwiki_add_source',
  'llmwiki_list_sources',
  'llmwiki_read_source',
  'llmwiki_search',
  'llmwiki_list_pages',
  'llmwiki_read_page',
  'llmwiki_upsert_page',
  'llmwiki_lint',
] as const

const active: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(active.splice(0).map(dispose => dispose()))
})

async function createPluginHarness(config: Parameters<typeof createServiceHarness>[0] = {}) {
  const serviceHarness = await createServiceHarness(config)
  let sessionDataFiber: Fiber | undefined
  let projectionsFiber: Fiber | undefined
  let toolsFiber: Fiber | undefined
  let registryFiber: Fiber | undefined
  let promptFiber: Fiber | undefined
  let adapterFiber: Fiber | undefined
  active.push(async () => {
    await adapterFiber?.dispose()
    await registryFiber?.dispose()
    await toolsFiber?.dispose()
    await promptFiber?.dispose()
    await projectionsFiber?.dispose()
    await sessionDataFiber?.dispose()
    await serviceHarness.dispose()
  })
  sessionDataFiber = serviceHarness.ctx.plugin(SessionData)
  await sessionDataFiber.await()
  projectionsFiber = serviceHarness.ctx.plugin(SessionProjections)
  await projectionsFiber.await()
  promptFiber = serviceHarness.ctx.plugin(SystemPrompt, {})
  await promptFiber.await()
  toolsFiber = serviceHarness.ctx.plugin(ToolRuntime)
  await toolsFiber.await()
  registryFiber = serviceHarness.ctx.plugin(NativeToolRegistry)
  await registryFiber.await()
  adapterFiber = serviceHarness.ctx.inject(['tools', 'systemPrompt', 'llmwiki'], (ctx: Context) => {
    registerLlmWikiPrompt(ctx)
    registerLlmWikiTools(ctx)
  })
  await adapterFiber.await()
  return { ...serviceHarness, adapterFiber }
}

async function invoke(ctx: Context, name: string, args: unknown, signal?: AbortSignal) {
  const result = await executeTool(ctx, name, args, signal)
  if (result.isError) throw new Error(result.error.message)
  return result.value
}

type CommandAgent = Parameters<CommandRuntime['execute']>[0]

interface CommandHarnessTarget {
  readonly ctx: Context
  readonly agent: CommandAgent
}

interface CommandLifecycleEvent {
  readonly type: string
  readonly data: Readonly<Record<string, unknown>>
}
interface CommandAgentInstrumentation {
  readonly agent: CommandAgent
  readonly lifecycle: CommandLifecycleEvent[]
  readonly modelServiceCall: Mock<(property: PropertyKey, args: readonly unknown[]) => unknown>
}

function isUnknownRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null
}

function commandAgent(cwd?: string): CommandAgentInstrumentation {
  const lifecycle: CommandLifecycleEvent[] = []
  const modelServiceCall = vi.fn<(property: PropertyKey, args: readonly unknown[]) => unknown>()
  const session = {
    ...(cwd === undefined ? {} : { header: { cwd } }),
    append: (type: string, data: unknown) => {
      if (!isUnknownRecord(data)) throw new TypeError(`Expected object data for ${type}`)
      lifecycle.push({ type, data })
      return { seq: lifecycle.length - 1 }
    },
  }
  const agent = new Proxy({ session }, {
    get(target, property): unknown {
      if (property === 'session') return target.session
      return (...args: unknown[]): unknown => modelServiceCall(property, args)
    },
  }) as unknown as CommandAgent
  return { agent, lifecycle, modelServiceCall }
}

async function createCommandHarness(config: Parameters<typeof createServiceHarness>[0] = {}) {
  const serviceHarness = await createServiceHarness(config)
  let commandsFiber: Fiber | undefined
  let adapterFiber: Fiber | undefined
  active.push(async () => {
    await adapterFiber?.dispose()
    await commandsFiber?.dispose()
    await serviceHarness.dispose()
  })
  commandsFiber = serviceHarness.ctx.plugin(CommandRuntime)
  await commandsFiber.await()
  const commandTarget = commandAgent()
  adapterFiber = serviceHarness.ctx.inject(['commands', 'llmwiki'], (ctx: Context) => {
    registerLlmWikiCommand(ctx, resolveConfig({ ...config, root: serviceHarness.root }))
  })
  await adapterFiber.await()
  return { ...serviceHarness, commandsFiber, adapterFiber, ...commandTarget }
}

async function runCommand(
  harness: CommandHarnessTarget,
  line: string,
  signal = new AbortController().signal,
) {
  const execution = await harness.ctx.commands.execute(harness.agent, line, [], signal)
  expect(execution).toBeDefined()
  return execution!.result
}

describe('llmwiki tools', () => {
  it('registers exactly nine tools and exercises the complete workflow through the real registry', async () => {
    const harness = await createPluginHarness({ maxResults: 1, maxSnippetBytes: 64, maxSourceBytes: 1024, maxPageBytes: 2048 })
    expect(harness.ctx.tools.getAll().map(schema => schema.name)).toEqual(TOOL_REGISTRATION_ORDER)
    expect([...TOOL_REGISTRATION_ORDER].sort()).toEqual(TOOL_NAMES)

    const initial = await invoke(harness.ctx, 'llmwiki_status', { ignored: 'cannot affect behavior' })
    expect(initial).toEqual({
      initialized: false,
      sourceCount: 0,
      pageCount: 0,
      schemaText: null,
      index: { present: false, fresh: false, formatVersion: null, sectionCount: 0 },
    })
    expect(await invoke(harness.ctx, 'llmwiki_status', {})).toEqual(initial)

    const source = await invoke(harness.ctx, 'llmwiki_add_source', { name: 'Evidence', content: 'Durable evidence about alpha.', origin: 'conversation', unknown: '/etc/passwd' }) as { id: string }
    const sources = await invoke(harness.ctx, 'llmwiki_list_sources', { limit: 1, unknown: '/etc/passwd' })
    if (!isUnknownRecord(sources)) throw new TypeError('Expected source catalog object')
    const rawSourceItems: unknown = sources.items
    if (!Array.isArray(rawSourceItems)) throw new TypeError('Expected source catalog items array')
    const sourceItems: readonly unknown[] = rawSourceItems
    const sourceItem = sourceItems[0]
    if (!isUnknownRecord(sourceItem) || typeof sourceItem.capturedAt !== 'string') {
      throw new TypeError('Expected source catalog item with capturedAt string')
    }
    expect(sources).toEqual({
      items: [{
        id: source.id,
        name: 'Evidence',
        mediaType: 'text/plain; charset=utf-8',
        byteCount: 29,
        capturedAt: sourceItem.capturedAt,
        origin: 'conversation',
      }],
      nextCursor: null,
    })
    const sourcePage = sources as { items: object[] }
    expect(Object.keys(sourcePage).sort()).toEqual(['items', 'nextCursor'])
    expect(Object.keys(sourcePage.items[0]!).sort()).toEqual(['byteCount', 'capturedAt', 'id', 'mediaType', 'name', 'origin'])
    const readSource = await invoke(harness.ctx, 'llmwiki_read_source', { id: source.id, offset: 0, limit: 8, unknown: 999 }) as { content: string; metadata: { id: string } }
    expect(readSource).toMatchObject({ content: 'Durable ', metadata: { id: source.id } })
    await expect(invoke(harness.ctx, 'llmwiki_read_source', { id: source.id, offset: 8 })).resolves.toMatchObject({ content: 'evidence about alpha.', byteStart: 8 })
    await expect(invoke(harness.ctx, 'llmwiki_read_source', { id: source.id, limit: 8 })).resolves.toMatchObject({ content: 'Durable ', byteStart: 0, byteEnd: 8 })
    await expect(invoke(harness.ctx, 'llmwiki_read_source', { id: source.id })).resolves.toMatchObject({ content: 'Durable evidence about alpha.', byteStart: 0, byteEnd: 29 })

    const upsert = await invoke(harness.ctx, 'llmwiki_upsert_page', { expectedSha256: null, id: 'alpha', title: 'Alpha', summary: 'Evidence-backed alpha.', sources: [source.id], body: '# Alpha\n\nDurable evidence.', path: '/tmp/escape' })
    const pages = await invoke(harness.ctx, 'llmwiki_list_pages', { limit: 1, ignored: true })
    if (!isUnknownRecord(pages)) throw new TypeError('Expected page catalog object')
    const rawPageItems: unknown = pages.items
    if (!Array.isArray(rawPageItems)) throw new TypeError('Expected page catalog items array')
    const pageItems: readonly unknown[] = rawPageItems
    const pageItem = pageItems[0]
    if (!isUnknownRecord(pageItem) || typeof pageItem.byteCount !== 'number' || typeof pageItem.sha256 !== 'string') {
      throw new TypeError('Expected page catalog item with byteCount number and sha256 string')
    }
    expect(pageItem.sha256).toMatch(/^[0-9a-f]{64}$/u)
    expect(pages).toEqual({
      items: [{
        id: 'alpha',
        title: 'Alpha',
        summary: 'Evidence-backed alpha.',
        sources: [source.id],
        byteCount: pageItem.byteCount,
        sha256: pageItem.sha256,
      }],
      nextCursor: null,
    })
    const pageCatalog = pages as { items: object[] }
    expect(Object.keys(pageCatalog).sort()).toEqual(['items', 'nextCursor'])
    expect(Object.keys(pageCatalog.items[0]!).sort()).toEqual(['byteCount', 'id', 'sha256', 'sources', 'summary', 'title'])
    expect(upsert).toMatchObject({ id: 'alpha', created: true })
    const page = await invoke(harness.ctx, 'llmwiki_read_page', { id: 'alpha' }) as { markdown: string; metadata: { sources: string[] } }
    expect(page.markdown).toContain('Durable evidence.')
    expect(page.metadata.sources).toEqual([source.id])

    const search = await invoke(harness.ctx, 'llmwiki_search', { query: 'durable', limit: 1, unknown: 100 }) as unknown[]
    expect(search).toHaveLength(1)
    const lint = await invoke(harness.ctx, 'llmwiki_lint', {})
    expect(lint).toMatchObject({ errorCount: 0 })

    for (const schema of harness.ctx.tools.getAll()) {
      const definition = harness.ctx.tools.get(schema.name)
      expect(definition).toBeDefined()
      const value = schema.name === 'llmwiki_status' ? initial
        : schema.name === 'llmwiki_add_source' ? source
        : schema.name === 'llmwiki_list_sources' ? sources
        : schema.name === 'llmwiki_read_source' ? readSource
        : schema.name === 'llmwiki_search' ? search
        : schema.name === 'llmwiki_list_pages' ? pages
        : schema.name === 'llmwiki_read_page' ? page
        : schema.name === 'llmwiki_upsert_page' ? upsert
        : lint
      expect(validateJsonSchemaValue(definition!.output.schema, value)).toEqual([])
      expect(JSON.parse(JSON.stringify(value))).toEqual(value)
    }
  })

  it('keeps every adapter on the captured root after process and caller cwd divergence', async () => {
    const originalCwd = process.cwd()
    const sharedBase = await mkdtemp(join(tmpdir(), 'dsh-llmwiki-adapter-root-'))
    active.push(() => rm(sharedBase, { recursive: true, force: true }))
    const activationCwd = join(sharedBase, 'activation')
    const laterProcessCwd = join(sharedBase, 'later-process')
    await Promise.all([mkdir(activationCwd), mkdir(laterProcessCwd)])
    const relativeRoot = 'shared'
    const sharedRoot = join(activationCwd, relativeRoot)
    const isolatedRoot = join(sharedBase, 'isolated')
    const [tools, commands] = await (async () => {
      try {
        process.chdir(activationCwd)
        return await Promise.all([
          createPluginHarness({ root: relativeRoot }),
          createCommandHarness({ root: relativeRoot }),
        ])
      } finally {
        process.chdir(originalCwd)
      }
    })()
    const isolated = await createPluginHarness({ root: isolatedRoot })
    const firstToolAgent = { session: { header: { cwd: join(sharedBase, 'tool-one') } } } as ToolBatchInput['agent']
    const secondToolAgent = { session: { header: { cwd: join(sharedBase, 'tool-two') } } } as ToolBatchInput['agent']

    process.chdir(laterProcessCwd)
    try {
      const expectedSourceId = '220df2de49fc01e439945c3224fe29cebbf464ada43dbab8ce46c0accbaa786f'
      const added = await executeTool(tools.ctx, 'llmwiki_add_source', { name: 'shared', content: 'captured-root evidence' }, undefined, firstToolAgent)
      if (added.isError || !isUnknownRecord(added.value) || typeof added.value.id !== 'string') throw new Error('tool mutation failed')
      expect(added.value.id).toBe(expectedSourceId)
      const read = await executeTool(tools.ctx, 'llmwiki_read_source', { id: expectedSourceId }, undefined, secondToolAgent)
      expect(read).toMatchObject({ isError: false, value: { id: expectedSourceId, content: 'captured-root evidence' } })

      const firstCommandAgent = commandAgent(join(sharedBase, 'command-one'))
      const secondCommandAgent = commandAgent(join(sharedBase, 'command-two'))
      await expect(runCommand({ ctx: commands.ctx, agent: firstCommandAgent.agent }, '/wiki status')).resolves.toEqual({
        kind: 'success',
        text: 'Wiki status\nInitialized: yes\nSources: 1\nPages: 0\nIndex: missing',
      })
      await expect(runCommand({ ctx: commands.ctx, agent: secondCommandAgent.agent }, '/wiki lint')).resolves.toEqual({
        kind: 'success',
        text: [
          'Wiki lint: 0 errors, 2 warnings across 3 files.',
          '- WARNING INDEX_MISSING .index: Derived search index is missing.',
          `- WARNING SOURCE_UNREFERENCED sources/${expectedSourceId}/metadata.json: Source is not referenced by any valid page.`,
        ].join('\n'),
      })
      await expect(commands.service.listSources()).resolves.toMatchObject({ items: [{ id: expectedSourceId }] })
      await expect(isolated.service.status()).resolves.toMatchObject({ initialized: false, sourceCount: 0 })
      await expect(isolated.service.listSources()).resolves.toMatchObject({ items: [] })
      await expect(stat(join(laterProcessCwd, relativeRoot))).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await stat(sharedRoot)).isDirectory()).toBe(true)
    } finally {
      process.chdir(originalCwd)
    }
  })

  it.each([
    ['llmwiki_read_source', 'a'.repeat(64)],
    ['llmwiki_read_page', 'missing'],
  ])('%s initializes a fresh host layout even when the requested record is missing', async (name, id) => {
    const harness = await createPluginHarness()
    await expect(stat(harness.root)).rejects.toMatchObject({ code: 'ENOENT' })

    for (const inspection of ['llmwiki_status', 'llmwiki_list_sources', 'llmwiki_list_pages', 'llmwiki_lint']) {
      const result = await executeTool(harness.ctx, inspection, {})
      expect(result.isError).toBe(false)
      await expect(stat(harness.root)).rejects.toMatchObject({ code: 'ENOENT' })
    }

    const missing = await executeTool(harness.ctx, name, { id })
    expect(missing.isError).toBe(true)
    expect(missing).not.toHaveProperty('value')
    expect((await stat(harness.root)).isDirectory()).toBe(true)
    expect((await readdir(harness.root)).sort()).toEqual(['.index', 'pages', 'schema.md', 'sources'])
    expect((await stat(join(harness.root, 'schema.md'))).isFile()).toBe(true)
    for (const directory of ['sources', 'pages', '.index']) {
      expect((await stat(join(harness.root, directory))).isDirectory()).toBe(true)
      expect(await readdir(join(harness.root, directory))).toEqual([])
    }
    await expect(invoke(harness.ctx, 'llmwiki_status', {})).resolves.toMatchObject({ initialized: true, sourceCount: 0, pageCount: 0 })
    await expect(invoke(harness.ctx, 'llmwiki_list_sources', {})).resolves.toEqual({ items: [], nextCursor: null })
    await expect(invoke(harness.ctx, 'llmwiki_list_pages', {})).resolves.toEqual({ items: [], nextCursor: null })
  })

  it('overlaps safe reads and serializes source writes in a native tool batch', async () => {
    const harness = await createPluginHarness()
    const release = Promise.withResolvers<void>()
    let readsStarted = 0
    const holdRead = async <T>(operation: Promise<T>): Promise<T> => {
      const value = await operation
      readsStarted += 1
      await release.promise
      return value
    }
    const status = harness.service.status.bind(harness.service)
    const listPages = harness.service.listPages.bind(harness.service)
    vi.spyOn(harness.service, 'status').mockImplementation(signal => holdRead(status(signal)))
    vi.spyOn(harness.service, 'listPages').mockImplementation((options, signal) => holdRead(listPages(options, signal)))
    const content = 'native batch evidence'
    const expectedId = createHash('sha256').update(content).digest('hex')
    const pending = harness.ctx.tools.execute({
      calls: [
        { id: 'status', name: 'llmwiki_status', args: {} },
        { id: 'pages', name: 'llmwiki_list_pages', args: {} },
        { id: 'write', name: 'llmwiki_add_source', args: { name: 'Evidence', content } },
        { id: 'sources', name: 'llmwiki_list_sources', args: {} },
      ].map(({ id, name, args }) => ({ type: 'tool-call', id: ToolCallId(id), name, arguments: JSON.stringify(args) })),
      signal: new AbortController().signal,
    })
    try {
      await vi.waitFor(() => expect(readsStarted).toBe(2))
      await expect(stat(harness.root)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      release.resolve()
      await pending
    }
    const batch = await pending
    expect(batch.results).toMatchObject([
      { callId: 'status', result: { isError: false, value: { initialized: false } } },
      { callId: 'pages', result: { isError: false, value: { items: [], nextCursor: null } } },
      { callId: 'write', result: { isError: false, value: { id: expectedId, deduplicated: false } } },
      { callId: 'sources', result: { isError: false, value: { items: [{ id: expectedId }], nextCursor: null } } },
    ])
    expect((await harness.service.readSource(sourceId(expectedId))).content).toBe(content)
  })

  it('preserves unexpected service failures through registry execution', async () => {
    const harness = await createPluginHarness()
    vi.spyOn(harness.service, 'status').mockRejectedValue(new Error('backend exploded'))

    const result = await executeTool(harness.ctx, 'llmwiki_status', {})
    expect(result).toMatchObject({ isError: true })
    if (result.isError) expect(result.error.message).toContain('backend exploded')
  })

  it('rejects invalid declared fields, maps domain failures, and honors abort', async () => {
    const harness = await createPluginHarness()
    const invalid = await executeTool(harness.ctx, 'llmwiki_search', { query: '', limit: 0 })
    expect(invalid.isError).toBe(true)
    const missing = await executeTool(harness.ctx, 'llmwiki_read_page', { id: 'missing' })
    expect(missing.isError).toBe(true)

    if (missing.isError) {
      expect(missing.error.message).toContain('Page was not found.')
      expect(missing.error.message).not.toContain(harness.root)
      expect(missing.error.message).not.toContain('stack')
    }
    const controller = new AbortController()
    controller.abort()
    const aborted = await executeTool(harness.ctx, 'llmwiki_status', {}, controller.signal)
    expect(aborted.isError).toBe(true)
    const emptySource = await executeTool(harness.ctx, 'llmwiki_add_source', { name: 'Empty', content: '' })
    expect(emptySource).toMatchObject({ isError: true })
    if (emptySource.isError) expect(emptySource.error.message).toContain('Source content must not be empty.')

    const blankOrigin = await executeTool(harness.ctx, 'llmwiki_add_source', { name: 'Blank origin', content: 'evidence', origin: '   ' })
    expect(blankOrigin).toMatchObject({ isError: true })
    if (blankOrigin.isError) expect(blankOrigin.error.message).toContain('Source origin must not be empty.')

    const source = await invoke(harness.ctx, 'llmwiki_add_source', { name: 'UTF-8', content: '漢' }) as { id: string }
    const tinyRange = await executeTool(harness.ctx, 'llmwiki_read_source', { id: source.id, offset: 0, limit: 1 })
    expect(tinyRange).toMatchObject({ isError: true })
    if (tinyRange.isError) {
      expect(tinyRange.error.message).toContain('Source byte range contains no complete UTF-8 code point; increase the limit.')
      expect(tinyRange.error.message).not.toContain(harness.root)
      expect(tinyRange.error.message).not.toContain('stack')
    }
    await expect(invoke(harness.ctx, 'llmwiki_read_source', { id: source.id, offset: 0, limit: 3 })).resolves.toMatchObject({ content: '漢', byteStart: 0, byteEnd: 3 })
  })
  it('forwards catalog signals and maps catalog domain failures without path leakage', async () => {
    const harness = await createPluginHarness()
    const controller = new AbortController()
    const listSources = vi.spyOn(harness.service, 'listSources').mockImplementation((_request, signal) => {
      expect(signal).toBe(controller.signal)
      return Promise.reject(new LlmWikiError('CATALOG_CORRUPT', 'The durable source catalog is corrupt.', { cause: new Error(harness.root) }))
    })
    const result = await executeTool(harness.ctx, 'llmwiki_list_sources', { limit: 1, unknown: true }, controller.signal)
    expect(result).toMatchObject({ isError: true })
    if (result.isError) {
      expect(result.error.message).toContain('durable source catalog is corrupt')
      expect(result.error.message).not.toContain(harness.root)
      expect(result.error.message).not.toContain('stack')
    }
    expect(listSources).toHaveBeenCalledWith({ limit: 1 }, controller.signal)

    controller.abort()
    await expect(executeTool(harness.ctx, 'llmwiki_list_pages', {}, controller.signal)).resolves.toMatchObject({ isError: true })
  })

  it('requires nullable preconditions and preserves winning tool writes', async () => {
    const harness = await createPluginHarness()
    await expect(executeTool(harness.ctx, 'llmwiki_upsert_page', {
      id: 'cas', title: 'CAS', summary: 'CAS', sources: ['a'.repeat(64)], body: '# Initial',
    })).resolves.toMatchObject({ isError: true })
    await expect(stat(harness.root)).rejects.toMatchObject({ code: 'ENOENT' })
    const source = await harness.service.addSource({ name: 'CAS', content: 'CAS evidence' })
    const input = { id: 'cas', title: 'CAS', summary: 'CAS', sources: [source.id], body: '# Initial' }
    const schema = harness.ctx.tools.getAll().find(candidate => candidate.name === 'llmwiki_upsert_page')!.parameters
    expect(schema.required).toContain('expectedSha256')
    expect(validateJsonSchemaValue(schema, { ...input, expectedSha256: null })).toEqual([])
    expect(validateJsonSchemaValue(schema, input)).not.toEqual([])
    for (const args of [input, ...[1, false, {}, '', 'A'.repeat(64)].map(expectedSha256 => ({ ...input, expectedSha256 }))]) {
      await expect(executeTool(harness.ctx, 'llmwiki_upsert_page', args)).resolves.toMatchObject({ isError: true })
    }
    expect((await harness.service.listPages()).items).toEqual([])
    const created = await invoke(harness.ctx, 'llmwiki_upsert_page', { ...input, expectedSha256: null, ignored: { expectedSha256: 'invalid' } }) as { sha256: string }
    const a = await invoke(harness.ctx, 'llmwiki_read_page', { id: 'cas' }) as { sha256: string; markdown: string }
    const b = await invoke(harness.ctx, 'llmwiki_read_page', { id: 'cas' }) as { sha256: string }
    expect(a.sha256).toBe(createHash('sha256').update(a.markdown).digest('hex'))
    expect(a.sha256).toBe(created.sha256)
    expect(b.sha256).toBe(a.sha256)
    const updated = await invoke(harness.ctx, 'llmwiki_upsert_page', { ...input, expectedSha256: a.sha256, body: '# Winner', unknown: true }) as { sha256: string }
    const winnerBeforeFailures = await harness.service.readPage(pageId('cas'))
    const catalogBeforeFailures = await harness.service.listPages()
    for (const args of [{ ...input, expectedSha256: b.sha256 }, { ...input, expectedSha256: null }, { ...input, id: 'absent', expectedSha256: a.sha256 }]) {
      const result = await executeTool(harness.ctx, 'llmwiki_upsert_page', args)
      expect(result).toMatchObject({ isError: true })
    }
    await expect(executeTool(harness.ctx, 'llmwiki_upsert_page', { ...input, expectedSha256: 'invalid', body: '# Invalid replacement' })).resolves.toMatchObject({ isError: true })
    await expect(executeTool(harness.ctx, 'llmwiki_upsert_page', { ...input, body: '# Missing precondition' })).resolves.toMatchObject({ isError: true })
    const winner = await harness.service.readPage(pageId('cas'))
    expect(winner.markdown).toContain('# Winner')
    expect(winner.sha256).toBe(updated.sha256)
    expect(winner.markdown).toBe(winnerBeforeFailures.markdown)
    expect(await harness.service.listPages()).toEqual(catalogBeforeFailures)
  })

  it('declares every supported parameter and rejects invalid values in every parameter category', async () => {
    const harness = await createPluginHarness()
    const schemas = Object.fromEntries(harness.ctx.tools.getAll().map(schema => [schema.name, schema.parameters]))
    expect(Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, Object.keys(schema.properties ?? {}).sort()]))).toEqual({
      llmwiki_add_source: ['content', 'mediaType', 'name', 'origin'],
      llmwiki_lint: [],
      llmwiki_list_pages: ['cursor', 'limit'],
      llmwiki_list_sources: ['cursor', 'limit'],
      llmwiki_read_page: ['id'],
      llmwiki_read_source: ['id', 'limit', 'offset'],
      llmwiki_search: ['limit', 'query'],
      llmwiki_status: [],
      llmwiki_upsert_page: ['body', 'expectedSha256', 'id', 'sources', 'summary', 'title'],
    })
    const invalidCases: readonly [string, unknown][] = [
      ['llmwiki_add_source', { name: 1, content: 'evidence' }],
      ['llmwiki_add_source', { name: 'Evidence', content: false }],
      ['llmwiki_add_source', { name: 'Evidence', content: 'evidence', mediaType: 1 }],
      ['llmwiki_add_source', { name: 'Evidence', content: 'evidence', origin: [] }],
      ['llmwiki_read_source', { id: 'not-a-hash' }],
      ['llmwiki_read_source', { id: '0'.repeat(64), offset: -1 }],
      ['llmwiki_read_source', { id: '0'.repeat(64), limit: 0 }],
      ['llmwiki_list_sources', { limit: 0 }],
      ['llmwiki_list_sources', { limit: 1.5 }],
      ['llmwiki_list_sources', { cursor: 1 }],
      ['llmwiki_list_pages', { limit: 0 }],
      ['llmwiki_list_pages', { limit: 1.5 }],
      ['llmwiki_list_pages', { cursor: false }],
      ['llmwiki_search', { query: 1 }],
      ['llmwiki_search', { query: 'alpha', limit: 0 }],
      ['llmwiki_read_page', { id: '../escape' }],
      ['llmwiki_upsert_page', { expectedSha256: null, id: '../escape', title: 'Alpha', summary: 'Summary', sources: [], body: '# Alpha' }],
      ['llmwiki_upsert_page', { expectedSha256: null, id: 'alpha', title: 1, summary: 'Summary', sources: [], body: '# Alpha' }],
      ['llmwiki_upsert_page', { expectedSha256: null, id: 'alpha', title: 'Alpha', summary: false, sources: [], body: '# Alpha' }],
      ['llmwiki_upsert_page', { expectedSha256: null, id: 'alpha', title: 'Alpha', summary: 'Summary', sources: 'invalid', body: '# Alpha' }],
      ['llmwiki_upsert_page', { expectedSha256: null, id: 'alpha', title: 'Alpha', summary: 'Summary', sources: [], body: 1 }],
    ]
    for (const [name, args] of invalidCases) {
      await expect(executeTool(harness.ctx, name, args)).resolves.toMatchObject({ isError: true })
    }
  })

  it('maps every service result and optional field through registry validation', async () => {
    const harness = await createPluginHarness()
    const signal = new AbortController().signal
    const sourceHash = 'a'.repeat(64)
    const status = vi.spyOn(harness.service, 'status').mockResolvedValue({
      initialized: true,
      sourceCount: 2,
      pageCount: 1,
      schemaText: null,
      index: { present: true, fresh: false, formatVersion: null, sectionCount: 3 },
    })
    const addSource = vi.spyOn(harness.service, 'addSource').mockResolvedValue({
      id: sourceHash,
      deduplicated: false,
      metadata: { id: sourceHash, name: 'Mapped', mediaType: 'text/plain', byteCount: 4, capturedAt: '2026-08-14T00:00:00.000Z' },
    } as never)
    const sourceCatalogItem = { id: sourceHash, name: 'Mapped', mediaType: 'text/plain', byteCount: 4, capturedAt: '2026-08-14T00:00:00.000Z', origin: 'registry' }
    const listSources = vi.spyOn(harness.service, 'listSources').mockResolvedValue({ items: [sourceCatalogItem], nextCursor: 'source-cursor' } as never)
    const readSource = vi.spyOn(harness.service, 'readSource').mockResolvedValue({
      id: sourceHash,
      content: 'data',
      metadata: { id: sourceHash, name: 'Mapped', mediaType: 'text/plain', byteCount: 4, capturedAt: '2026-08-14T00:00:00.000Z', origin: 'registry' },
      byteStart: 1,
      byteEnd: 4,
      byteCount: 3,
    } as never)
    const search = vi.spyOn(harness.service, 'search').mockResolvedValue([{
      pageId: 'mapped', title: 'Mapped', headingTrail: ['Mapped', 'Detail'], startLine: 7, score: 0.75, snippet: 'dat', sourceIds: [sourceHash],
    }] as never)
    const pageSources = [sourceHash]
    const pageCatalogItem = { id: 'mapped', title: 'Mapped', summary: 'Summary', sources: pageSources, byteCount: 8, sha256: 'c'.repeat(64) }
    const listPages = vi.spyOn(harness.service, 'listPages').mockResolvedValue({ items: [pageCatalogItem], nextCursor: 'page-cursor' } as never)
    const lint = vi.spyOn(harness.service, 'lint').mockResolvedValue({
      diagnostics: [
        { code: 'NO_LINE', severity: 'warning', path: 'wiki.md', message: 'Whole-file warning' },
        { code: 'AT_LINE', severity: 'error', path: 'wiki.md', line: 4, message: 'Line error' },
      ],
      errorCount: 1,
      warningCount: 1,
      filesExamined: 1,
    })

    await expect(invoke(harness.ctx, 'llmwiki_status', {}, signal)).resolves.toEqual({
      initialized: true, sourceCount: 2, pageCount: 1, schemaText: null, index: { present: true, fresh: false, formatVersion: null, sectionCount: 3 },
    })
    await expect(invoke(harness.ctx, 'llmwiki_add_source', { name: 'Mapped', content: 'data' }, signal)).resolves.toEqual({
      id: sourceHash,
      deduplicated: false,
      metadata: { id: sourceHash, name: 'Mapped', mediaType: 'text/plain', byteCount: 4, capturedAt: '2026-08-14T00:00:00.000Z' },
    })
    const mappedSources = await invoke(harness.ctx, 'llmwiki_list_sources', { limit: 1, cursor: 'before-source', ignored: true }, signal) as { items: { name: string }[]; nextCursor: string | null }
    expect(mappedSources).toEqual({ items: [sourceCatalogItem], nextCursor: 'source-cursor' })
    expect(mappedSources.items[0]).not.toBe(sourceCatalogItem)
    expect(Object.isFrozen(mappedSources.items[0])).toBe(true)
    expect(sourceCatalogItem.name).toBe('Mapped')
    await expect(invoke(harness.ctx, 'llmwiki_read_source', { id: sourceHash, limit: 3 }, signal)).resolves.toMatchObject({
      content: 'data', metadata: { origin: 'registry' }, byteStart: 1, byteEnd: 4, byteCount: 3,
    })
    await expect(invoke(harness.ctx, 'llmwiki_search', { query: 'data' }, signal)).resolves.toEqual([{
      pageId: 'mapped', title: 'Mapped', headingTrail: ['Mapped', 'Detail'], startLine: 7, score: 0.75, snippet: 'dat', sourceIds: [sourceHash],
    }])
    const mappedPages = await invoke(harness.ctx, 'llmwiki_list_pages', { limit: 1, cursor: 'before-page', ignored: true }, signal) as { items: { sources: string[] }[]; nextCursor: string | null }
    expect(mappedPages).toEqual({ items: [pageCatalogItem], nextCursor: 'page-cursor' })
    expect(mappedPages.items[0]!.sources).not.toBe(pageSources)
    expect(Object.isFrozen(mappedPages.items[0]!.sources)).toBe(true)
    expect(pageSources).toEqual([sourceHash])
    await expect(invoke(harness.ctx, 'llmwiki_lint', {}, signal)).resolves.toEqual({
      diagnostics: [
        { code: 'NO_LINE', severity: 'warning', path: 'wiki.md', line: null, message: 'Whole-file warning' },
        { code: 'AT_LINE', severity: 'error', path: 'wiki.md', line: 4, message: 'Line error' },
      ],
      errorCount: 1,
      warningCount: 1,
      filesExamined: 1,
    })

    expect(status).toHaveBeenCalledWith(signal)
    expect(addSource).toHaveBeenCalledWith({ name: 'Mapped', content: 'data' }, signal)
    expect(readSource).toHaveBeenCalledWith(sourceHash, { limit: 3 }, signal)
    expect(listSources).toHaveBeenCalledWith({ limit: 1, cursor: 'before-source' }, signal)
    expect(search).toHaveBeenCalledWith('data', undefined, signal)
    expect(listPages).toHaveBeenCalledWith({ limit: 1, cursor: 'before-page' }, signal)
    expect(lint).toHaveBeenCalledWith(signal)
  })

  it('rejects a service value that violates a tool output schema', async () => {
    const harness = await createPluginHarness()
    vi.spyOn(harness.service, 'status').mockResolvedValue({
      initialized: true,
      sourceCount: 'not-an-integer',
      pageCount: 0,
      schemaText: null,
      index: { present: false, fresh: false, formatVersion: null, sectionCount: 0 },
    } as never)
    const result = await executeTool(harness.ctx, 'llmwiki_status', {})
    expect(result).toMatchObject({ isError: true })
    if (result.isError) expect(result.error.message).toContain('sourceCount')
  })

  it('removes and remounts all lifecycle-owned registrations', async () => {
    const harness = await createPluginHarness()
    await harness.adapterFiber.dispose()
    expect(harness.ctx.tools.getAll()).toEqual([])
    expect((await harness.ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:llmwiki')).toBe(false)
    const remount = harness.ctx.inject(['tools', 'systemPrompt', 'llmwiki'], (ctx: Context) => {
      registerLlmWikiPrompt(ctx)
      registerLlmWikiTools(ctx)
    })
    await remount.await()
    expect(harness.ctx.tools.getAll().map(schema => schema.name)).toEqual(TOOL_REGISTRATION_ORDER)
    expect((await harness.ctx.systemPrompt.assemble()).sections.filter(section => section.name === 'tool:llmwiki')).toHaveLength(1)
  })
})

describe('complete plugin HMR lifecycle', () => {
  it('mounts all services, removes every registration, and remounts without duplicates', async () => {
    const harness = await createRuntimeHarness()
    active.push(() => harness.dispose())
    await mountRuntimeServices(harness)
    const pluginFiber = await mountSourcePlugin(harness)
    const target = commandAgent()

    expect(harness.ctx.llmwiki).toBeDefined()
    expect(harness.ctx.tools.getAll().map(schema => schema.name)).toEqual(TOOL_REGISTRATION_ORDER)
    expect((await harness.ctx.systemPrompt.assemble()).sections.filter(section => section.name === LLMWIKI_PROMPT_SECTION)).toHaveLength(1)
    expect(harness.ctx.commands.list(target.agent).filter(command => command.name === 'wiki')).toHaveLength(1)

    await pluginFiber.dispose()
    expect(harness.ctx.llmwiki).toBeUndefined()
    expect(harness.ctx.tools.getAll()).toEqual([])
    expect((await harness.ctx.systemPrompt.assemble()).sections.some(section => section.name === LLMWIKI_PROMPT_SECTION)).toBe(false)
    expect(harness.ctx.commands.list(target.agent).filter(command => command.name === 'wiki')).toHaveLength(0)

    await mountSourcePlugin(harness)
    expect(harness.ctx.llmwiki).toBeDefined()
    expect(harness.ctx.tools.getAll().map(schema => schema.name)).toEqual(TOOL_REGISTRATION_ORDER)
    expect((await harness.ctx.systemPrompt.assemble()).sections.filter(section => section.name === LLMWIKI_PROMPT_SECTION)).toHaveLength(1)
    expect(harness.ctx.commands.list(target.agent).filter(command => command.name === 'wiki')).toHaveLength(1)
  })
})

describe('llmwiki command', () => {
  it('registers the stable descriptor and reports exact status aliases and reindex state', async () => {
    const harness = await createCommandHarness()
    expect(harness.ctx.commands.list(harness.agent).map(command => command.name)).toEqual(['wiki'])

    const source = await harness.service.addSource({ name: 'Alpha evidence', content: 'Evidence for alpha.' })
    await harness.service.upsertPage({
      id: pageId('alpha'),
      expectedSha256: null,
      title: 'Alpha',
      summary: 'Evidence-backed alpha.',
      sources: [source.id],
      body: '# Alpha\n\nDurable evidence.',
    })
    const statusText = 'Wiki status\nInitialized: yes\nSources: 1\nPages: 1\nIndex: missing'
    await expect(runCommand(harness, '/wiki')).resolves.toEqual({ kind: 'success', text: statusText })
    await expect(runCommand(harness, '/wiki   ')).resolves.toEqual({ kind: 'success', text: statusText })
    await expect(runCommand(harness, '/wiki status')).resolves.toEqual({ kind: 'success', text: statusText })
    await expect(runCommand(harness, '/wiki\tstatus  ')).resolves.toEqual({ kind: 'success', text: statusText })

    await expect(runCommand(harness, '/wiki reindex')).resolves.toEqual({
      kind: 'success',
      text: 'Wiki reindexed: 1 pages, 1 sections, index version 1.',
    })
    await expect(runCommand(harness, '/wiki status')).resolves.toEqual({
      kind: 'success',
      text: 'Wiki status\nInitialized: yes\nSources: 1\nPages: 1\nIndex: fresh (version 1, 1 sections)',
    })
    expect(harness.modelServiceCall).not.toHaveBeenCalled()
  })

  it('formats clean lint and deterministically truncates sorted diagnostics at the configured limit', async () => {
    const harness = await createCommandHarness({ commandDiagnosticLimit: 2 })
    await harness.service.reindex()
    await expect(runCommand(harness, '/wiki lint')).resolves.toEqual({
      kind: 'success',
      text: 'Wiki lint: 0 errors, 0 warnings across 3 files.',
    })

    await Promise.all([
      writeFile(join(harness.root, '.z.tmp-3-cafe'), ''),
      writeFile(join(harness.root, '.a.tmp-1-dead'), ''),
      mkdir(join(harness.root, 'pages', 'nested')).then(() => writeFile(join(harness.root, 'pages', 'nested', '.b.tmp-2-beef'), '')),
    ])
    await expect(runCommand(harness, '/wiki lint')).resolves.toEqual({
      kind: 'success',
      text: [
        'Wiki lint: 1 errors, 3 warnings across 3 files.',
        '- WARNING TEMP_FILE_ABANDONED .a.tmp-1-dead: Abandoned atomic-write temporary file.',
        '- WARNING TEMP_FILE_ABANDONED .z.tmp-3-cafe: Abandoned atomic-write temporary file.',
        '... 2 more diagnostics omitted.',
      ].join('\n'),
    })
    expect(harness.modelServiceCall).not.toHaveBeenCalled()
  })

  it.each([
    '/wiki unknown',
    '/wiki status extra',
    '/wiki STATUS',
    '/wiki Lint',
    '/wiki ReIndex',
  ])('returns only stable usage text for invalid input %s', async line => {
    const harness = await createCommandHarness()
    const result = await runCommand(harness, line)
    expect(result).toEqual({ kind: 'error', text: 'Usage: /wiki [status|lint|reindex]' })
    expect(JSON.stringify(result)).not.toContain(harness.root)
    expect(JSON.stringify(result)).not.toMatch(/stack|cause/u)
  })

  it('forwards the invocation signal, maps safe domain errors, and honors abort', async () => {
    const harness = await createCommandHarness()
    const controller = new AbortController()
    const status = vi.spyOn(harness.service, 'status').mockImplementation(signal => {
      expect(signal).toBe(controller.signal)
      return Promise.reject(new LlmWikiError('UNSAFE_FILESYSTEM', 'The wiki filesystem operation failed.', { cause: new Error(harness.root) }))
    })
    const mapped = await runCommand(harness, '/wiki status', controller.signal)
    expect(mapped).toEqual({
      kind: 'error',
      text: 'UNSAFE_FILESYSTEM: The wiki filesystem operation failed.',
    })
    expect(JSON.stringify(mapped)).not.toMatch(/stack|cause/u)
    expect(JSON.stringify(mapped)).not.toContain(harness.root)
    expect(status).toHaveBeenCalledTimes(1)

    status.mockRestore()
    let forwardedSignal: AbortSignal | undefined
    const pending = Promise.withResolvers<never>()
    const pendingStatus = vi.spyOn(harness.service, 'status').mockImplementation(signal => {
      forwardedSignal = signal
      return pending.promise
    })
    const aborted = new AbortController()
    const cancellation = harness.ctx.commands.execute(harness.agent, '/wiki status', [], aborted.signal)
    expect(pendingStatus).toHaveBeenCalledTimes(1)
    expect(forwardedSignal).toBe(aborted.signal)
    const reason = new Error('command cancelled')
    aborted.abort(reason)
    await expect(cancellation).rejects.toBe(reason)
    const [runEvent, doneEvent]: (CommandLifecycleEvent | undefined)[] = harness.lifecycle.slice(-2)
    if (runEvent === undefined || doneEvent === undefined) {
      throw new TypeError('Expected command cancellation lifecycle events')
    }
    expect(runEvent.type).toBe('command/run')
    expect(runEvent.data.name).toBe('wiki')
    expect(doneEvent.type).toBe('command/done')
    expect(doneEvent.data.kind).toBe('error')
    expect(doneEvent.data.text).toBe(reason.message)
    expect(doneEvent.data.commandId).toBe(runEvent.data.commandId)
    expect(harness.modelServiceCall).not.toHaveBeenCalled()
  })

  it('rethrows unexpected failures instead of exposing them as command output', async () => {
    const harness = await createCommandHarness()
    const failure = new Error(`unexpected ${harness.root}`)
    vi.spyOn(harness.service, 'status').mockRejectedValue(failure)
    await expect(runCommand(harness, '/wiki status')).rejects.toBe(failure)
  })

  it('removes the lifecycle-owned command and remounts it exactly once', async () => {
    const harness = await createCommandHarness()
    await harness.adapterFiber.dispose()
    expect(harness.ctx.commands.list(harness.agent)).toEqual([])
    expect(await harness.ctx.commands.execute(harness.agent, '/wiki status', [], new AbortController().signal)).toBeUndefined()

    const remount = harness.ctx.inject(['commands', 'llmwiki'], (ctx: Context) => {
      registerLlmWikiCommand(ctx, resolveConfig({ root: harness.root }))
    })
    await remount.await()
    active.push(async () => remount.dispose())
    expect(harness.ctx.commands.list(harness.agent).map(command => command.name)).toEqual(['wiki'])
    await expect(runCommand(harness, '/wiki status')).resolves.toMatchObject({ kind: 'success' })
  })
})

describe('llmwiki prompt and presentation', () => {
  it('presents every registered call and result variant, including optional and long inputs', async () => {
    const harness = await createPluginHarness()
    const longQuery = 'q'.repeat(2_048)
    const cases = [
      ['llmwiki_status', {}, { card: 'generic', title: 'Inspect wiki status', kind: 'read' }],
      ['llmwiki_add_source', { name: 'Evidence', content: 'durable evidence' }, { card: 'generic', title: 'Preserve wiki source', kind: 'edit', rawInput: 'Evidence' }],
      ['llmwiki_list_sources', {}, { card: 'generic', title: 'List wiki sources', kind: 'read' }],
      ['llmwiki_read_source', { id: 'a'.repeat(64) }, { card: 'generic', title: 'Read wiki source', kind: 'read', rawInput: 'a'.repeat(64) }],
      ['llmwiki_search', { query: longQuery }, { card: 'generic', title: 'Search wiki', kind: 'search', rawInput: longQuery }],
      ['llmwiki_list_pages', {}, { card: 'generic', title: 'List wiki pages', kind: 'read' }],
      ['llmwiki_read_page', { id: 'page-id' }, { card: 'generic', title: 'Read wiki page', kind: 'read', rawInput: 'page-id' }],
      ['llmwiki_upsert_page', { expectedSha256: null, id: 'page-id', title: 'Page', summary: 'Summary', sources: ['a'.repeat(64)], body: 'Body' }, { card: 'generic', title: 'Update wiki page', kind: 'edit', rawInput: 'page-id' }],
      ['llmwiki_lint', {}, { card: 'generic', title: 'Lint wiki', kind: 'read' }],
    ] as const
    const success = { content: [{ type: 'text' as const, text: 'ok' }], isError: false, meta: { retained: 1, total: 2, truncated: true } }
    const failure = { content: [{ type: 'text' as const, text: 'failed' }], isError: true }

    for (const [name, args, expectedCall] of cases) {
      const definition = harness.ctx.tools.get(name)
      expect(definition?.presentCall?.(args)).toEqual(expectedCall)
      expect(definition?.presentResult?.(args, success)).toEqual({ card: 'generic', title: expectedCall.title })
      expect(definition?.presentResult?.(args, failure)).toEqual({ card: 'generic', title: `${expectedCall.title} failed` })
    }

    expect(presentLlmWikiCall('llmwiki_search', { query: 42 })).toEqual({ card: 'generic', title: 'Search wiki', kind: 'search' })
    expect(presentLlmWikiCall('llmwiki_add_source', {})).toEqual({ card: 'generic', title: 'Preserve wiki source', kind: 'edit' })
    expect(presentLlmWikiCall('llmwiki_search', { query: longQuery })).toEqual(cases[4][2])
    expect(presentLlmWikiResult('llmwiki_search', {}, success)).toEqual({ card: 'generic', title: 'Search wiki' })
  })
})

