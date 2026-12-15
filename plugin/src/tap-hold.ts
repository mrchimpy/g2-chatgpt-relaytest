// Timing-only recognizer; no SDK or microphone side effects.
export const TAP_HOLD_WINDOW_MS = 750

export class TapHoldExit {
  private tappedAt: number | null = null

  tap(now: number): void {
    this.tappedAt = now
  }

  reset(): void {
    this.tappedAt = null
  }

  consumeHold(now: number): boolean {
    const tappedAt = this.tappedAt
    this.reset()
    return tappedAt !== null && now >= tappedAt && now - tappedAt <= TAP_HOLD_WINDOW_MS
  }
}
