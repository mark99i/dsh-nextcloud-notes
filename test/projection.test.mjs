// Pure-logic tests for the notesTools projection unit.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COMMAND_NAME,
  NOTICE_SOURCE_KIND,
  createNotesToggleProjection,
  parseCommandInput,
} from '../projection.js'

const run = (args, seq = 0, commandId = 'cmd-1') => ({
  type: 'command/run', seq, data: { commandId, name: COMMAND_NAME, args },
})

test('parseCommandInput: keywords case-insensitive, junk is invalid', () => {
  assert.deepEqual(parseCommandInput(''), { kind: 'status' })
  assert.deepEqual(parseCommandInput('   '), { kind: 'status' })
  assert.deepEqual(parseCommandInput(undefined), { kind: 'status' })
  assert.deepEqual(parseCommandInput(' ON '), { kind: 'set', value: true })
  assert.deepEqual(parseCommandInput('Off'), { kind: 'set', value: false })
  assert.deepEqual(parseCommandInput('toggle'), { kind: 'toggle' })
  assert.deepEqual(parseCommandInput('x y'), { kind: 'invalid', argument: 'x y' })
})

test('exports carry the command name and notice source kind', () => {
  assert.equal(COMMAND_NAME, 'notes')
  assert.equal(NOTICE_SOURCE_KIND, 'nextcloud-notes/notice')
})

test('fold: on/off pin the selection and record the flip', () => {
  const proj = createNotesToggleProjection({ defaultEnabled: () => false, ready: () => true, account: () => 'a · b' })
  let state = proj.init({ id: 's1' })
  state = proj.apply(state, run('on', 1, 'c1'))
  assert.equal(state.selection, true)
  assert.deepEqual(state.flip, { from: null, to: true, commandId: 'c1' })
  state = proj.apply(state, run('off', 2, 'c2'))
  assert.equal(state.selection, false)
  assert.deepEqual(state.flip, { from: true, to: false, commandId: 'c2' })
})

test('fold: repeating the same value changes nothing', () => {
  const proj = createNotesToggleProjection({ defaultEnabled: () => false, ready: () => true, account: () => undefined })
  let state = proj.init({ id: 's1' })
  state = proj.apply(state, run('on', 1, 'c1'))
  const repeated = proj.apply(state, run('on', 2, 'c2'))
  assert.equal(repeated, state)
})

test('fold: toggle flips the current effective value', () => {
  const proj = createNotesToggleProjection({ defaultEnabled: () => true, ready: () => true, account: () => undefined })
  let state = proj.init({ id: 's1' })
  state = proj.apply(state, run('toggle', 1, 'c1'))
  assert.equal(state.selection, false)
  state = proj.apply(state, run('toggle', 2, 'c2'))
  assert.equal(state.selection, true)
})

test('fold: status, invalid, and foreign commands are ignored', () => {
  const proj = createNotesToggleProjection({ defaultEnabled: () => false, ready: () => true, account: () => undefined })
  const state = proj.init({ id: 's1' })
  assert.equal(proj.apply(state, run('', 1)), state)
  assert.equal(proj.apply(state, run('junk', 2)), state)
  assert.equal(proj.apply(state, { type: 'command/run', seq: 3, data: { name: 'other', args: 'on' } }), state)
  assert.equal(proj.apply(state, { type: 'tool/call', seq: 4, data: { name: 'notes_list' } }), state)
})

test('fold: a forked-in prefix is ignored', () => {
  const proj = createNotesToggleProjection({ defaultEnabled: () => false, ready: () => true, account: () => undefined })
  let state = proj.init({ id: 's2' }, 5)
  state = proj.apply(state, run('on', 2, 'c-old'))
  assert.equal(state.selection, undefined)
  state = proj.apply(state, run('on', 4, 'c-edge'))
  assert.equal(state.selection, undefined)
  state = proj.apply(state, run('on', 5, 'c-own'))
  assert.equal(state.selection, true)
})

test('fold: while unconfigured every set and toggle is dropped', () => {
  const proj = createNotesToggleProjection({ defaultEnabled: () => true, ready: () => false, account: () => undefined })
  let state = proj.init({ id: 's1' })
  state = proj.apply(state, run('on', 1, 'c1'))
  state = proj.apply(state, run('toggle', 2, 'c2'))
  assert.equal(state.selection, undefined)
  assert.equal(state.flip, undefined)
})

test('view: unconfigured stays off and unlocked', () => {
  const proj = createNotesToggleProjection({ defaultEnabled: () => true, ready: () => false, account: () => undefined })
  const view = proj.wire.view(proj.init({ id: 's1' }))
  assert.deepEqual(view, { enabled: false, pinned: false, ready: false })
})

test('view: configured default, pin, and account label', () => {
  const proj = createNotesToggleProjection({
    defaultEnabled: () => true,
    ready: () => true,
    account: () => 'https://nextcloud.example.org · user',
  })
  const base = proj.init({ id: 's1' })
  assert.deepEqual(proj.wire.view(base), { enabled: true, pinned: false, ready: true, account: 'https://nextcloud.example.org · user' })
  const pinned = proj.apply(base, run('off', 1, 'c1'))
  assert.deepEqual(proj.wire.view(pinned), { enabled: false, pinned: true, ready: true, account: 'https://nextcloud.example.org · user' })
})

test('view: identical inputs reuse the cached view object', () => {
  const proj = createNotesToggleProjection({ defaultEnabled: () => false, ready: () => true, account: () => undefined })
  const state = proj.init({ id: 's1' })
  assert.equal(proj.wire.view(state), proj.wire.view(state))
})
