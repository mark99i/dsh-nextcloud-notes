/**
 * dsh-nextcloud-notes: Nextcloud Notes tools with a per-session
 * availability switch (see projection.js for the toggle model).
 * @module dsh-nextcloud-notes
 */

import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import {
  COMMAND_NAME,
  NOTICE_SOURCE_KIND,
  createNotesToggleProjection,
  parseCommandInput,
} from './projection.js'

export { COMMAND_NAME }

/** Deep-freeze a plain-JSON value in place. */
const deepFreeze = (value) => {
  const stack = [value]
  while (stack.length > 0) {
    const node = stack.pop()
    if (node === null || typeof node !== 'object') continue
    Object.freeze(node)
    for (const key of Object.keys(node)) stack.push(node[key])
  }
  return value
}

/** Build a harness-compatible user message without a dsh-llm dependency. */
const createUserMessage = (input) =>
  deepFreeze(structuredClone({ role: 'user', ...input, id: randomUUID() }))

/** Services this plugin requires; without them it stays inactive instead of throwing. */
export const inject = ['tools', 'sessionProjections', 'agents', 'subagents']

/** Plugin configuration. */
export const Config = z.object({
  baseUrl: z.string().default('').description('Nextcloud base URL, for example https://nextcloud.example.org (no trailing slash needed). The plugin talks to the Notes app API under /index.php/apps/notes/api/v1, which requires the Notes app on that server.'),
  username: z.string().default('').description('Nextcloud login of the notes account.'),
  password: z.string().default('').description('Nextcloud app password of the notes account. Resolve it from the host environment in cordis.patch.yml with a Loader expression such as !!js "process.env.NOTES_PASSWORD", so the secret never sits in a profile file.'),
  defaultEnabled: z.boolean().default(false).description('Whether the notes tools are offered in sessions that have not pinned an explicit choice. Default false: notes start hidden in every chat until the user enables them with the model-menu switch or the /notes command.'),
  notices: z.boolean().default(false).description('Deliver a short English context notice to the model when a session\'s notes availability flips (off→on and on→off), including that only the user can re-enable them. Default false: a tools-changed reminder plugin covers tool-set changes generically.'),
})

/** Plugin-owned command identity. */
const DEFINITION_ID = 'dsh-nextcloud-notes'

/** Tool names the per-session restriction denies. */
const NOTES_TOOL_NAMES = ['notes_list', 'notes_read', 'notes_write', 'notes_search', 'notes_remove']

/** Agent-directed availability notices (always English: they address the model). */
const ENABLED_NOTICE = 'Nextcloud notes tools (notes_list, notes_read, notes_write, notes_search, notes_remove) are now available in this session.'
const DISABLED_NOTICE = 'Nextcloud notes tools are now disabled in this session: their declarations left the model request and stop consuming prompt tokens, while existing session history is untouched. You cannot re-enable them yourself: if the task needs them, ask the user to turn them back on — the "Notes" switch in the model/reasoning menu or the "/notes on" command.'
const ENABLED_NOTICE_SUMMARY = 'Notes tools enabled for this session'
const DISABLED_NOTICE_SUMMARY = 'Notes tools disabled for this session'

/** Localized /notes command result text by primary language subtag. */
const COMMAND_TEXT = {
  en: {
    status: (state) => `Notes tools: ${state}. Use "notes on", "notes off", or "notes toggle".`,
    changed: (state) => `Notes tools ${state} for this session.`,
    unknownArgument: (argument) => `unknown argument "${argument}": use on, off, or toggle`,
    statusUnconfigured: 'Notes tools: disabled (the plugin is not configured). Fill baseUrl and username in the nextcloud-notes plugin config and resolve the password (for example !!js "process.env.NOTES_PASSWORD") to enable them.',
    notConfigured: 'the notes account is not configured: fill baseUrl and username in the nextcloud-notes plugin config and resolve the password (for example !!js "process.env.NOTES_PASSWORD"), then this switch unlocks',
    enabled: 'enabled',
    disabled: 'disabled',
  },
  ru: {
    status: (state) => `Инструменты заметок: ${state}. Используйте "notes on", "notes off" или "notes toggle".`,
    changed: (state) => `Инструменты заметок ${state} для этой сессии.`,
    unknownArgument: (argument) => `неизвестный аргумент "${argument}": используйте on, off или toggle`,
    statusUnconfigured: 'Инструменты заметок: выключены (плагин не настроен). Заполните baseUrl и username в конфиге плагина nextcloud-notes и резолвните пароль (например !!js "process.env.NOTES_PASSWORD"), чтобы их включить.',
    notConfigured: 'аккаунт заметок не настроен: заполните baseUrl и username в конфиге плагина nextcloud-notes и резолвните пароль (например !!js "process.env.NOTES_PASSWORD") — после этого переключатель разблокируется',
    enabled: 'включены',
    disabled: 'выключены',
  },
}

