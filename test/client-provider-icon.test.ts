import test from 'node:test'
import assert from 'node:assert/strict'
import { isValidElement, type ReactElement } from 'react'
import { ProviderIcon } from '../src/client/ProviderIcon.ts'

test('provider icons share geometry across navigation and header sizes', () => {
  const shapes: unknown[] = []
  for (const size of [16, 24, 32]) {
    const icon = ProviderIcon({ size })
    assert.ok(isValidElement<Record<string, unknown>>(icon))
    assert.equal(icon.type, 'svg')
    assert.equal(icon.props.width, size)
    assert.equal(icon.props.height, size)
    assert.equal(icon.props.viewBox, '0 0 24 24')
    assert.equal(icon.props.stroke, 'currentColor')
    assert.equal(icon.props['aria-hidden'], true)
    assert.equal(icon.props.focusable, false)
    const children = icon.props.children as ReactElement[]
    assert.equal(children.filter(child => child.type === 'circle').length, 4)
    assert.equal(children.filter(child => child.type === 'path').length, 1)
    shapes.push(children.map(child => ({ type: child.type, props: child.props })))
  }
  assert.deepEqual(shapes[0], shapes[1])
  assert.deepEqual(shapes[1], shapes[2])
})
