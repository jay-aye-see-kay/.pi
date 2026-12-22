import { expect, test } from 'claude-code/testing'

test('a compaction it did not queue goes on to the engine', async ($, on) => {
  let ran = 0
  on('session.compact', (_, e) => (ran++, { messages: e.messages }))
  const result = await $.session.compact({ trigger: 'plugin', messages: [{ role: 'user', text: 'hi', toolUses: [], handle: 'a' }] } as never)
  expect(ran).toBe(1)
  expect(result.skip).toBeUndefined()
})

test('a marked /compact with nothing queued is skipped, never summarized', async ($, on) => {
  let ran = 0
  on('session.compact', (_, e) => (ran++, { messages: e.messages }))
  const messages = [{ role: 'user', text: 'hi', toolUses: [], handle: 'a' }]
  const marked = await $.session.compact({ trigger: 'manual', instructions: 'context-edit:stale', messages } as never)
  expect(marked.skip).toMatch(/no context edit/)
  expect(ran).toBe(0)
  await $.session.compact({ trigger: 'manual', instructions: 'keep the plan', messages } as never)
  expect(ran).toBe(1)
})
