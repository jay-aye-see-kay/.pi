// The edit itself, with no engine calls: export rows, validate an edited file, rebuild the conversation.
import type { SessionMessage } from 'claude-code'

type ToolUse = { tool_use_id: string; tool: string; input: Record<string, unknown> }
type ToolResult = { tool_use_id: string; isError: boolean; text: string }
type Content = { text?: string; toolUses?: ToolUse[]; toolResults?: ToolResult[] }
/** One line of the file. `opaque` rows (thinking, media) can be kept or deleted, not rewritten. */
export type Row = { id: string; role: 'user' | 'assistant'; tokens: number; opaque?: true } & Content
/** What to do with each exported row: keep, delete (null) or replace its content. */
export type Edit = { rows: Row[]; changes: Map<string, Content | null>; removed: number; modified: number; tokensSaved: number }

type Source = Pick<SessionMessage, 'role' | 'text'> & {
  readonly toolUses: readonly Readonly<ToolUse>[]
  readonly toolResults?: readonly Readonly<ToolResult>[]
}

const estimate = (content: Content) => Math.ceil(JSON.stringify(content).length / 4)
export const total = (rows: readonly Row[]) => rows.reduce((sum, row) => sum + row.tokens, 0)

export function toRow(id: string, m: Source): Row {
  const content: Content = {}
  if (m.text !== '') content.text = m.text
  if (m.toolUses.length) {
    content.toolUses = m.toolUses.map(({ tool_use_id, tool, input }) => ({ tool_use_id, tool, input }))
  }
  if (m.toolResults?.length) {
    content.toolResults = m.toolResults.map(({ tool_use_id, isError, text }) => ({ tool_use_id, isError, text }))
  }
  const isOpaque = Object.keys(content).length === 0
  return { id, role: m.role, tokens: estimate(content), ...(isOpaque ? { opaque: true as const } : {}), ...content }
}

export function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>]
  const keys = Object.keys(x)
  return keys.length === Object.keys(y).length && keys.every(k => Object.hasOwn(y, k) && equal(x[k], y[k]))
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

function rewritten(row: Row, edited: Record<string, unknown>): Content {
  const { text, toolResults, tokens: _, ...rest } = edited
  const { text: oldText, toolResults: oldResults, tokens: __, ...oldRest } = row
  if (!equal(rest, oldRest)) throw new Error(`${row.id}: only text and toolResults[].text can change`)

  const content: Content = row.toolUses ? { toolUses: row.toolUses } : {}
  if (oldText === undefined ? text !== undefined : !isText(text)) {
    throw new Error(`${row.id}: text must stay ${oldText === undefined ? 'absent' : 'nonempty; delete the row to remove it'}`)
  }
  if (isText(text)) content.text = text

  if (oldResults === undefined ? toolResults !== undefined : !Array.isArray(toolResults) || toolResults.length !== oldResults.length) {
    throw new Error(`${row.id}: keep the same toolResults`)
  }
  if (oldResults) {
    content.toolResults = oldResults.map((old, i) => {
      const result = (toolResults as unknown[])[i] as ToolResult | null
      if (!equal({ ...result, text: '' }, { ...old, text: '' })) throw new Error(`${row.id}: only the text of a tool result can change`)
      if (result?.text !== old.text && !isText(result?.text)) throw new Error(`${row.id}: a tool result needs nonempty text`)
      return { ...old, text: result!.text }
    })
  }
  return content
}

/** Every call keeps its result and every result its call. A call with no result yet is still running. */
function checkPairs(before: readonly Row[], after: readonly Content[]) {
  const calls = (rows: readonly Content[]) => new Set(rows.flatMap(r => r.toolUses?.map(u => u.tool_use_id) ?? []))
  const results = (rows: readonly Content[]) => new Set(rows.flatMap(r => r.toolResults?.map(u => u.tool_use_id) ?? []))
  const [callsBefore, resultsBefore, callsAfter, resultsAfter] = [calls(before), results(before), calls(after), results(after)]
  for (const id of callsBefore) {
    if (!resultsBefore.has(id) && !callsAfter.has(id)) throw new Error(`Keep tool call ${id}: it has no result yet`)
    if (resultsBefore.has(id) && callsAfter.has(id) !== resultsAfter.has(id)) {
      throw new Error(`Remove tool call ${id} and its result together`)
    }
  }
}

export function plan(rows: Row[], jsonl: string): Edit {
  const lines = jsonl.split('\n').flatMap((line, i) => {
    if (!line.trim()) return []
    let value: unknown
    try { value = JSON.parse(line) } catch { throw new Error(`Invalid JSON on line ${i + 1}`) }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`Expected an object on line ${i + 1}`)
    return [value as Record<string, unknown>]
  })
  if (!lines.length) throw new Error('Empty file; keep at least one message')

  const changes: Edit['changes'] = new Map()
  let next = 0, removed = 0, saved = 0
  for (const row of rows) {
    const edited = lines[next]?.id === row.id ? lines[next++] : undefined
    if (!edited) {
      changes.set(row.id, null)
      removed++
      saved += row.tokens
    } else if (!equal({ ...edited, tokens: row.tokens }, row)) {
      const content = rewritten(row, edited)
      changes.set(row.id, content)
      saved += row.tokens - estimate(content)
    }
  }
  // Rows are consumed in order, so anything left over is unknown, repeated or out of place.
  if (next !== lines.length) throw new Error(`Unknown, duplicate or reordered row: ${String(lines[next]?.id)}`)
  if (!changes.size) throw new Error('No changes to apply')
  checkPairs(rows, apply(rows, changes))
  return { rows, changes, removed, modified: changes.size - removed, tokensSaved: saved }
}

const apply = (rows: readonly Row[], changes: Edit['changes']): Content[] =>
  rows.flatMap(row => {
    const change = changes.get(row.id)
    return change === null ? [] : [change ?? row]
  })

/** The conversation may have grown since the export, but what was exported must still be its start. */
export function checkUnchanged(rows: readonly Row[], current: readonly Row[]) {
  if (rows.length > current.length || rows.some((row, i) => !equal(row, current[i]))) {
    throw new Error('the conversation no longer matches the export; run context_get again')
  }
}

/** The new conversation: untouched messages as the engine's own, rewritten ones without a handle. */
export function rebuild(edit: Edit, messages: readonly SessionMessage[]): SessionMessage[] {
  const current = messages.map(m => {
    if (m.handle === undefined) throw new Error('a message came without a handle')
    return toRow(m.handle, m)
  })
  checkUnchanged(edit.rows, current)
  checkPairs(current, apply(current, edit.changes))
  return messages.flatMap(m => {
    const change = edit.changes.get(m.handle!)
    if (change === null) return []
    if (!change) return [m]
    const { text = '', toolUses = [], toolResults } = change
    return [{ role: m.role, text, toolUses, ...(toolResults ? { toolResults } : {}) }]
  })
}
