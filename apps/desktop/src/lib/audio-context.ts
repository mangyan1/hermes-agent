// One AudioContext for the app's synthesized UI cues (wake chime,
// turn-completion sound, thinking blips). Browsers cap how many contexts a
// page may open, and these cues are short oscillator bursts that need no
// isolation from each other, so they share one instead of each holding its
// own. That one is the pinned warm engine when it exists: a cue that created
// its own context paid the output-device wake pop at its first sound — a
// click heard right before the reply's speech. Nothing closes it — it lives
// for the window.

import { ensureAudioEngineWarm } from './pinned-audio-engine'

let ctx: AudioContext | null = null

/** The shared AudioContext, or null where WebAudio is unavailable. */
export function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') {
    return null
  }

  try {
    const pinned = ensureAudioEngineWarm()

    if (pinned) {
      return pinned
    }

    if (!ctx) {
      const Ctor =
        window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext

      if (!Ctor) {
        return null
      }

      ctx = new Ctor()
    }

    // Autoplay policies can leave the context suspended until a gesture; a
    // resume() here recovers it once the user has interacted with the window.
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined)
    }

    return ctx
  } catch {
    return null
  }
}
