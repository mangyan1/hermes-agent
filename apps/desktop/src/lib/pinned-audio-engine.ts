// Windows/Realtek pops the output device awake when its first stream opens
// after idle, and a reply that opens a fresh context per utterance pays that
// pop right before its first sample: the click heard before every utterance.
// One silent running context pins the output stream open for the page's
// lifetime, so every rung that schedules speech rides it instead of arming a
// fresh device stream. Lives in its own module so the rungs (voice-playback's
// stream/clip paths, voice-direct-speech's client-direct path) can share it
// without importing each other. Deliberately absent from the playback stop
// registry: a barge-in must never tear it down, and closing it would bring
// the click back.

let warmCtx: AudioContext | null = null

export function ensureAudioEngineWarm(): AudioContext | null {
  if (typeof window === 'undefined') {
    return null
  }

  if (warmCtx && warmCtx.state !== 'closed') {
    if (warmCtx.state === 'suspended') {
      void warmCtx.resume().catch(() => undefined)
    }

    return warmCtx
  }

  const Ctor =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext

  if (!Ctor) {
    return null
  }

  try {
    const context = new Ctor()

    if (context.state === 'suspended') {
      void context.resume().catch(() => undefined)
    }

    // Silent and gain-zero; the looping source only exists so platforms that
    // park silent contexts keep the stream allocated.
    const sink = context.createGain()
    sink.gain.value = 0
    sink.connect(context.destination)

    const source = context.createBufferSource()
    source.buffer = context.createBuffer(1, 128, context.sampleRate || 48_000)
    source.loop = true
    source.connect(sink)
    source.start(0)
    warmCtx = context
  } catch {
    warmCtx = null
  }

  return warmCtx
}

/** Exported for tests: drop the pinned output so a case starts from a cold
 *  device. Nothing else closes it — outliving every reply is the whole point. */
export function resetPinnedAudioEngine() {
  void warmCtx?.close().catch(() => undefined)
  warmCtx = null
}

// Warm the device at renderer start so even the session's first reply skips
// the wake-up pop. Surfaces without Web Audio (and tests that never stub the
// global) fall through the constructor guard.
ensureAudioEngineWarm()