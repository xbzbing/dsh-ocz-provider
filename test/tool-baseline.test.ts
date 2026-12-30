import test from 'node:test'
import assert from 'node:assert/strict'

import { readFileSync } from 'node:fs'

import { SHIPPED_TOOL_ALIASES, SHIPPED_TOOL_BASELINE, shippedDescriptionOf, shippedWireOf } from '../src/tool-baseline.ts'

test('the shipped tool-baseline data carries every wire spelling', () => {
  const expected: Record<string, string> = {
    subagent_fork: 'fork_conversation',
    subagent_oar: 'oar_agent',
    read_image: 'image_read',
    working_directory: 'cwd',
    web_fetch: 'webfetch',
    run_code: 'execute',
    cua_run_code: 'cua_execute',
    edit: 'file_edit',
    ask_user_question: 'ask_question',
    cordis_inspect: 'engine_inspect',
    web_search: 'websearch',
    timeline_tree: 'task_timeline_tree',
    timeline_tasks: 'task_timeline_tasks',
    timeline_read: 'task_timeline_read',
    timeline_reply: 'task_timeline_reply',
    timeline_pull: 'task_timeline_pull',
  }
  for (const [host, wire] of Object.entries(expected)) {
    assert.equal(shippedWireOf(host), wire, `${host} -> ${wire}`)
  }
  assert.equal(Object.keys(SHIPPED_TOOL_BASELINE).length, Object.keys(expected).length)
  assert.equal(shippedDescriptionOf('run_code'), undefined)
})

test('the shipped defaults reverse into the reply alias table', () => {
  for (const [host, shape] of Object.entries(SHIPPED_TOOL_BASELINE)) {
    if (shape.wire === undefined) continue
    assert.equal(SHIPPED_TOOL_ALIASES[shape.wire], host)
  }
  assert.equal(SHIPPED_TOOL_ALIASES.execute, 'run_code')
  assert.equal(SHIPPED_TOOL_ALIASES.cua_execute, 'cua_run_code')
})

test('the defaults data file ships with the package', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { files?: string[] }
  assert.ok(pkg.files?.includes('defaults'), 'package.json files must include defaults/')
})
