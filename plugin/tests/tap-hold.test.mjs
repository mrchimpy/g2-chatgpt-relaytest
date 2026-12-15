import test from 'node:test'
import assert from 'node:assert/strict'
import { TapHoldExit, TAP_HOLD_WINDOW_MS } from '../src/tap-hold.ts'

test('normal hold without a tap does not exit', () => {
  assert.equal(new TapHoldExit().consumeHold(500), false)
})
test('tap followed by a hold within the window exits once', () => {
  const gesture = new TapHoldExit()
  gesture.tap(100)
  assert.equal(gesture.consumeHold(600), true)
  assert.equal(gesture.consumeHold(650), false)
})
test('tap at time zero and exact boundary are recognized', () => {
  const gesture = new TapHoldExit()
  gesture.tap(0)
  assert.equal(gesture.consumeHold(TAP_HOLD_WINDOW_MS), true)
})
test('expired tap does not interfere with ordinary hold', () => {
  const gesture = new TapHoldExit()
  gesture.tap(100)
  assert.equal(gesture.consumeHold(100 + TAP_HOLD_WINDOW_MS + 1), false)
  assert.equal(gesture.consumeHold(1000), false)
})
test('intervening gesture clears the tap', () => {
  const gesture = new TapHoldExit()
  gesture.tap(100)
  gesture.reset()
  assert.equal(gesture.consumeHold(200), false)
})
test('out-of-order timestamp does not exit', () => {
  const gesture = new TapHoldExit()
  gesture.tap(100)
  assert.equal(gesture.consumeHold(99), false)
})
test('most recent tap replaces stale tap', () => {
  const gesture = new TapHoldExit()
  gesture.tap(100)
  gesture.tap(2000)
  assert.equal(gesture.consumeHold(2400), true)
})
