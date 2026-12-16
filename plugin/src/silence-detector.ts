// Retained for offline regression tests and future experiments. The live
// plugin never imports this module or evaluates silence while holding.
const AUTO_SEND_SILENCE_MS = 6_000

// The Even SDK supplies signed 16-bit little-endian PCM at 16 kHz. Analyze
// 20 ms windows, without changing or retaining the audio sent to the broker.
// This is an adaptive energy detector, not a speech-recognition model. Its
// conservative thresholds favor continued listening over premature submission.
const PCM_SAMPLES_PER_MS = 16
const PCM_WINDOW_MS = 20
const PCM_WINDOW_SAMPLES = PCM_SAMPLES_PER_MS * PCM_WINDOW_MS
const PCM_GAP_MS = 500
const SPEECH_ARM_MS = 200
const SPEECH_RESUME_MS = 200
const MIN_SPEECH_DBFS = -44
const MIN_RESUME_DBFS = -46
// Start with the proven G2 settings. Earbud gain can be tuned independently.
const BT_SPEECH_DBFS = -44
const BT_RESUME_DBFS = -46

export class LaunchSilenceDetector {
  private readonly speechFloor: number
  private readonly resumeFloor: number

  constructor(bluetooth = false) {
    this.speechFloor = bluetooth ? BT_SPEECH_DBFS : MIN_SPEECH_DBFS
    this.resumeFloor = bluetooth ? BT_RESUME_DBFS : MIN_RESUME_DBFS
  }

  private noiseDb = -58
  private evidenceMs = 0
  private resumeEvidenceMs = 0
  private armed = false
  private quietMs = 0
  private quietSince: number | null = null
  private lastAudioAt: number | null = null
  private samples = 0
  private sum = 0
  private sumSquares = 0

  private resetQuiet() {
    this.quietMs = 0
    this.quietSince = null
  }

  private resetWindow() {
    this.samples = this.sum = this.sumSquares = 0
  }

  private interrupt() {
    // A lost/delayed audio event is not evidence of quiet. Require a fresh,
    // continuous quiet interval after a gap, and discard incomplete windows.
    this.resetQuiet()
    this.resetWindow()
    this.evidenceMs = 0
    this.resumeEvidenceMs = 0
    this.lastAudioAt = null
  }

  audioInterrupted(now: number): boolean {
    return this.lastAudioAt !== null && now - this.lastAudioAt > PCM_GAP_MS
  }

  remainingMs(now: number): number | null {
    if (!this.armed || this.quietSince === null || this.lastAudioAt === null || this.audioInterrupted(now)) return null
    // Require both actual received quiet audio and elapsed time; timers or
    // a burst of buffered events cannot invent missing seconds of silence.
    const observedMs = Math.min(this.quietMs, Math.max(0, now - this.quietSince))
    return Math.max(0, AUTO_SEND_SILENCE_MS - observedMs)
  }

  push(pcm: Uint8Array, now: number): boolean {
    if (!pcm.length || pcm.length % 2 !== 0 || pcm.length / 2 / PCM_SAMPLES_PER_MS > PCM_GAP_MS) {
      this.interrupt()
      return false
    }
    if (this.audioInterrupted(now)) this.interrupt()
    this.lastAudioAt = now
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    const count = pcm.length / 2
    for (let i = 0; i < count; i++) {
      const sample = view.getInt16(i * 2, true) / 32768
      this.sum += sample
      this.sumSquares += sample * sample
      if (++this.samples < PCM_WINDOW_SAMPLES) continue
      const mean = this.sum / this.samples
      const variance = Math.max(1e-12, this.sumSquares / this.samples - mean * mean)
      const db = 10 * Math.log10(variance)
      this.resetWindow()

      this.observe(db, now - (count - i - 1) / PCM_SAMPLES_PER_MS)
    }
    return this.shouldSend(now)
  }

  // Bluetooth PCM stays in the companion. Each number represents exactly
  // one complete 320-sample window, even when Android reads a partial frame.
  pushLevels(levels: number[], now: number): boolean {
    if (!levels.length || levels.length > PCM_GAP_MS / PCM_WINDOW_MS ||
        levels.some(db => !Number.isFinite(db) || db < -120.01 || db > 0.01)) {
      this.interrupt()
      return false
    }
    if (this.audioInterrupted(now)) this.interrupt()
    this.lastAudioAt = now
    levels.forEach((db, i) => this.observe(db, now - (levels.length - i - 1) * PCM_WINDOW_MS))
    return this.shouldSend(now)
  }

  private observe(db: number, endAt: number) {
    const speechDb = Math.max(this.speechFloor, this.noiseDb + 12)
    const resumeDb = Math.max(this.resumeFloor, this.noiseDb + 8)
    const backgroundDb = resumeDb
    if (db < backgroundDb || (!this.armed && db < speechDb)) {
      const target = Math.max(-80, Math.min(-35, db))
      this.noiseDb += (target - this.noiseDb) * (target < this.noiseDb ? 0.05 : 0.015)
    }

    if (!this.armed) {
      if (db >= speechDb) this.evidenceMs += PCM_WINDOW_MS
      else this.evidenceMs = Math.max(0, this.evidenceMs - PCM_WINDOW_MS)
      if (this.evidenceMs >= SPEECH_ARM_MS) this.armed = true
      this.resetQuiet()
      return
    }

    if (db >= resumeDb) {
      // A breath, click or other brief loud event pauses the countdown,
      // but only 200 ms of consecutive qualifying windows resets it.
      // Do not submit while a possible speech onset is being evaluated.
      this.resumeEvidenceMs = Math.min(SPEECH_RESUME_MS, this.resumeEvidenceMs + PCM_WINDOW_MS)
      if (this.resumeEvidenceMs >= SPEECH_RESUME_MS) this.resetQuiet()
      return
    }

    // Brief activity did not qualify as resumed speech. Preserve the
    // accumulated quiet time, excluding the louder candidate windows.
    this.resumeEvidenceMs = 0
    if (this.quietSince === null) this.quietSince = endAt - PCM_WINDOW_MS
    this.quietMs += PCM_WINDOW_MS
  }

  private shouldSend(now: number): boolean {
    // Evaluate only after the entire packet. A candidate onset at the
    // deadline must either resolve as brief noise or reset the countdown.
    return this.resumeEvidenceMs === 0 && this.remainingMs(now) === 0
  }
}