/** Render an API `modified` epoch-seconds field as an ISO string. */
const isoOf = (modified) =>
  typeof modified === 'number' && Number.isFinite(modified) && modified > 0
    ? new Date(modified * 1000).toISOString()
    : undefined

/**
 * Mount the notes tools and the toggle.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{ baseUrl?: string, username?: string, password?: string, defaultEnabled?: boolean, notices?: boolean }} config - live settings.
 * @returns {Promise<() => void>} the plugin unload disposer.
 */
export async function apply(ctx, config = {}) {
  const restrictionBook = new Map()
  let projectionHandle = undefined
  let disposed = false

  /** Run a disposer, swallowing a second teardown. */
  const safeDispose = (dispose) => {
    try {
      dispose()
    } catch (error) {
      ctx.logger.warn(`nextcloud-notes: restriction teardown failed: ${String(error)}`)
    }
  }

  /** The user's UI language from the settings service's locale preference; English fallback. */
  const commandTextOf = () => {
    try {
      const settings = typeof ctx.get === 'function' ? ctx.get('settings') : undefined
      const preference = typeof settings?.describe === 'function'
        ? settings.describe().find((row) => row?.ns === 'locale')?.value?.preference
        : undefined
      const primary = typeof preference === 'string' ? preference.split('-')[0]?.toLowerCase() : undefined
      if (primary !== undefined && Object.prototype.hasOwnProperty.call(COMMAND_TEXT, primary)) {
        return COMMAND_TEXT[primary]
      }
    } catch {
      return COMMAND_TEXT.en
    }
    return COMMAND_TEXT.en
  }

  /** Root agent of a tree member; a member without a live root is its own root. */
  const rootOf = (agent) => {
    try {
      return ctx.subagents.rootOf(agent)
    } catch {
      return agent
    }
  }

  /** Projection state of one session; undefined until the handle settles or on failure. */
  const stateOf = (session) => {
    if (projectionHandle === undefined || session === undefined) return undefined
    try {
      return projectionHandle.stateOf(session)
    } catch {
      return undefined
    }
  }

  /** The unpinned default from the config. */
  const defaultEnabled = () => config.defaultEnabled !== false

  /** Whether the account is fully configured; until then the switch is locked off. */
  const ready = () => missingConfig() === undefined

  /** Effective availability: own pin, else the tree root's pin, else the default; false while unconfigured. */
  const effectiveEnabledOf = (agent) => {
    if (!ready()) return false
    if (agent === undefined) return defaultEnabled()
    const own = stateOf(agent.session)?.selection
    if (own !== undefined) return own
    const root = rootOf(agent)
    if (root !== agent) {
      const inherited = stateOf(root.session)?.selection
      if (inherited !== undefined) return inherited
    }
    return defaultEnabled()
  }

  const baseUrl = () => String(config.baseUrl ?? '').trim().replace(/\/+$/, '')
  const apiRoot = () => `${baseUrl()}/index.php/apps/notes/api/v1/notes`

  /** The first missing credential field, for setup guidance in errors. */
  const missingConfig = () => {
    if (baseUrl() === '') return 'baseUrl'
    if (String(config.username ?? '').trim() === '') return 'username'
    if (String(config.password ?? '').trim() === '') return 'password'
    return undefined
  }

  /** Basic-auth headers for the Notes API. */
  const authHeaders = () => ({
    Accept: 'application/json',
    Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`,
  })

  /** Read the message field out of a Nextcloud error body, best-effort. */
  const errorTextOf = async (response) => {
    try {
      const body = await response.text()
      const parsed = body === '' ? undefined : JSON.parse(body)
      if (typeof parsed?.message === 'string' && parsed.message !== '') return parsed.message
      return body.slice(0, 200)
    } catch {
      return undefined
    }
  }

  /**
   * One Notes API request with mapped failures.
   * @param {string} path - '', '/{id}', '?exclude=content', and so on.
   * @param {object} init - fetch init (method, body, extra headers).
   * @param {AbortSignal} signal - cancellation from the tool executor.
   * @param {object} [options] - `{ noteId }` refines the 404 message.
   * @returns the parsed JSON response, or undefined for empty bodies.
   */
  const request = async (path, init, signal, options = {}) => {
    const missing = missingConfig()
    if (missing !== undefined) {
      const hint = missing === 'password'
        ? 'resolve it in cordis.patch.yml with a Loader expression, for example !!js "process.env.NOTES_PASSWORD", and set that variable in the host environment'
        : `set "${missing}" in the nextcloud-notes plugin config`
      throw new Error(`the nextcloud-notes plugin is not configured: "${missing}" is empty (${hint})`)
    }
    let response
    try {
      response = await fetch(`${apiRoot()}${path}`, {
        ...init,
        headers: { ...authHeaders(), ...(init?.headers ?? {}) },
        signal,
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error
      throw new Error(`could not reach ${baseUrl()}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (response.ok) {
      if (response.status === 204) return undefined
      const text = await response.text()
      return text === '' ? undefined : JSON.parse(text)
    }
    const detail = await errorTextOf(response)
    const suffix = detail === undefined ? '' : `: ${detail}`
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Nextcloud rejected the credentials (HTTP ${response.status})${suffix}: check the username and the app password in the nextcloud-notes plugin config`)
    }
    if (response.status === 404) {
      if (options.noteId !== undefined) {
        throw new Error(`note ${options.noteId} was not found (HTTP 404): it may have been deleted or renamed elsewhere; call notes_list for the current notes`)
      }
      throw new Error(`the Notes API was not found at ${apiRoot()} (HTTP 404)${suffix}: the Notes app may not be installed on this Nextcloud`)
    }
    if (response.status === 412) {
      throw new Error(`note ${options.noteId} changed since it was read (HTTP 412): call notes_read again and retry with the current etag`)
    }
    throw new Error(`Nextcloud returned HTTP ${response.status}${suffix}`)
  }

  /** Normalize a note id argument (number or numeric string) to a number. */
  const normalizeId = (value) => {
    if (typeof value === 'number' && Number.isInteger(value)) return value
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
    return undefined
  }

  /** Normalize an optional positive-integer argument with a default. */
  const positiveIntArg = (value, name, fallback) => {
    if (value === undefined || value === null) return fallback
    const parsed = typeof value === 'number'
      ? value
      : typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : NaN
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`"${name}" must be a positive integer`)
    }
    return parsed
  }

  /** Shape one API note for list/search results. */
  const summaryOf = (note) => ({
    id: note?.id,
    title: typeof note?.title === 'string' ? note.title : '',
    category: categoryOf(note),
    etag: typeof note?.etag === 'string' ? note.etag : undefined,
    modified: isoOf(note?.modified),
  })

  /** A note's category, normalized: '' is the root category. */
  const categoryOf = (note) => typeof note?.category === 'string' ? note.category.trim() : ''

  /** 1-based numbers of the content lines containing the query; capped at 20, `total` uncapped. */
  const matchLinesOf = (content, query) => {
    const text = typeof content === 'string' ? content : ''
    const lower = query.toLowerCase()
    const lines = []
    let total = 0
    if (text !== '' && lower !== '') {
      const split = text.split('\n')
      for (let index = 0; index < split.length; index += 1) {
        if (split[index].toLowerCase().includes(lower)) {
          total += 1
          if (lines.length < 20) lines.push(index + 1)
        }
      }
    }
    return { lines, total }
  }

  /** Wrap a value formatter into an output render. */
  const textRender = (format) => (args, value) => [{ type: 'text', text: format(value) }]

  const looseObject = { type: 'object', additionalProperties: true }

  const toolDisposers = NOTES_TOOL_NAMES.map(() => undefined)

  toolDisposers[0] = ctx.tools.register({
    name: 'notes_list',
    description: 'List notes in the configured Nextcloud Notes account: id, title (with its category, when set), etag, and last-modified time. All notes are Markdown. Categories are the account folders; pass category to list only that category ("" for the root). Use notes_read with an id to get the content, or notes_search to find notes by text.',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'list only this category ("" for uncategorized notes); omit to list every category' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          notes: { type: 'array', items: looseObject },
          count: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
        required: ['notes', 'count'],
        additionalProperties: false,
      },
      render: textRender((value) => {
        const lines = ['#id\ttitle\tmodified']
        for (const note of value?.notes ?? []) {
          const label = note.category !== '' && note.category !== undefined ? `${note.title} (${note.category})` : note.title
          lines.push(`${note.id}\t${label}${note.modified === undefined ? '' : `\t${note.modified}`}`)
        }
        if (value?.truncated === true) lines.push('(list truncated at 500 notes)')
        return lines.join('\n')
      }),
    },
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const category = typeof args?.category === 'string' ? args.category.trim() : undefined
      const notes = await request('?exclude=content', { method: 'GET' }, exec.signal)
      const all = Array.isArray(notes) ? notes : []
      const list = category === undefined ? all : all.filter((note) => categoryOf(note) === category)
      const capped = list.slice(0, 500)
      return {
        notes: capped.map(summaryOf),
        count: list.length,
        truncated: list.length > capped.length,
      }
    },
  })

  toolDisposers[1] = ctx.tools.register({
    name: 'notes_read',
    description: 'Read one note by its numeric id (from notes_list or notes_search): line-numbered Markdown content, title, etag, and modified time. notes_write needs this etag to update the note. Use offset and limit to read a line range — notes_search reports the matching line numbers.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'note id from notes_list or notes_search' },
        offset: { type: 'integer', description: '1-based first line to return; omit to read from the start' },
        limit: { type: 'integer', description: 'maximum number of lines to return; defaults to 2000' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          title: { type: 'string' },
          category: { type: 'string' },
          etag: { type: 'string' },
          modified: { type: 'string' },
          offset: { type: 'integer' },
          totalLines: { type: 'integer' },
          truncated: { type: 'boolean' },
          lines: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                number: { type: 'integer' },
                text: { type: 'string' },
              },
              required: ['number', 'text'],
              additionalProperties: false,
            },
          },
        },
        required: ['id', 'title', 'offset', 'totalLines', 'lines'],
        additionalProperties: false,
      },
      render: textRender((value) => {
        const etag = typeof value?.etag === 'string' && value.etag !== '' ? `, etag ${value.etag}` : ''
        const category = typeof value?.category === 'string' && value.category !== '' ? `, category ${value.category}` : ''
        const rows = value?.lines ?? []
        const range = value?.totalLines > 0
          ? `, lines ${value?.offset}-${Number(value?.offset ?? 0) + rows.length - 1} of ${value?.totalLines}`
          : ''
        const body = rows.map((line) => `${line.number}: ${line.text}`).join('\n')
        const tail = value?.truncated === true
          ? `\n(truncated; call notes_read with offset ${Number(value?.offset ?? 0) + rows.length} for the next lines)`
          : ''
        return `# ${value?.title ?? ''} (id ${value?.id}${category}${etag}${range})\n\n${body}${tail}`
      }),
    },
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const id = normalizeId(args?.id)
      if (id === undefined) throw new Error('"id" must be the numeric note id from notes_list or notes_search')
      const offset = positiveIntArg(args?.offset, 'offset', 1)
      const limit = positiveIntArg(args?.limit, 'limit', 2000)
      const note = await request(`/${id}`, { method: 'GET' }, exec.signal, { noteId: id })
      const content = typeof note?.content === 'string' ? note.content : ''
      const all = content === '' ? [] : content.split('\n')
      const start = Math.min(offset, all.length + 1)
      const slice = all.slice(start - 1, start - 1 + limit)
      return {
        id: note?.id ?? id,
        title: typeof note?.title === 'string' ? note.title : '',
        category: categoryOf(note),
        etag: typeof note?.etag === 'string' ? note.etag : undefined,
        modified: isoOf(note?.modified),
        offset: start,
        totalLines: all.length,
        truncated: start - 1 + slice.length < all.length,
        lines: slice.map((text, index) => ({ number: start + index, text })),
      }
    },
  })

  toolDisposers[2] = ctx.tools.register({
    name: 'notes_write',
    description: 'Create or update a note. All notes are Markdown. Without id: creates a new note from title and content; creation fails if a note with the same title already exists in the same category. With id: updates that note and requires the etag from a previous notes_read of it — the update fails with a conflict if the note changed since it was read, and a rename is refused if another note already holds that title in the target category. An update either passes the full new content, or passes replaceLines ("5" or "5-7", the 1-based lines reported by notes_read/notes_search) to replace just those lines with content (a multi-line content replaces the whole block). A replacement whose line count differs from the range shifts every later line; the result reports the new line count and the shift, so later edits can adjust line numbers without re-reading. An optional title renames and an optional category moves the note in the same update; the same title in a different category is allowed.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'note title; required when creating (id omitted), optional when updating' },
        content: { type: 'string', description: 'the full new Markdown content, or the replacement text for the lines in replaceLines' },
        id: { type: 'integer', description: 'note id to update; omit to create a new note' },
        etag: { type: 'string', description: 'etag from the notes_read of this note; required when id is present' },
        replaceLines: { type: 'string', description: 'update only these lines: "N" or "N-M" (1-based, inclusive); content replaces that line or block' },
        category: { type: 'string', description: 'category (folder) of the note: set on create, changed on update ("" moves to the root); two notes may share a title across different categories' },
      },
      required: ['content'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          created: { type: 'boolean' },
          id: { type: 'integer' },
          title: { type: 'string' },
          category: { type: 'string' },
          etag: { type: 'string' },
          modified: { type: 'string' },
          linesReplaced: {
            type: 'object',
            properties: {
              from: { type: 'integer' },
              to: { type: 'integer' },
              withLines: { type: 'integer' },
              delta: { type: 'integer' },
              totalLines: { type: 'integer' },
            },
            required: ['from', 'to', 'withLines', 'delta', 'totalLines'],
            additionalProperties: false,
          },
        },
        required: ['id', 'title'],
        additionalProperties: false,
      },
      render: textRender((value) => {
        const replaced = value?.linesReplaced
        const shiftNote = replaced === undefined
          ? ''
          : replaced.delta === 0
            ? ` (lines ${replaced.from}-${replaced.to} replaced)`
            : ` (lines ${replaced.from}-${replaced.to} replaced with ${replaced.withLines} lines${replaced.delta > 0 ? `, later line numbers shift by +${replaced.delta}` : `, later line numbers shift by ${replaced.delta}`}; the note now has ${replaced.totalLines} lines)`
        return `note ${value?.created === true ? 'created' : 'updated'}: #${value?.id} "${value?.title}"${shiftNote} (etag ${value?.etag ?? 'n/a'})`
      }),
    },
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const content = typeof args?.content === 'string' ? args.content : undefined
      if (content === undefined) throw new Error('"content" (the full new note content, or the replacement lines) is required')
      const title = typeof args?.title === 'string' && args.title.trim() !== '' ? args.title.trim() : undefined
      const etag = typeof args?.etag === 'string' && args.etag.trim() !== '' ? args.etag.trim() : undefined
      const id = args?.id === undefined ? undefined : normalizeId(args.id)
      const replaceRaw = typeof args?.replaceLines === 'string' ? args.replaceLines.trim() : ''
      const categoryProvided = typeof args?.category === 'string'
      const categoryArg = categoryProvided ? args.category.trim() : undefined
      if (replaceRaw !== '' && id === undefined) {
        throw new Error('"replaceLines" applies to an existing note: pass "id" (and its "etag") with it')
      }
      if (id === undefined) {
        if (title === undefined) throw new Error('creating a note requires "title"')
        const category = categoryArg ?? ''
        const existing = await request('?exclude=content', { method: 'GET' }, exec.signal)
        const clash = (Array.isArray(existing) ? existing : []).find((note) =>
          note?.title === title && categoryOf(note) === category)
        if (clash !== undefined) {
          throw new Error(`a note titled "${title}" already exists in ${category === '' ? 'the root category' : `category "${category}"`} (#${clash.id}): to update it, pass id ${clash.id} with the etag from notes_read; otherwise choose another title or category`)
        }
        const note = await request('', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, content, ...(category !== '' ? { category } : {}) }),
        }, exec.signal)
        return {
          created: true,
          id: note?.id,
          title: typeof note?.title === 'string' ? note.title : title,
          category: categoryOf(note),
          etag: typeof note?.etag === 'string' ? note.etag : undefined,
          modified: isoOf(note?.modified),
        }
      }
      if (etag === undefined) {
        throw new Error(`updating note ${id} requires "etag": call notes_read for that note first and pass its etag, so a parallel change is never overwritten silently`)
      }
      let body = {
        ...(title !== undefined ? { title } : {}),
        ...(categoryProvided ? { category: categoryArg } : {}),
      }
      let linesReplaced = undefined
      if (replaceRaw === '') {
        body = { content, ...body }
      } else {
        const match = /^(\d+)(?:-(\d+))?$/.exec(replaceRaw)
        if (match === null) throw new Error('"replaceLines" must be "N" or "N-M" (1-based, inclusive line numbers)')
        const from = Number(match[1])
        const to = match[2] === undefined ? from : Number(match[2])
        if (from < 1 || to < from) throw new Error('"replaceLines" must be "N" or "N-M" with N ≥ 1 and M ≥ N')
        const current = await request(`/${id}`, { method: 'GET' }, exec.signal, { noteId: id })
        const existing = typeof current?.content === 'string' ? current.content : ''
        const all = existing === '' ? [] : existing.split('\n')
        if (to > all.length) {
          throw new Error(`note ${id} has ${all.length} line${all.length === 1 ? '' : 's'}: cannot replace lines ${from}-${to}; call notes_read for the current line numbers`)
        }
        const replacement = content.split('\n')
        const next = [...all.slice(0, from - 1), ...replacement, ...all.slice(to)]
        body = { content: next.join('\n'), ...body }
        linesReplaced = {
          from,
          to,
          withLines: replacement.length,
          delta: next.length - all.length,
          totalLines: next.length,
        }
      }
      // Rename guard: another note already holding this title in the
      // target category would silently duplicate it.
      if (title !== undefined) {
        const listing = await request('?exclude=content', { method: 'GET' }, exec.signal)
        const notes = Array.isArray(listing) ? listing : []
        const self = notes.find((note) => note?.id === id)
        const targetCategory = categoryProvided ? categoryArg : (self !== undefined ? categoryOf(self) : '')
        const clash = notes.find((note) =>
          note?.id !== id && note?.title === title && categoryOf(note) === targetCategory)
        if (clash !== undefined) {
          throw new Error(`a note titled "${title}" already exists in ${targetCategory === '' ? 'the root category' : `category "${targetCategory}"`} (#${clash.id}): renaming note ${id} to a duplicate is refused; choose another title or category`)
        }
      }
      const note = await request(`/${id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': `"${etag.replace(/^"|"$/g, '')}"`,
        },
        body: JSON.stringify(body),
      }, exec.signal, { noteId: id })
      return {
        created: false,
        id: note?.id ?? id,
        title: typeof note?.title === 'string' ? note.title : (title ?? ''),
        category: categoryOf(note),
        etag: typeof note?.etag === 'string' ? note.etag : undefined,
        modified: isoOf(note?.modified),
        ...(linesReplaced === undefined ? {} : { linesReplaced }),
      }
    },
  })

  toolDisposers[3] = ctx.tools.register({
    name: 'notes_search',
    description: 'Search notes by a case-insensitive substring over titles and content. Returns a compact table of matching note ids, titles, and the line numbers where the query occurs; use notes_read on an id to see the content. All notes are Markdown.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'substring to find in note titles and content' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          results: { type: 'array', items: looseObject },
          count: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
        required: ['results', 'count'],
        additionalProperties: false,
      },
      render: textRender((value) => {
        const rows = value?.results ?? []
        if (rows.length === 0) return 'no matching notes'
        const lines = ['#id\ttitle\tmatch']
        for (const row of rows) {
          const where = row.titleMatch === true
            ? 'title'
            : `lines ${Array.isArray(row.lines) ? row.lines.join(', ') : ''}${row.linesTotal > row.lines.length ? ` (+${row.linesTotal - row.lines.length} more)` : ''}`
          const label = row.category !== '' && row.category !== undefined ? `${row.title} (${row.category})` : row.title
          lines.push(`#${row.id}\t${label}\t${where}`)
        }
        if (value?.truncated === true) lines.push('(results truncated at 50 notes)')
        return lines.join('\n')
      }),
    },
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const query = typeof args?.query === 'string' ? args.query.trim() : ''
      if (query === '') throw new Error('"query" must be a non-empty substring')
      const notes = await request('', { method: 'GET' }, exec.signal)
      const lower = query.toLowerCase()
      const matched = []
      for (const note of Array.isArray(notes) ? notes : []) {
        const title = typeof note?.title === 'string' ? note.title : ''
        const content = typeof note?.content === 'string' ? note.content : ''
        const titleMatch = title.toLowerCase().includes(lower)
        const { lines, total } = matchLinesOf(content, query)
        if (!titleMatch && total === 0) continue
        matched.push({ note, titleMatch, lines, linesTotal: total })
      }
      const capped = matched.slice(0, 50)
      return {
        results: capped.map(({ note, titleMatch, lines, linesTotal }) => ({
          ...summaryOf(note),
          titleMatch,
          lines,
          linesTotal,
        })),
        count: matched.length,
        truncated: matched.length > capped.length,
      }
    },
  })

  toolDisposers[4] = ctx.tools.register({
    name: 'notes_remove',
    description: 'Delete one note by its numeric id. Asks the user for confirmation before the note is deleted; deletion cannot be undone.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'note id from notes_list or notes_search' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          removed: { type: 'boolean' },
          id: { type: 'integer' },
        },
        required: ['removed', 'id'],
        additionalProperties: false,
      },
      render: textRender((value) => `note #${value?.id} removed`),
    },
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const id = normalizeId(args?.id)
      if (id === undefined) throw new Error('"id" must be the numeric note id from notes_list or notes_search')
      await request(`/${id}`, { method: 'DELETE' }, exec.signal, { noteId: id })
      return { removed: true, id }
    },
  })

  /** Ask-gate before notes_remove: confirm with the user, naming the note when reachable. */
  const offPreExecute = ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec?.name !== 'notes_remove') return next()
    const id = normalizeId(exec.arguments?.id)
    if (id === undefined) return next()
    let title = undefined
    try {
      const note = await request(`/${id}`, { method: 'GET' }, exec.signal, { noteId: id })
      if (typeof note?.title === 'string') title = note.title
    } catch {
      title = undefined
    }
    const label = title !== undefined && title !== '' ? `"${title}" (#${id})` : `#${id}`
    const en = `Delete the Nextcloud note ${label}? This cannot be undone.`
    const ru = `Удалить заметку Nextcloud ${label}? Действие необратимо.`
    return { kind: 'ask', reason: en, displayReason: { en, ru } }
  })

  /** The live subset of our tool names (restrict fails on unknown names). */
  const liveNotesToolNames = () => {
    const live = new Set()
    for (const definition of ctx.tools.definitions()) {
      if (typeof definition?.name === 'string' && NOTES_TOOL_NAMES.includes(definition.name)) {
        live.add(definition.name)
      }
    }
    return [...live].sort()
  }

  /** Reconcile one agent's restriction; idempotent while unchanged. */
  const syncAgentInner = (agent) => {
    let deny
    try {
      deny = !effectiveEnabledOf(agent)
    } catch (error) {
      ctx.logger.warn(`nextcloud-notes: could not compute the notes restriction for agent "${agent?.id}": ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const entry = restrictionBook.get(agent.id)
    if (!deny) {
      if (entry !== undefined) {
        restrictionBook.delete(agent.id)
        safeDispose(entry.dispose)
      }
      return
    }
    if (entry !== undefined && entry.agent === agent) return
    if (entry !== undefined) safeDispose(entry.dispose)
    try {
      const names = liveNotesToolNames()
      if (names.length === 0) return
      const dispose = agent.ctx.tools.restrict({ deny: names })
      restrictionBook.set(agent.id, { dispose, agent })
    } catch (error) {
      restrictionBook.delete(agent.id)
      ctx.logger.warn(`nextcloud-notes: could not restrict notes tools for agent "${agent.id}": ${String(error)}`)
    }
  }

  const syncAllInner = () => {
    const live = new Set()
    for (const agent of ctx.agents.list()) {
      live.add(agent.id)
      syncAgentInner(agent)
    }
    for (const id of [...restrictionBook.keys()]) {
      if (!live.has(id)) {
        const entry = restrictionBook.get(id)
        restrictionBook.delete(id)
        safeDispose(entry.dispose)
      }
    }
  }

  /** Re-entrancy latch: our own restrict()/dispose() emit tools/change synchronously. */
  let reconciling = false
  const reconcile = (operation) => {
    if (disposed || projectionHandle === undefined || reconciling) return
    reconciling = true
    try {
      operation()
    } finally {
      reconciling = false
    }
  }

  const syncAgent = (agent) => reconcile(() => syncAgentInner(agent))
  const syncAll = () => reconcile(syncAllInner)

  const unregisterProjection = await ctx.sessionProjections.register(createNotesToggleProjection({
    defaultEnabled,
    ready,
    account: () => {
      if (!ready()) return undefined
      return `${baseUrl()} · ${String(config.username ?? '').trim()}`
    },
  }))
  projectionHandle = unregisterProjection

  /** Install the scoped pre-step re-check that heals a rebuilt agent scope. */
  const installPreStepHealing = (agent) => {
    try {
      agent.ctx?.on?.('agent/pre-step', async (payload, next) => {
        const decision = await next()
        if (payload?.agent !== undefined) syncAgent(payload.agent)
        return decision
      })
    } catch {
      // A scope that rejects listeners is disposed or foreign.
    }
  }
  const offAgentCreated = ctx.on('agent/created', (payload) => {
    if (payload?.agent !== undefined) {
      syncAgent(payload.agent)
      installPreStepHealing(payload.agent)
    }
  })
  const offAgentDisposed = ctx.on('agent/disposed', ({ agent }) => {
    const entry = restrictionBook.get(agent?.id)
    if (entry !== undefined) {
      restrictionBook.delete(agent.id)
      safeDispose(entry.dispose)
    }
  })
  const offToolsChange = ctx.on('tools/change', () => { syncAll() })
  const offViewChange = ctx.sessionProjections.onEventChanged((session, changes) => {
    if (!changes.some((change) => change.key === 'notesTools')) return
    syncAll()
  })

  /** Wrap notice text in a complete system-reminder frame. */
  const REMINDER_CLOSE = '</system-reminder>'
  const reminderFrame = (body) => `<system-reminder>\n${body.replaceAll(REMINDER_CLOSE, '<\\/system-reminder>')}\n${REMINDER_CLOSE}`

  const injectNotice = (agent, text, summary) => {
    agent.inject(createUserMessage({
      content: [{ type: 'text', text: reminderFrame(text) }],
      source: {
        kind: NOTICE_SOURCE_KIND,
        form: 'notice',
        summary,
      },
    }))
  }

  /** The /notes command: the single writer of the durable pin. */
  const commandsFiber = ctx.inject(['commands'], (commandCtx) => {
    const unregisterCommand = commandCtx.commands.register({
      definitionId: DEFINITION_ID,
      name: COMMAND_NAME,
      description: 'Control Nextcloud notes tool availability for this session: on, off, toggle, or empty for status',
      input: { hint: '<on|off|toggle>' },
      handler: async ({ agent, commandId, rawInput }) => {
        const text = commandTextOf()
        const parsed = parseCommandInput(rawInput)
        if (parsed.kind === 'status') {
          return {
            kind: 'success',
            text: ready()
              ? text.status(effectiveEnabledOf(agent) ? text.enabled : text.disabled)
              : text.statusUnconfigured,
          }
        }
        if (parsed.kind === 'invalid') {
          return { kind: 'error', text: text.unknownArgument(parsed.argument) }
        }
        if (!ready()) {
          return { kind: 'error', text: text.notConfigured }
        }
        const flip = stateOf(agent.session)?.flip
        if (config.notices === true && flip !== undefined && flip.commandId === commandId) {
          if (flip.to) {
            injectNotice(agent, ENABLED_NOTICE, ENABLED_NOTICE_SUMMARY)
          } else {
            injectNotice(agent, DISABLED_NOTICE, DISABLED_NOTICE_SUMMARY)
          }
        }
        const effective = flip !== undefined && flip.commandId === commandId
          ? flip.to
          : effectiveEnabledOf(agent)
        return {
          kind: 'success',
          text: text.changed(effective ? text.enabled : text.disabled),
        }
      },
    })

    return () => {
      unregisterCommand()
    }
  })

  syncAll()
  for (const agent of ctx.agents.list()) installPreStepHealing(agent)

  return async () => {
    disposed = true
    offAgentCreated()
    offAgentDisposed()
    offToolsChange()
    offViewChange()
    offPreExecute()
    for (const dispose of toolDisposers) {
      if (typeof dispose === 'function') dispose()
    }
    await commandsFiber.dispose()
    for (const entry of restrictionBook.values()) safeDispose(entry.dispose)
    restrictionBook.clear()
    await unregisterProjection.dispose()
  }
}
