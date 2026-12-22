import type { EngineInterface, Register } from 'claude-code'
import { checkUnchanged, plan, rebuild, toRow, total, type Edit, type Row } from './edit'
import { createReminder } from './reminder'

const GET = 'mcp__context-edit__context_get'
const UPDATE = 'mcp__context-edit__context_update'
const MAX_ROWS = 4096 // the most $.session.messages returns
const MAX_ATTEMPTS = 3
const MARKER = 'context-edit:'

const GUIDANCE = 'Prefer finishing work over housekeeping. Consider a substantial edit when changing direction, replanning or leaving a large investigation behind. Preserve requirements, decisions, rationale and unresolved questions. Small edits rarely justify invalidating the prompt cache from the first change onward.'

type Export = { dir: string; path: string; rows: Row[] }
let exported: Export | undefined
/** `marker` names this edit's own /compact; `outcome` is what the session.compact hook did with it. */
type Job = { edit: Edit; attempts: number; marker: string; outcome?: 'applied' | { skip: string } }
let pending: Job | undefined
let isInteractive = true

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Whether this mod asked for the compaction: such a one must never go on to the engine's summary. */
const isOwn = (
  $: EngineInterface,
  e: { trigger: string; instructions?: string },
  next: { origin: { plugin: string } },
) => (e.trigger === 'plugin' ? next.origin.plugin === $.plugin.name : e.instructions?.startsWith(MARKER) === true)

async function currentRows($: EngineInterface): Promise<Row[]> {
  const messages = await $.session.messages({ last: MAX_ROWS })
  if (!Array.isArray(messages)) throw new Error(messages.deny)
  if (messages.length >= MAX_ROWS) throw new Error(`Conversations of ${MAX_ROWS} or more messages can't be edited; use /compact`)
  return messages.map(m => {
    if (m.uuid === undefined) throw new Error('a message came without an ID')
    return toRow(m.uuid, m)
  })
}

async function discardExport($: EngineInterface) {
  const old = exported
  exported = undefined
  if (!old) return
  await $.fs.remove(old.path).catch(() => {})
  await $.fs.remove(old.dir).catch(() => {})
}

async function readExport($: EngineInterface, path: string) {
  const { kind, isLink } = await $.fs.stat(path)
  if (kind !== 'file' || isLink) throw new Error('Expected the regular file context_get wrote')
  return $.fs.read(path)
}

