import { describe, expect, test } from 'claude-code/testing'
import type { SessionMessage } from 'claude-code'
import { checkUnchanged, plan, rebuild, toRow, type Row } from '../hooks/edit'
import { createReminder } from '../hooks/reminder'

const call = (id: string) => ({ tool_use_id: id, tool: 'Bash', input: { command: 'ls', n: 1 } })
const CONVERSATION: SessionMessage[] = [
  { handle: 'a', role: 'user', text: 'first', toolUses: [] },
  { handle: 'b', role: 'assistant', text: '', toolUses: [] }, // thinking
  { handle: 'c', role: 'assistant', text: 'looking', toolUses: [call('t1')] },
  { handle: 'd', role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 't1', text: 'long output', isError: false }] },
  { handle: 'e', role: 'assistant', text: 'done', toolUses: [] },
  { handle: 'f', role: 'assistant', text: '', toolUses: [call('t2')] }, // still running
]
const TAIL: SessionMessage[] = [
  { handle: 'g', role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 't2', text: 'ok', isError: false }] },
  { handle: 'h', role: 'assistant', text: 'bye', toolUses: [] },
]
const rows = CONVERSATION.map(m => toRow(m.handle!, m))
const file = (list: unknown[]) => list.map(r => JSON.stringify(r)).join('\n') + '\n'
const without = (...ids: string[]) => rows.filter(r => !ids.includes(r.id))
const change = (id: string, edit: (r: Row) => unknown) => rows.map(r => (r.id === id ? edit(structuredClone(r)) : r))
const refuses = (list: unknown[], why: RegExp) => expect(() => plan(rows, file(list))).toThrow(why)

describe('plan', () => {
  test('refuses an edit that is not one', async () => {
    refuses(rows, /No changes/)
    refuses([], /Empty/)
    expect(() => plan(rows, '{oops')).toThrow(/Invalid JSON on line 1/)
    refuses([...without('e'), null], /Expected an object/)
  })
  test('refuses reordered, unknown and duplicate rows', async () => {
    const [a, b, ...rest] = rows
    refuses([b, a, ...rest], /reordered/)
    refuses([...rows, { ...a, id: 'zz' }], /Unknown/)
    refuses([a, a, b, ...rest], /duplicate/)
  })
  test('refuses metadata changes', async () => {
    refuses(change('a', r => ({ ...r, role: 'assistant' })), /only text/)
    refuses(change('a', r => ({ ...r, extra: 1 })), /only text/)
    refuses(change('c', r => ({ ...r, toolUses: [{ ...call('t1'), input: {} }] })), /only text/)
    refuses(change('d', r => ({ ...r, toolResults: [{ ...r.toolResults![0]!, isError: true }] })), /only the text/)
    refuses(change('d', r => ({ ...r, toolResults: [] })), /same toolResults/)
    refuses(change('b', r => ({ ...r, text: 'invented' })), /absent/)
    refuses(change('a', r => ({ ...r, text: ' ' })), /nonempty/)
  })
  test('refuses orphaned calls and results, and removing a running call', async () => {
    refuses(without('c'), /t1 and its result together/)
    refuses(without('d'), /t1 and its result together/)
    refuses(without('f'), /no result yet/)
  })
  test('ignores tokens and key order', async () => {
    const shuffled = change('c', r => Object.fromEntries(Object.entries({ ...r, tokens: 0 }).reverse()))
    refuses(shuffled, /No changes/)
  })
})

describe('rebuild', () => {
  test('keeps handles and the tail, omits deleted rows, rebuilds rewritten ones', async () => {
    const edited = change('d', r => ({ ...r, toolResults: [{ ...r.toolResults![0]!, text: 'short' }] })).filter(r => (r as Row).id !== 'a')
    const edit = plan(rows, file(edited))
    expect([edit.removed, edit.modified]).toEqual([1, 1])
    const out = rebuild(edit, [...CONVERSATION, ...TAIL])
    expect(out.map(m => m.handle)).toEqual(['b', 'c', undefined, 'e', 'f', 'g', 'h'])
    expect(out[2]).toEqual({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 't1', isError: false, text: 'short' }] })
  })
  test('rejects a conversation that changed', async () => {
    const edit = plan(rows, file(without('a')))
    expect(() => rebuild(edit, CONVERSATION.slice(1))).toThrow(/no longer matches/)
    expect(() => rebuild(edit, CONVERSATION.map(m => (m.handle === 'e' ? { ...m, text: 'x' } : m)))).toThrow(/no longer matches/)
    expect(() => checkUnchanged(rows, rows.slice(0, 2))).toThrow(/no longer matches/)
  })
})

test('reminds every 100k, once at 85%, and re-arms after a reduction', async () => {
  const remind = createReminder()
  const seen = [50, 101, 150, 201, 849, 851, 880, 901, 300, 250, 299, 301].map(k => remind(k * 1000, 1_000_000) !== undefined)
  expect(seen).toEqual([false, true, false, true, true, true, false, true, false, false, false, true])
  const small = createReminder()
  expect([90, 171, 180, 60, 171].map(k => small(k * 1000, 200_000) !== undefined)).toEqual([false, true, false, false, true])
})
