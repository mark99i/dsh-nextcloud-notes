/**
 * dsh-nextcloud-notes browser module: a "Notes" switch in the
 * model/reasoning menu, settling through the stock /notes command.
 * Controls are self-contained copies of the host patterns (Agent Teams
 * switch row, Tooltip bubble), renamed under this plugin's prefix.
 */
window.__ModuleLoader__.load({
  id: 'dsh-nextcloud-notes',
  factory(require) {
    const React = require('react')
    const { useState, useRef, useEffect, useId } = React
    const h = React.createElement

    const NS = 'nextcloud-notes'
    const PROJECTION_KEY = 'notesTools'
    const ANCHOR_NAME = '--dsh-notes-info-anchor'

    const dictionaries = {
      en: {
        label: 'Notes',
        failed: 'Could not change the notes setting. Try again: {message}',
        infoLabel: 'About notes',
        'tooltip.unconfigured': 'Notes are off until the plugin is configured: set baseUrl and username in the nextcloud-notes plugin config (a higher patch layer, for example the profile\'s cordis.patch.yml) and resolve the password from the host environment (for example password: !!js "process.env.NOTES_PASSWORD"), then restart DSH.',
        'tooltip.account': 'Nextcloud notes account: {account}',
      },
      ru: {
        label: 'Заметки',
        failed: 'Не удалось изменить настройку заметок. Повторите попытку: {message}',
        infoLabel: 'О заметках',
        'tooltip.unconfigured': 'Заметки выключены, пока плагин не настроен: заполните baseUrl и username в конфиге плагина nextcloud-notes (в патче более высокого уровня, например в cordis.patch.yml профиля) и резолвните пароль из окружения Host (например password: !!js "process.env.NOTES_PASSWORD"), затем перезапустите DSH.',
        'tooltip.account': 'Аккаунт заметок Nextcloud: {account}',
      },
    }

    /** Host icon copy (16×16 outline set, drawn at 11px like the host's info button). */
    const InfoIcon = () =>
      h('svg', { viewBox: '0 0 16 16', width: 11, height: 11, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
        h('circle', { cx: 8, cy: 8, r: 6.25 }),
        h('path', { d: 'M8 7.5v3.5' }),
        h('path', { d: 'M8 4.5v.01' }))

    /** Host-copied styles: switch row, hit target, info button, tooltip bubble. */
    const CSS = `
.dsh-notes-row{position:relative;display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:34px;padding:0 8px;border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
.dsh-notes-label{display:inline-flex;align-items:center;gap:4px;min-width:0}
.dsh-notes-info{position:relative;z-index:1;flex:none;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:none;border-radius:999px;background:transparent;color:var(--dsw-alias-label-caption);cursor:pointer;anchor-name:${ANCHOR_NAME}}
.dsh-notes-info:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
@media (hover:hover){.dsh-notes-info:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.dsh-notes-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l3);cursor:pointer}
.dsh-notes-row .dsh-notes-switch{position:static}
.dsh-notes-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary)}
.dsh-notes-switch:disabled{cursor:default;opacity:.5}
.dsh-notes-switch:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.dsh-notes-thumb{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-primary-foreground);transition:transform .12s ease}
.dsh-notes-switch[aria-checked="false"] .dsh-notes-thumb{background:var(--dsw-alias-switch-thumb)}
.dsh-notes-switch[aria-checked="true"] .dsh-notes-thumb{transform:translate(16px)}
.dsh-notes-switch::after{content:'';position:absolute;inset:0;border-radius:var(--dsw-radius-md)}
.dsh-notes-row:has(.dsh-notes-switch:focus-visible){background:var(--dsw-alias-interactive-bg-hover)}
@media (hover:hover){.dsh-notes-row:has(.dsh-notes-switch:not(:disabled)):hover{background:var(--dsw-alias-interactive-bg-hover)}}
.dsh-notes-tip{position:fixed;position-anchor:${ANCHOR_NAME};bottom:calc(anchor(top) - 6px);left:max(12px,calc(anchor(left) - 10px));top:auto;right:auto;width:max-content;max-width:min(300px,calc(100vw - 24px));z-index:1150;box-sizing:border-box;display:inline-flex;padding:3px 7px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-tooltip-bg);color:var(--dsw-alias-tooltip-label);font-size:13px;line-height:20px;white-space:pre-line;overflow-wrap:break-word;pointer-events:none;animation:dsh-notes-tip-in .15s ease}
.dsh-notes-tip[data-pinned]{pointer-events:auto}
@position-try --dsh-notes-tip-below{top:calc(anchor(bottom) + 6px);bottom:auto}
.dsh-notes-tip{position-try-fallbacks:--dsh-notes-tip-below}
@keyframes dsh-notes-tip-in{0%{opacity:0}}
`

    /** The ⓘ button with its tooltip: hover delay, focus, click-pin, Escape/outside close. */
    function InfoButton({ label, text, t }) {
      const [pinned, setPinned] = useState(false)
      const [hovered, setHovered] = useState(false)
      const timer = useRef(null)
      const buttonRef = useRef(null)
      const bubbleRef = useRef(null)
      const tooltipId = useId()
      const open = pinned || hovered

      const clearTimer = () => {
        if (timer.current !== null) {
          clearTimeout(timer.current)
          timer.current = null
        }
      }
      useEffect(() => clearTimer, [])

      useEffect(() => {
        if (!pinned) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          setPinned(false)
        }
        const onPointer = (event) => {
          const target = event.target
          if (bubbleRef.current?.contains(target) || buttonRef.current?.contains(target)) return
          setPinned(false)
        }
        document.addEventListener('keydown', onKey, true)
        document.addEventListener('pointerdown', onPointer, true)
        return () => {
          document.removeEventListener('keydown', onKey, true)
          document.removeEventListener('pointerdown', onPointer, true)
        }
      }, [pinned])

      const startHover = () => {
        clearTimer()
        timer.current = setTimeout(() => {
          timer.current = null
          setHovered(true)
        }, 300)
      }

      const button = h('button', {
        type: 'button',
        ref: buttonRef,
        className: 'dsh-notes-info',
        'aria-label': t('infoLabel'),
        'aria-describedby': open ? tooltipId : undefined,
        onPointerEnter: (event) => {
          if (event.pointerType === 'mouse' && !window.matchMedia('(any-hover: hover)').matches) return
          if (event.pointerType === 'touch') return
          startHover()
        },
        onPointerLeave: () => {
          clearTimer()
          setHovered(false)
        },
        onPointerDown: (event) => {
          if (event.pointerType === 'touch' && !pinned) setHovered(false)
        },
        onClick: () => {
          clearTimer()
          setHovered(false)
          setPinned(!pinned)
        },
        onFocus: () => { clearTimer(); setHovered(true) },
        onBlur: () => { clearTimer(); setHovered(false) },
      }, h(InfoIcon))

      return h(React.Fragment, null,
        button,
        open
          ? h('span', {
            ref: bubbleRef,
            id: tooltipId,
            className: 'dsh-notes-tip',
            role: 'tooltip',
            'data-pinned': pinned || undefined,
          }, text)
          : null)
    }

    /** The menu switch row; hidden for subagent sessions and before the view arrives. */
    function NotesModeToggle(props) {
      const addressedChild = props.useSession(snapshot => snapshot.subagent !== null)
      const listedChild = props.useSessions(state => state.byId[props.sessionId]?.origin === 'subagent')
      const view = props.useProjection(PROJECTION_KEY)
      const [pending, setPending] = useState(false)
      const child = addressedChild || listedChild
      if (child) return null
      if (view === undefined) return null
      const t = props.t
      // Locked while the account is unconfigured.
      const locked = view.ready !== true
      const disabled = pending || props.locked === true || locked
      const select = (enabled) => {
        setPending(true)
        void Promise.resolve(props.apply(enabled)).then((failure) => {
          if (failure !== null && failure !== undefined) props.reportFailure(t('failed', { message: failure }))
        }, (error) => {
          props.reportFailure(t('failed', { message: error instanceof Error ? error.message : String(error) }))
        }).finally(() => { setPending(false) })
      }
      const checked = view.enabled === true
      const tooltipText = locked
        ? t('tooltip.unconfigured')
        : t('tooltip.account', { account: typeof view.account === 'string' && view.account !== '' ? view.account : '?' })
      return h('div', { className: 'dsh-notes-row' },
        h('style', null, CSS),
        h('span', { className: 'dsh-notes-label' },
          h('span', null, t('label')),
          h(InfoButton, { label: t('infoLabel'), text: tooltipText, t })),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': checked,
          'aria-label': t('label'),
          disabled,
          className: 'dsh-notes-switch',
          onClick: () => { select(!checked) },
        },
          h('span', { className: 'dsh-notes-thumb' })))
    }


    return {
      inject: ['locale', 'remote', 'remote.commands', 'slots'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'nextcloud-notes: dictionaries')
        ctx.inject(['remote', 'remote.commands', 'slots'], (scope) => {
          scope.slots.inject('conversation.input.model.options', () => scope.slots.register({
            name: 'conversation.input.model.options',
            id: 'dsh-nextcloud-notes',
            locale: NS,
            inject: (sessionId) => ({
              // Set the pin through the host /notes command.
              apply: async (enabled) => {
                const line = enabled ? '/notes on' : '/notes off'
                const response = await scope.remote.commands.execute(sessionId, line, [])
                if (!response.ok) return response.error.message
                const execution = response.value
                if (execution === undefined || execution === null) return 'the command did not execute'
                if (execution.result?.kind === 'error') return execution.result.text
                return null
              },
            }),
          }, NotesModeToggle))
        })
      },
    }
  },
})
