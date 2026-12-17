// @vitest-environment jsdom
// Keep-warm contract (pre-reply click): Realtek/Windows pops the output device
// awake when the first stream opens after idle, landing a click right before
// every utterance. A silent running context pins the stream open; it must
// exist at module load, stay silent, survive stopVoicePlayback, and never be
// created twice. The stub must be in place at import, so it is hoisted.

import { describe, expect, it, vi } from 'vitest'

// The stub must be in place at import, so the whole class is hoisted.
const FakeAudioContext = vi.hoisted(() => {
  class FakeAudioContext {
    static instances: FakeAudioContext[] = []

    closed = false
    sampleRate = 48_000
    state = 'running'
    destination = {}

    close = vi.fn(() => {
      this.closed = true

      return Promise.resolve()
    })
    resume = vi.fn(() => Promise.resolve())
    createBuffer = vi.fn((_channels: number, length: number, rate: number) => ({
      duration: length / rate
    }))
    createGain = vi.fn(() => ({ connect: vi.fn(), gain: { value: 1 } }))
    createBufferSource = vi.fn(() => ({
      buffer: null as unknown,
      loop: false,
      connect: vi.fn(),
      start: vi.fn()
    }))

    constructor() {
      FakeAudioContext.instances.push(this)
    }
  }

  return FakeAudioContext
})

vi.stubGlobal('AudioContext', FakeAudioContext)

const { ensureAudioEngineWarm, stopVoicePlayback } = await import('./voice-playback')

describe('audio engine keep-warm (pre-reply click)', () => {
  it('warms one silent context at module load', () => {
    const keeper = FakeAudioContext.instances[0]

    expect(keeper).toBeTruthy()
    expect(keeper.closed).toBe(false)
    expect(keeper.createBufferSource).toHaveBeenCalledTimes(1)

    const source = keeper.createBufferSource.mock.results[0].value as { loop: boolean, start: () => void }

    expect(source.loop).toBe(true)
    expect(source.start).toHaveBeenCalled()

    const sink = keeper.createGain.mock.results[0].value as { gain: { value: number } }

    expect(sink.gain.value).toBe(0)
  })

  it('is idempotent and revives a parked context instead of stacking one', () => {
    const before = FakeAudioContext.instances.length

    expect(ensureAudioEngineWarm()).toBe(FakeAudioContext.instances[0])
    expect(FakeAudioContext.instances.length).toBe(before)

    FakeAudioContext.instances[0].state = 'suspended'

    expect(ensureAudioEngineWarm()).toBe(FakeAudioContext.instances[0])
    expect(FakeAudioContext.instances[0].resume).toHaveBeenCalled()
    expect(FakeAudioContext.instances.length).toBe(before)
  })

  it('survives stopVoicePlayback: a barge-in must not close the warm stream', async () => {
    stopVoicePlayback()

    expect(FakeAudioContext.instances[0].closed).toBe(false)
  })
})
