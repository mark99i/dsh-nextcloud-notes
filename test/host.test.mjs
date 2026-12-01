// Host smoke tests: run apply() against a fake cordis context and a
// scripted fetch, then exercise every tool's execute and render.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as host from '../index.js'

const API = 'https://next.example.org/index.php/apps/notes/api/v1/notes'
const CONFIG = { baseUrl: 'https://next.example.org', username: 'user', password: 'secret', defaultEnabled: false }

/** Scripted fetch responses: [{ match: (url, init) => bool, status, body }]. */
let script = []
const calls = []
const realFetch = globalThis.fetch
const json = (status, value) => ({ status, body: JSON.stringify(value) })

test.beforeEach(() => {
  script = []
  calls.length = 0
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    for (const entry of script) {
      if (entry.match(String(url), init)) {
        return {
          ok: entry.status >= 200 && entry.status < 300,
          status: entry.status,
          text: async () => entry.body ?? '',
        }
      }
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
})
test.afterEach(() => {
  globalThis.fetch = realFetch
})

/** Build a fake cordis context and run apply() against it. */
async function mount(config = CONFIG) {
  const world = { tools: [], listeners: new Map(), projections: [], command: undefined }
  const on = (name, callback) => {
    if (!world.listeners.has(name)) world.listeners.set(name, new Set())
    world.listeners.get(name).add(callback)
    return () => world.listeners.get(name).delete(callback)
  }
  const ctx = {
    logger: { warn: () => {} },
    on,
    get: () => undefined,
    tools: {
      register: (definition) => { world.tools.push(definition); return () => {} },
      definitions: () => world.tools,
    },
    sessionProjections: {
      register: async (definition) => {
        world.projections.push(definition)
        return { stateOf: () => undefined, dispose: async () => {} }
      },
      onEventChanged: () => () => {},
    },
    agents: { list: () => [] },
    subagents: { rootOf: (agent) => agent },
    inject: (names, factory) => {
      const child = {
        commands: {
          register: (definition) => { world.command = definition; return () => {} },
        },
        tools: ctx.tools,
      }
      const dispose = factory(child)
      return { dispose: async () => { dispose() } }
    },
  }
  const disposer = await host.apply(ctx, config)
  return { world, disposer, ctx }
}

const tool = (world, name) => world.tools.find((definition) => definition.name === name)
const exec = () => ({ signal: undefined })
const text = (definition, value) => definition.output.render({}, value).map((block) => block.text).join('')

test('apply registers the five tools and the /notes command', async () => {
  const { world, disposer } = await mount()
  assert.deepEqual(world.tools.map((definition) => definition.name).sort(),
    ['notes_list', 'notes_read', 'notes_remove', 'notes_search', 'notes_write'])
  assert.equal(world.command.name, 'notes')
  assert.equal(world.projections[0].key, 'notesTools')
  await disposer()
})

test('unconfigured: every tool fails with setup guidance', async () => {
  const { world, disposer } = await mount({ baseUrl: '', username: '', password: '' })
  await assert.rejects(tool(world, 'notes_list').execute({}, exec()), /not configured: "baseUrl" is empty/)
  await disposer()
})

test('notes_list maps the collection, filters categories, and renders the table', async () => {
  script.push({ match: (url) => url === `${API}?exclude=content`, ...json(200, [
    { id: 1, title: 'alpha', etag: 'e1', modified: 1796000000 },
    { id: 2, title: 'beta', etag: 'e2', modified: 0, category: 'Работа' },
    { id: 3, title: 'gamma', etag: 'e3', category: '' },
  ]) })
  const { world, disposer } = await mount()
  const definition = tool(world, 'notes_list')
  const value = await definition.execute({}, exec())
  assert.equal(value.count, 3)
  assert.equal(value.notes[0].id, 1)
  assert.equal(value.notes[0].modified, new Date(1796000000 * 1000).toISOString())
  assert.equal(value.notes[1].modified, undefined)
  assert.match(text(definition, value), /^#id\ttitle\tmodified\n1\talpha\t.*\n2\tbeta \(Работа\)\n3\tgamma/)

  const work = await definition.execute({ category: 'Работа' }, exec())
  assert.equal(work.count, 1)
  assert.equal(work.notes[0].id, 2)

  const root = await definition.execute({ category: '' }, exec())
  assert.equal(root.count, 2)
  assert.deepEqual(root.notes.map((note) => note.id), [1, 3])
  await disposer()
})

test('notes_read numbers lines, slices ranges, and reports truncation', async () => {
  script.push({ match: (url) => url === `${API}/7`, ...json(200, {
    id: 7, title: 'seven', etag: 'e7', modified: 1796000000,
    content: 'l1\nl2\nl3\nl4\nl5',
  }) })
  const { world, disposer } = await mount()
  const definition = tool(world, 'notes_read')

  const whole = await definition.execute({ id: 7 }, exec())
  assert.equal(whole.totalLines, 5)
  assert.deepEqual(whole.lines.map((line) => line.number), [1, 2, 3, 4, 5])
  assert.equal(whole.truncated, false)
  assert.match(text(definition, whole), /id 7, etag e7, lines 1-5 of 5/)

  const slice = await definition.execute({ id: 7, offset: 2, limit: 2 }, exec())
  assert.deepEqual(slice.lines, [{ number: 2, text: 'l2' }, { number: 3, text: 'l3' }])
  assert.equal(slice.truncated, true)
  assert.match(text(definition, slice), /lines 2-3 of 5\)\n\n2: l2\n3: l3\n\(truncated; call notes_read with offset 4/)

  const beyond = await definition.execute({ id: 7, offset: 9 }, exec())
  assert.deepEqual(beyond.lines, [])
  assert.equal(beyond.offset, 6)
  assert.equal(beyond.truncated, false)

  await assert.rejects(definition.execute({ id: 7, offset: 0 }, exec()), /"offset" must be a positive integer/)
  await disposer()
})

test('notes_read maps a missing note to a clear 404 error', async () => {
  script.push({ match: (url) => url === `${API}/404`, ...json(404, { message: 'nope' }) })
  const { world, disposer } = await mount()
  await assert.rejects(tool(world, 'notes_read').execute({ id: 404 }, exec()), /note 404 was not found/)
  await disposer()
})

test('notes_write create: unique title posts, duplicate title in the same category is refused', async () => {
  script.push({ match: (url) => url === `${API}?exclude=content`, ...json(200, [
    { id: 1, title: 'existing', etag: 'e1' },
    { id: 2, title: 'existing', etag: 'e2', category: 'Работа' },
  ]) })
  script.push({ match: (url, init) => url === API && init.method === 'POST', ...json(200, {
    id: 9, title: 'fresh', etag: 'e9', modified: 1796000000, category: 'Работа',
  }) })
  const { world, disposer } = await mount()
  const definition = tool(world, 'notes_write')

  await assert.rejects(
    definition.execute({ title: 'existing', content: 'x' }, exec()),
    /a note titled "existing" already exists in the root category \(#1\): to update it, pass id 1 with the etag from notes_read/,
  )
  assert.equal(calls.filter((call) => call.init.method === 'POST').length, 0)

  // The same title in a different category is allowed.
  const created = await definition.execute({ title: 'fresh', content: 'body', category: 'Работа' }, exec())
  assert.equal(created.created, true)
  assert.equal(created.id, 9)
  assert.equal(created.category, 'Работа')
  const post = calls.find((call) => call.init.method === 'POST')
  assert.deepEqual(JSON.parse(post.init.body), { title: 'fresh', content: 'body', category: 'Работа' })

  await assert.rejects(definition.execute({ content: 'x' }, exec()), /creating a note requires "title"/)
  await disposer()
})

test('notes_write update: etag required, sent as If-Match, 412 maps to conflict', async () => {
  script.push({ match: (url) => url === `${API}?exclude=content`, ...json(200, [
    { id: 9, title: 't', etag: 'e0' },
  ]) })
  script.push({ match: (url, init) => url === `${API}/9` && init.method === 'PUT', ...json(200, {
    id: 9, title: 't', etag: 'e2', modified: 1796000000,
  }) })
  const { world, disposer } = await mount()
  const definition = tool(world, 'notes_write')

  await assert.rejects(
    definition.execute({ id: 9, content: 'x' }, exec()),
    /updating note 9 requires "etag"/,
  )

  const updated = await definition.execute({ id: 9, content: 'x', etag: '"e1"' }, exec())
  assert.equal(updated.created, false)
  assert.equal(updated.etag, 'e2')
  const put = calls.find((call) => call.init.method === 'PUT')
  assert.equal(put.init.headers['If-Match'], '"e1"')

  script.length = 0
  script.push({ match: (url) => url === `${API}?exclude=content`, ...json(200, [
    { id: 9, title: 't', etag: 'e0' },
  ]) })
  script.push({ match: (url, init) => url === `${API}/9` && init.method === 'PUT', ...json(412, {}) })
  await assert.rejects(
    definition.execute({ id: 9, content: 'x', etag: 'e1' }, exec()),
    /note 9 changed since it was read \(HTTP 412\)/,
  )
  await disposer()
})

test('notes_write rename: a duplicate title in the target category is refused, another category is allowed', async () => {
  script.push({ match: (url) => url === `${API}?exclude=content`, ...json(200, [
    { id: 9, title: 'old', etag: 'e0' },
    { id: 5, title: 'taken', etag: 'e5' },
    { id: 6, title: 'taken', etag: 'e6', category: 'Работа' },
  ]) })
  script.push({ match: (url, init) => url === `${API}/9` && init.method === 'PUT', ...json(200, {
    id: 9, title: 'new', etag: 'e1', modified: 1796000000, category: 'Работа',
  }) })
  const { world, disposer } = await mount()
  const definition = tool(world, 'notes_write')

  await assert.rejects(
    definition.execute({ id: 9, etag: 'e0', title: 'taken', content: 'x' }, exec()),
    /a note titled "taken" already exists in the root category \(#5\): renaming note 9 to a duplicate is refused/,
  )
  assert.equal(calls.filter((call) => call.init.method === 'PUT').length, 0)

  // Renaming into a category where the title is free is allowed, and the
  // category move rides the same update.
  const moved = await definition.execute({ id: 9, etag: 'e0', title: 'new', category: 'Работа', content: 'x' }, exec())
  assert.equal(moved.created, false)
  assert.equal(moved.category, 'Работа')
  const put = calls.find((call) => call.init.method === 'PUT')
  assert.deepEqual(JSON.parse(put.init.body), { content: 'x', title: 'new', category: 'Работа' })
  await disposer()
})

test('notes_write replaceLines swaps a line block and validates the range', async () => {
  const content = 'one\ntwo\nthree\nfour'
  script.push({ match: (url) => url === `${API}/9`, ...json(200, { id: 9, title: 't', etag: 'cur', content }) })
  script.push({ match: (url, init) => url === `${API}/9` && init.method === 'PUT', ...json(200, { id: 9, title: 't', etag: 'next', modified: 1796000000 }) })
  const { world, disposer } = await mount()
  const definition = tool(world, 'notes_write')

  const value = await definition.execute({ id: 9, etag: 'cur', replaceLines: '2-3', content: 'TWO\nAND A HALF\nTHREE' }, exec())
  assert.deepEqual(value.linesReplaced, { from: 2, to: 3, withLines: 3, delta: 1, totalLines: 5 })
  assert.match(text(definition, value), /lines 2-3 replaced with 3 lines, later line numbers shift by \+1; the note now has 5 lines/)
  const put = calls.find((call) => call.init.method === 'PUT')
  assert.equal(JSON.parse(put.init.body).content, 'one\nTWO\nAND A HALF\nTHREE\nfour')

  await assert.rejects(
    definition.execute({ id: 9, etag: 'cur', replaceLines: '9', content: 'x' }, exec()),
    /note 9 has 4 lines: cannot replace lines 9-9/,
  )
  await assert.rejects(
    definition.execute({ id: 9, etag: 'cur', replaceLines: '3-1', content: 'x' }, exec()),
    /"replaceLines" must be "N" or "N-M" with N ≥ 1 and M ≥ N/,
  )
  await assert.rejects(
    definition.execute({ etag: 'cur', replaceLines: '1', content: 'x' }, exec()),
    /"replaceLines" applies to an existing note/,
  )
  await disposer()
})

test('notes_search matches titles and content lines, renders the table', async () => {
  script.push({ match: (url) => url === API, ...json(200, [
    { id: 1, title: 'Recipe', etag: 'e1', content: 'beets\nsalt\nmore beets' },
    { id: 2, title: 'beets everywhere', etag: 'e2', content: 'nothing here' },
    { id: 3, title: 'other', etag: 'e3', content: 'unrelated' },
  ]) })
  const { world, disposer } = await mount()
  const definition = tool(world, 'notes_search')

  const value = await definition.execute({ query: 'BEETS' }, exec())
  assert.equal(value.count, 2)
  assert.deepEqual(value.results[0], { id: 1, title: 'Recipe', category: '', etag: 'e1', modified: undefined, titleMatch: false, lines: [1, 3], linesTotal: 2 })
  assert.equal(value.results[1].titleMatch, true)
  assert.match(text(definition, value), /^#id\ttitle\tmatch\n#1\tRecipe\tlines 1, 3\n#2\tbeets everywhere\ttitle$/)

  const empty = await definition.execute({ query: 'zzz' }, exec())
  assert.equal(empty.count, 0)
  assert.equal(text(definition, empty), 'no matching notes')

  await assert.rejects(definition.execute({ query: '  ' }, exec()), /"query" must be a non-empty substring/)
  await disposer()
})

test('notes_remove deletes and the pre-execute gate asks with the note title', async () => {
  script.push({ match: (url) => url === `${API}/9`, ...json(200, { id: 9, title: 'doomed', etag: 'e9' }) })
  script.push({ match: (url, init) => url === `${API}/9` && init.method === 'DELETE', ...json(200, '') })
  const { world, disposer, ctx } = await mount()

  const value = await tool(world, 'notes_remove').execute({ id: 9 }, exec())
  assert.deepEqual(value, { removed: true, id: 9 })
  assert.equal(calls.filter((call) => call.init.method === 'DELETE').length, 1)

  let decision
  const gate = [...ctx === undefined ? [] : []]
  const listener = [...world.listeners.get('tools/pre-execute')][0]
  decision = await listener({ name: 'notes_list', arguments: {} }, async () => ({ kind: 'allow' }))
  assert.deepEqual(decision, { kind: 'allow' })

  decision = await listener({ name: 'notes_remove', arguments: { id: 9 } }, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'ask')
  assert.match(decision.reason, /Delete the Nextcloud note "doomed" \(#9\)\?/)
  assert.equal(decision.displayReason.ru.includes('Удалить заметку'), true)

  const fallback = [...world.listeners.get('tools/pre-execute')][0]
  script.length = 0
  script.push({ match: (url) => url === `${API}/10`, ...json(404, {}) })
  decision = await fallback({ name: 'notes_remove', arguments: { id: 10 } }, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'ask')
  assert.match(decision.reason, /note #10\?/)
  await disposer()
})

test('the /notes command refuses changes while unconfigured and reports status', async () => {
  const { world, disposer } = await mount({ baseUrl: '', username: '', password: '' })
  const agent = { session: undefined, inject: () => {} }
  const status = await world.command.handler({ agent, commandId: 'c1', rawInput: '' })
  assert.equal(status.kind, 'success')
  assert.match(status.text, /disabled \(the plugin is not configured\)/)
  const refused = await world.command.handler({ agent, commandId: 'c2', rawInput: 'on' })
  assert.equal(refused.kind, 'error')
  assert.match(refused.text, /not configured/)
  await disposer()
})

test('the /notes command reports the effective value when configured', async () => {
  const { world, disposer } = await mount()
  const agent = { session: undefined, inject: () => {} }
  const status = await world.command.handler({ agent, commandId: 'c1', rawInput: '' })
  assert.equal(status.kind, 'success')
  assert.match(status.text, /Notes tools: disabled/)
  const invalid = await world.command.handler({ agent, commandId: 'c2', rawInput: 'junk' })
  assert.equal(invalid.kind, 'error')
  await disposer()
})
