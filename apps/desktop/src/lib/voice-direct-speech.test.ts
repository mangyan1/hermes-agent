// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetPinnedAudioEngine } from './pinned-audio-engine'
import type { DirectTtsConfig } from './voice-client-direct'
import { openClientDirectSpeechSession } from './voice-direct-speech'

const synth = vi.hoisted(() => ({
  mp3: [] as Array<{ reject: (error: unknown) => void; resolve: () => void; text: string }>,
  pcm: [] as Array<{ push: (bytes: number) => void; end: () => void; text: string }>
}))

vi.mock('./voice-client-direct', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  synthesizeSpeechClientDirect: vi.fn(
    (_tts: unknown, text: string) =>
      new Promise<ArrayBuffer>((resolve, reject) => {
        synth.mp3.push({ reject, resolve: () => resolve(new ArrayBuffer(8)), text })
      })
  ),
  streamSpeechClientDirect: vi.fn(async function* (_tts: unknown, text: string) {
    const chunks: Uint8Array[] = []
    let ended = false
    let wake = () => undefined as void

    synth.pcm.push({
      end: () => {
        ended = true
        wake()
      },
      push: bytes => {
        chunks.push(new Uint8Array(bytes))
        wake()
      },
      text
    })

    for (;;) {
      if (chunks.length) {
        yield chunks.shift()!
      } else if (ended) {
        return
      } else {
        await new Promise<void>(resolve => (wake = resolve))
      }
    }
  })
}))

class FakeAudioContext {
  static instances: FakeAudioContext[] = []
  currentTime = 0
  destination = {}
  state = 'running'
  starts: number[] = []
  /** Every source this context created, in order — index 0 is the pinned
   *  engine's silent keep-alive loop once the warm engine has been created. */
  sources: Array<{ stop: ReturnType<typeof vi.fn> }> = []
  close = vi.fn(async () => undefined)
  resume = vi.fn(async () => undefined)
  createGain = vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() }))
  createBuffer = vi.fn((_channels: number, length: number, rate: number) => ({
    duration: length / rate,
    getChannelData: () => new Float32Array(length)
  }))
  decodeAudioData = vi.fn(async () => ({ duration: 1 }))
  createBufferSource = vi.fn(() => {
    const source = {
      buffer: null,
      connect: vi.fn(),
      onended: null as null | (() => void),
      start: (at: number) => this.starts.push(at),
      stop: vi.fn()
    }

    this.sources.push(source)

    return source
  })
  constructor() {
    FakeAudioContext.instances.push(this)
  }
}

/** The pinned warm engine's keep-alive loop starts at 0; speech starts at 0.05+. */
const speechStarts = () => FakeAudioContext.instances[0].starts.filter(at => at > 0)

const mp3Tts: DirectTtsConfig = {
  api_key: 'fixture',
  base_url: 'https://tts.invalid/v1',
  min_len: 20,
  mode: 'direct',
  model: 'kokoro',
  provider: 'deepinfra',
  speed: null,
  voice: 'af_bella',
  wire: 'openai-speech'
}

const pcmTts: DirectTtsConfig = { ...mp3Tts, model: 'gpt-4o-mini-tts', provider: 'openai', voice: 'alloy' }

function host() {
  return {
    onFailure: vi.fn(),
    onFirstAudio: vi.fn(),
    output: (context: AudioContext) => context.destination,
    sounding: vi.fn(),
    track: () => () => undefined
  }
}