export const register: Register = on => {
  const remind = createReminder()

  on('session.start', async ($, e, next) => {
    isInteractive = e.isInteractive
    await $.tool.register({
      name: 'context_get',
      title: 'Export context',
      description: `Export this conversation to a private JSONL file, one message per line, so you can edit your own context. ${GUIDANCE}

Inspect sizes first (jq -s 'sort_by(-.tokens)[:10][]|{id,role,tokens}' FILE); don't read the whole file back. Edit it in place, then call context_update with the same path. Delete lines, or replace text and toolResults[].text with shorter text. Keep the order, IDs and all other fields. Remove a tool call and its result together, or shorten the result instead. Opaque rows (thinking, media) can be kept or deleted. Rewriting a message that has an image drops the image. System reminders and slash commands are not listed. Replaces any earlier export.`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'context_update',
      title: 'Edit context',
      description: 'Validate the edited file from context_get and queue the edit. It is applied when this turn ends; messages added after the export are kept.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'The path context_get returned' } },
        required: ['path'],
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.command.register({
      name: 'context-edit',
      description: 'Ask Claude to trim its own context',
      argumentHint: '[instructions]',
    })
    return next(e)
  })

  on('command.run', { command: 'context-edit' }, ($, e) => {
    const text = `Perform a selective context edit now using context_get and context_update. ${e.args.trim()}`.trim()
    // Once this hook has returned: submitted from inside it, the prompt is refused.
    $.clock.after(50, () => $.prompt.submit({ text, asUser: true }).catch(error => $.ui.toast(reason(error))))
    return {}
  })

  on('tool.run', { tool: GET }, async ($, e) => {
    try {
      if (e.agentId !== undefined) throw new Error('Only the main conversation can be edited')
      if (pending) throw new Error('An edit is already queued for the end of this turn')
      const rows = await currentRows($)
      await discardExport($)
      const base = (await $.session.info()).scratchpadDir ?? (await $.env.get('TMPDIR')) ?? '/tmp'
      const dir = `${base.replace(/\/$/, '')}/context-edit-${crypto.randomUUID()}`
      const path = `${dir}/context.jsonl`
      exported = { dir, path, rows }
      await $.fs.write(path, rows.map(row => JSON.stringify(row) + '\n').join(''))
      const { context } = await $.session.usage()
      return { result: JSON.stringify({ path, messages: rows.length, estimatedTokens: total(rows), contextWindow: context.window }) }
    } catch (error) {
      return { deny: `context_get: ${reason(error)}` }
    }
  })

  on('tool.run', { tool: UPDATE }, async ($, e) => {
    try {
      if (e.agentId !== undefined) throw new Error('Only the main conversation can be edited')
      if (!exported || e.path !== exported.path) throw new Error('Unknown or expired export; use the path from the latest context_get')
      const edit = plan(exported.rows, await readExport($, exported.path))
      checkUnchanged(edit.rows, await currentRows($))
      pending = { edit, attempts: 0, marker: MARKER + crypto.randomUUID() }
      await discardExport($)
      const { removed, modified, tokensSaved } = edit
      return { result: JSON.stringify({ status: 'queued for the end of this turn', removed, modified, estimatedTokensSaved: tokensSaved }) }
    } catch (error) {
      return { deny: `context_update: ${reason(error)}` }
    }
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined || !pending) return done
    if (e.reason === 'aborted') {
      pending = undefined
      $.ui.toast('Context edit dropped: the turn was interrupted')
      return done
    }
    const job = pending
    job.attempts++
    // Compact from here, directly: made from a timer or after a sleep, the call would skip this mod's
    // own session.compact hook and run a normal summary. The engine waits for idle itself.
    // Headless and SDK sessions refuse $.session.compact, so there it goes through /compact.
    const compacted: Promise<unknown> = isInteractive
      ? $.session.compact()
      : $.command.run({ command: 'compact', args: job.marker })
    const applied = compacted.then(
      () => {
        if (pending === job) pending = undefined
        if (typeof job.outcome === 'object') return $.ui.toast(`Context edit not applied: ${job.outcome.skip}`)
        if (!job.outcome) return $.ui.toast('Context edit not applied: its compaction never reached this mod')
        const { removed, modified, tokensSaved } = job.edit
        $.ui.log(`✂ Context edited · ${removed} removed · ${modified} rewritten · ~${tokensSaved.toLocaleString('en')} tokens saved`)
      },
      error => {
        // Nothing ran, for instance because another turn had started: try again after that one.
        if (pending === job && job.attempts < MAX_ATTEMPTS) return
        if (pending === job) pending = undefined
        $.ui.toast(`Context edit not applied: ${reason(error)}`)
      },
    )
    $.session.waitUntil(applied, { label: 'context edit' })
    return done
  })

  on('session.compact', { trigger: ['plugin', 'manual'] }, ($, e, next) => {
    if (!isOwn($, e, next)) return next(e) // the person's /compact, or another mod's
    const job = pending
    if (!job || e.agentId !== undefined || (e.trigger === 'manual' && e.instructions !== job.marker)) {
      return { skip: 'no context edit is queued' }
    }
    try {
      const messages = rebuild(job.edit, e.messages)
      job.outcome = 'applied'
      return { messages }
    } catch (error) {
      job.outcome = { skip: reason(error) }
      return job.outcome
    }
  }).catch(($, e, next) => {
    if (!isOwn($, e, next)) return next(e)
    const outcome = { skip: 'the rebuilt conversation was refused' }
    if (pending) pending.outcome = outcome
    return outcome
  })

  on('session.measure', async ($, e, next) => {
    const { tokens, window } = e.context
    const text = tokens !== undefined && window ? remind(tokens, window) : undefined
    if (text) await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    pending = undefined
    await discardExport($)
    return next(e)
  })
}
