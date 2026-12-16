// Offline coverage of the saved detector. The deployed plugin has no import.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { LaunchSilenceDetector } from '../src/silence-detector.ts'

test('live entry point does not load silence detection or expose automatic submission', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(main, /silence-detector|LaunchSilenceDetector|AUTO_SEND_SILENCE_MS|Auto-send|Tap to send/)
})

for (const bluetooth of [false, true]) {
  const label = bluetooth ? 'saved BT detector' : 'saved G2 detector'
  function fixture() {
    const detector = new LaunchSilenceDetector(bluetooth)
    let clock = 1000
    return {
      gap(ms) { clock += ms },
      feed(db, ms, dc = 0) {
        const pcm = Buffer.alloc(640)
        const a = Math.round(32768 * 10 ** (db / 20))
        for (let i = 0; i < 320; i++) pcm.writeInt16LE(dc + (i % 2 ? -a : a), i * 2)
        let detected = false
        for (let left = ms; left > 0; left -= 20) {
          clock += 20
          const ready = bluetooth ? detector.pushLevels([db], clock) : detector.push(pcm, clock)
          detected ||= ready
        }
        return detected
      },
    }
  }

  test(label + ' preserves the initial speech floor and six-second boundary', () => {
    const f = fixture()
    assert.equal(f.feed(-45, 400), false)
    assert.equal(f.feed(-80, 6500, 3000), false)
    assert.equal(f.feed(-42, 200), false)
    assert.equal(f.feed(-80, 5980), false)
    assert.equal(f.feed(-80, 20), true)
  })

  for (const [db, ms, reset] of [[-32, 180, false], [-45, 180, false], [-45, 200, true], [-47, 500, false]]) {
    test(label + ' preserves the resume threshold at ' + db + ' dBFS for ' + ms + ' ms', () => {
      const f = fixture()
      f.feed(-20, 400)
      f.feed(-80, 5400)
      assert.equal(f.feed(db, ms), false)
      assert.equal(f.feed(-80, 600), !reset)
      if (reset) {
        assert.equal(f.feed(-80, 5380), false)
        assert.equal(f.feed(-80, 20), true)
      }
    })
  }

  test(label + ' keeps brief bursts separate and discards quiet time across gaps', () => {
    const f = fixture()
    f.feed(-20, 400)
    f.feed(-80, 5000)
    f.gap(700)
    f.feed(-80, 5000)
    f.feed(-20, 100)
    f.feed(-80, 20)
    f.feed(-20, 100)
    assert.equal(f.feed(-80, 960), false)
    assert.equal(f.feed(-80, 20), true)
  })
}