const flush = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', FakeAudioContext)
  // Start each case from a cold device: the pinned engine is module state.
  resetPinnedAudioEngine()
  FakeAudioContext.instances = []
  synth.mp3.length = 0
  synth.pcm.length = 0
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('client-direct speech pipelining', () => {
  it('synthesizes up to two sentences ahead while the first plays, and the next only after it ends', async () => {
    const session = openClientDirectSpeechSession(mp3Tts, host())

    session.append(
      'The first sentence is long enough. The second sentence is long enough. ' +
        'The third sentence is long enough. The fourth sentence is long enough. '
    )
    await flush()

    // N, N+1 and N+2 are all in flight before N has produced any audio.
    expect(synth.mp3.map(call => call.text)).toEqual([
      'The first sentence is long enough.',
      'The second sentence is long enough.',
      'The third sentence is long enough.'
    ])

    synth.mp3.forEach(call => call.resolve())
    await flush()
    // All three are scheduled back to back on the context clock: no gap between sentences.
    expect(speechStarts()).toEqual([0.05, 1.05, 2.05])
    expect(synth.mp3).toHaveLength(3)

    // The first sentence's audio ends at 1.05 s: only now does a fourth slot open.
    await vi.advanceTimersByTimeAsync(1_100)
    expect(synth.mp3.map(call => call.text).at(-1)).toBe('The fourth sentence is long enough.')
  })

  it('cuts the first chunk at a clause so speech starts before the sentence ends', async () => {
    const session = openClientDirectSpeechSession(mp3Tts, host())

    session.append('Right now in Lisbon, it is about eight degrees and')
    await flush()

    expect(synth.mp3.map(call => call.text)).toEqual(['Right now in Lisbon,'])

    // Later chunks stay sentence-sized.
    session.append(' cloudy, with rain later. It clears up tomorrow, says the forecast. ')
    await flush()
    expect(synth.mp3.map(call => call.text).slice(1)).toEqual([
      'it is about eight degrees and cloudy, with rain later.',
      'It clears up tomorrow, says the forecast.'
    ])
  })

  it('starts a streaming sentence on its first PCM chunk', async () => {
    const callbacks = host()
    const session = openClientDirectSpeechSession(pcmTts, callbacks)

    session.append('The weather in Lisbon is mild today. ')
    await flush()
    synth.pcm[0].push(4_800)
    await flush()

    expect(speechStarts()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(60)
    expect(callbacks.onFirstAudio).toHaveBeenCalledOnce()

    synth.pcm[0].push(4_800)
    await flush()
    expect(speechStarts()).toHaveLength(2)
  })

  it("plays a compatible server's PCM at its configured rate, not 24 kHz", async () => {
    const session = openClientDirectSpeechSession({ ...pcmTts, pcm_sample_rate: 44_100 }, host())

    session.append('The weather in Lisbon is mild today. ')
    await flush()
    synth.pcm[0].push(4_800)
    await flush()

    expect(FakeAudioContext.instances[0].createBuffer).toHaveBeenCalledWith(1, 2_400, 44_100)
  })

  it('rides the pinned warm engine instead of opening a context per reply', async () => {
    const session = openClientDirectSpeechSession(pcmTts, host())

    session.append('The weather in Lisbon is mild today. ')
    await flush()
    synth.pcm[0].push(4_800)
    await flush()

    // One context for the whole window: the reply scheduled on the engine the
    // warm-up pinned, not a fresh device stream of its own (the per-reply pop).
    expect(FakeAudioContext.instances).toHaveLength(1)
    const engine = FakeAudioContext.instances[0]

    session.finish()
    synth.pcm[0].end()
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(session.done).resolves.toBe('done')

    // The engine outlives the reply — closing it would re-arm the device pop.
    expect(engine.close).not.toHaveBeenCalled()
  })

  it("stops the reply's scheduled audio on barge-in without touching the engine", async () => {
    const stops: Array<() => void> = []
    const callbacks = {
      ...host(),
      track: vi.fn((stop: () => void) => {
        stops.push(stop)

        return () => undefined
      })
    }
    const session = openClientDirectSpeechSession(pcmTts, callbacks)

    session.append('The weather in Lisbon is mild today. ')
    await flush()
    synth.pcm[0].push(4_800)
    await flush()

    const engine = FakeAudioContext.instances[0]
    // Index 0 is the engine's silent keep-alive loop; the rest are this reply's.
    const [chunk] = engine.sources.slice(1)

    expect(chunk).toBeDefined()
    expect(chunk.stop).not.toHaveBeenCalled()

    stops[0]() // barge-in

    expect(chunk.stop).toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(500)
    await expect(session.done).resolves.toBe('done')
    expect(engine.close).not.toHaveBeenCalled()
  })

  it('reports a rejected key and falls back when nothing was spoken', async () => {
    const { TtsProviderError } = await import('./voice-client-direct')
    const callbacks = host()
    const session = openClientDirectSpeechSession(mp3Tts, callbacks)

    session.append('This reply will never be heard aloud. ')
    session.finish()
    await flush()
    const rejection = new TtsProviderError('deepinfra', 401, 'invalid api key')
    synth.mp3[0].reject(rejection)

    await expect(session.done).resolves.toBe('fallback')
    expect(callbacks.onFailure).toHaveBeenCalledWith(rejection)
  })
})
