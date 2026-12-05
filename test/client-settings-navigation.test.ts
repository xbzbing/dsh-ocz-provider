import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SETTINGS_TABS, tabForGroup, tabForKey } from '../src/client/settings-navigation.ts'

test('validation reveals every group in its owning settings tab', () => {
  for (const group of [null, 'sources', 'scheduling', 'probe', 'exits'] as const) {
    assert.equal(tabForGroup(group), 'routing')
  }
  assert.equal(tabForGroup('usage'), 'usage')
  assert.equal(tabForGroup('headers'), 'advanced')
  assert.equal(tabForGroup('models'), 'advanced')
})

test('settings tab keyboard navigation wraps and ignores unrelated keys', () => {
  assert.deepEqual(SETTINGS_TABS, ['routing', 'usage', 'advanced'])
  assert.equal(tabForKey('advanced', 'ArrowRight'), 'routing')
  assert.equal(tabForKey('routing', 'ArrowLeft'), 'advanced')
  assert.equal(tabForKey('routing', 'ArrowRight'), 'usage')
  assert.equal(tabForKey('advanced', 'ArrowLeft'), 'usage')
  assert.equal(tabForKey('usage', 'Home'), 'routing')
  assert.equal(tabForKey('routing', 'End'), 'advanced')
  assert.equal(tabForKey('usage', 'Tab'), null)
  assert.equal(tabForKey('usage', 'Enter'), null)
})
