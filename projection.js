/**
 * Pure projection unit for the Nextcloud Notes tool toggle: folds stock
 * session events into the per-chat selection pin (no new event types).
 * @module dsh-nextcloud-notes/projection
 */

import { z } from 'zod'

/** The `/` command name this plugin registers. */
export const COMMAND_NAME = 'notes'

/** Producer source kind of the injected availability notices. */
export const NOTICE_SOURCE_KIND = 'nextcloud-notes/notice'

/**
 * Parse one raw command input; keywords match case-insensitively.
 * @returns {{ kind: 'status' }} | {{ kind: 'toggle' }} |
 * {{ kind: 'set', value: boolean }} | {{ kind: 'invalid', argument: string }}
 */
export function parseCommandInput(rawInput) {
  const trimmed = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (trimmed === '') return { kind: 'status' }
  const lower = trimmed.toLowerCase()
  if (lower === 'on') return { kind: 'set', value: true }
  if (lower === 'off') return { kind: 'set', value: false }
  if (lower === 'toggle') return { kind: 'toggle' }
  return { kind: 'invalid', argument: trimmed }
}

/** One effective-value change caused by an explicit `/notes` invocation. */
const flipSchema = z.object({
  from: z.boolean().nullable(),
  to: z.boolean(),
  commandId: z.string().min(1),
}).strict()

const stateSchema = z.object({
  sessionId: z.string().min(1),
  inheritedEventCount: z.number().int().nonnegative(),
  selection: z.boolean().optional(),
  flip: flipSchema.optional(),
}).strict()

const viewSchema = z.object({
  enabled: z.boolean(),
  pinned: z.boolean(),
  ready: z.boolean(),
  account: z.string().optional(),
}).strict()

/**
 * Build the event fold for one host instance.
 * @param {() => boolean} defaultEnabled - the unpinned default value.
 * @param {() => boolean} ready - whether the account is configured; while
 * false, every set and toggle invocation is dropped.
 * @returns the pure, synchronous `apply(state, event)` fold.
 */
export function createNotesToggleFold(defaultEnabled, ready) {
  return function applyNotesToggleEvent(state, event) {
    if (event.type !== 'command/run') return state
    // A forked-in prefix belongs to the parent chat; the fork starts unpinned.
    if (typeof event.seq === 'number' && event.seq < state.inheritedEventCount) return state
    const data = event.data
    if (data?.name !== COMMAND_NAME) return state
    const parsed = parseCommandInput(typeof data.args === 'string' ? data.args : '')
    if (parsed.kind === 'status' || parsed.kind === 'invalid') return state
    if (ready !== undefined && ready() !== true) return state
    const next = parsed.kind === 'toggle'
      ? !(state.selection ?? defaultEnabled())
      : parsed.value
    if (state.selection === next) return state
    const commandId = typeof data?.commandId === 'string' && data.commandId !== ''
      ? data.commandId
      : undefined
    const flip = commandId !== undefined
      ? { from: state.selection ?? null, to: next, commandId }
      : state.flip
    return { ...state, selection: next, ...(flip === undefined ? {} : { flip }) }
  }
}

/**
 * Build the projection definition for the host plugin.
 * @param {object} host - live configuration callbacks:
 * `defaultEnabled`, `ready`, and `account` (the configured server·login
 * label, undefined while unconfigured).
 * @returns the projection definition to pass to `ctx.sessionProjections.register`.
 */
export function createNotesToggleProjection(host) {
  const apply = createNotesToggleFold(host.defaultEnabled, host.ready)
  /** Single-slot view cache: the drive compares views with `Object.is`. */
  let cachedKey = ''
  let cachedView = undefined
  return {
    key: 'notesTools',
    stateVersion: 3,
    stateSchema,
    init(header, inheritedEventCount = 0) {
      return { sessionId: header.id, inheritedEventCount }
    },
    apply,
    wire: {
      viewSchema,
      // Session-list summaries do not need this value; opened sessions keep it.
      summary: false,
      view(state) {
        const ready = host.ready()
        const enabled = ready && (state.selection ?? host.defaultEnabled())
        const account = ready ? host.account() : undefined
        const key = JSON.stringify([state.selection ?? null, enabled, ready, account ?? null])
        if (key !== cachedKey || cachedView === undefined) {
          cachedView = { enabled, pinned: state.selection !== undefined, ready, ...(account === undefined ? {} : { account }) }
          cachedKey = key
        }
        return cachedView
      },
    },
  }
}
