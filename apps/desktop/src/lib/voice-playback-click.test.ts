// @vitest-environment jsdom
// The click before speech. Windows/Realtek pops the output device when an audio
// stream opens, so a reply that opens its OWN AudioContext pays that pop right
// before its first sample — the loud click heard just before Hermes starts
// talking. The pinned context (`ensureAudioEngineWarm`) exists to hold the
// stream open; these tests pin that the streamed path actually rides it instead
// of opening and closing one per utterance, and that a barge-in still cuts sound
// without tearing the pinned stream down. The talk-over mute is the second
// click of the same moment: stepping the gain jumps a full scale in one sample.

import type * as SharedTypes from '@hermes/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as VoicePlayback from './voice-playback'

const gateway = vi.hoisted(() => {
  let nextUrl: string | null = 'ws://gateway.test/api/ws'

  return {
    currentUrl: () => nextUrl,
    setNextUrl: (url: string | null) => {
      nextUrl = url
    }
  }
})

vi.mock('@hermes/shared', async importOriginal => {
  const actual = await importOriginal<typeof SharedTypes>()

  return {
    ...actual,
    resolveGatewayWsUrl: async () => gateway.currentUrl()
  }
})

vi.mock('@/hermes', () => ({
  getApiRequestProfile: () => null,
  getApiRequestConnection: () => null,
  speakText: vi.fn(async () => ({ data_url: 'data:audio/mpeg;base64,AAAA', mime_type: 'audio/mpeg', ok: true }))
}))

class FakeSocket {
  static readonly OPEN = 1
  static instances: FakeSocket[] = []

  binaryType = 'blob'
  readyState = 0
  sent: string[] = []

  close = vi.fn(() => {
    this.readyState = 3
  })
  send = vi.fn((data: string) => {
    this.sent.push(data)
  })

  onopen: (() => void) | null = null
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor(_url: string) {
    FakeSocket.instances.push(this)
  }

  serverOpen() {
    this.readyState = FakeSocket.OPEN
    this.onopen?.()
  }

  serverFrame(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  serverPcm(bytes: number) {
    this.onmessage?.({ data: new ArrayBuffer(bytes) })
  }
}

interface FakeSource {
  buffer: unknown
  connect: (node: unknown) => void
  start: (when?: number) => void
  stop: () => void
  onended: null | (() => void)
}

interface FakeGain {
  connect: (node: unknown) => void
  gain: {
    value: number
    cancelAndHoldAtTime: (t: number) => void
    cancelScheduledValues: (t: number) => void
    linearRampToValueAtTime: (value: number, t: number) => void
    setValueAtTime: (value: number, t: number) => void
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = []

  closed = false
  currentTime = 0
  destination = {}
  state = 'running'

  readonly createBuffer = vi.fn((_channels: number, length: number, rate: number) => ({
    duration: length / rate,
    getChannelData: () => new Float32Array(length)
  }))
  readonly createGain = vi.fn(() => {
    const gain = {
      value: 1,
      // Every scheduling call recorded; the module under test must move the gain
      // with a ramp, so an assertion can tell a ramp from a one-sample step.
      cancelAndHoldAtTime: vi.fn(),
      cancelScheduledValues: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
      setValueAtTime: vi.fn()
    }
    const node = { connect: vi.fn(), context: this, gain }

    return node
  })
  readonly createBufferSource = vi.fn(() => {
    const source: FakeSource = {
      buffer: null,
      connect: vi.fn(),
      onended: null,
      start: vi.fn(),
      stop: vi.fn()
    }

    return source
  })
  readonly close = vi.fn(() => {
    this.closed = true
    this.state = 'closed'

    return Promise.resolve()
  })
  readonly resume = vi.fn(() => Promise.resolve())

  constructor() {
    FakeAudioContext.instances.push(this)
  }
}

describe('the click before speech', () => {
  let playback: typeof VoicePlayback
  let state: { get(): { status: string }; set(next: unknown): void }

  async function liveSession() {
    const session = await playback.startSpeechStream({ source: 'voice-conversation' })

    if (!session) {
      throw new Error('expected a live speech stream')
    }

    return session
  }

  /** A streaming reply that has begun producing audio, with its socket. */
  async function speakingSession() {
    const session = await liveSession()
    const ws = FakeSocket.instances[FakeSocket.instances.length - 1]

    ws.serverOpen()
    ws.serverFrame({ type: 'start', sample_rate: 24_000 })
    ws.serverPcm(64)

    return { session, ws }
  }

  beforeEach(async () => {
    vi.useFakeTimers()
    FakeSocket.instances = []
    FakeAudioContext.instances = []
    gateway.setNextUrl('ws://gateway.test/api/ws')
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('hermesDesktop', { getConnection: vi.fn(async () => ({ profile: 'test' })) })
    // A fresh module per case: the pinned output context is module state, and
    // these cases are exactly about how many contexts a reply is allowed to make.
    // The store comes from the same fresh graph, or the case reads a different copy.
    vi.resetModules()
    playback = await import('./voice-playback')
    state = (await import('@/store/voice-playback')).$voicePlayback as unknown as typeof state
    state.set({ audioElement: null, messageId: null, sequence: 0, source: null, status: 'idle' })
  })

  afterEach(() => {
    stopAndClean()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  function stopAndClean() {
    playback?.stopVoicePlayback()
  }

  it('every reply rides the pinned output stream instead of opening one of its own', async () => {
    const first = await speakingSession()

    expect(state.get().status).toBe('speaking')
    // Renderer start pinned the device (instances[0]); the reply rode it rather
    // than opening a second stream — which is the pop before the first sample.
    expect(FakeAudioContext.instances).toHaveLength(1)

    first.ws.serverFrame({ type: 'end' })
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(first.session.done).resolves.toBe('done')

    const second = await speakingSession()

    expect(FakeAudioContext.instances).toHaveLength(1)
    expect(FakeAudioContext.instances[0].closed).toBe(false)

    second.ws.serverFrame({ type: 'end' })
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(second.session.done).resolves.toBe('done')
    expect(FakeAudioContext.instances[0].closed).toBe(false)
  })

  it('a barge-in cuts the sound by stopping the reply’s own sources, keeping the pinned stream open', async () => {
    const keeper = sources().length
    const { session, ws } = await speakingSession()

    ws.serverPcm(64)
    ws.serverPcm(64)

    const speech = sources().slice(keeper)

    expect(speech.length).toBeGreaterThan(1)

    playback.stopVoicePlayback()

    // #91991: audio a barge-in already scheduled must not resurface on a later
    // turn. Stopping every source the session scheduled is what guarantees that
    // once the context is no longer closed to do it.
    for (const source of speech) {
      expect(source.stop).toHaveBeenCalled()
    }

    expect(ws.close).toHaveBeenCalled()
    expect(FakeAudioContext.instances.every(context => !context.closed)).toBe(true)
    expect(state.get().status).toBe('idle')
    await expect(session.done).resolves.toBe('done')
  })

  it('a talk-over mute ramps the output instead of stepping the gain', async () => {
    const { session, ws } = await speakingSession()
    // gains[0] is the warm-up sink (held at 0); gains[1] is this reply's speech output.
    const output = gains()[1]
    const now = FakeAudioContext.instances[0].currentTime

    playback.silenceVoicePlayback(true)

    expect(output.gain.cancelAndHoldAtTime).toHaveBeenCalledTimes(1)
    expect(output.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, now + 0.005)
    expect(ws.close).not.toHaveBeenCalled()

    playback.silenceVoicePlayback(false)

    expect(output.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(1, now + 0.005)

    playback.stopVoicePlayback()
    await expect(session.done).resolves.toBe('done')
  })

  function sources(): FakeSource[] {
    return FakeAudioContext.instances.flatMap(context =>
      context.createBufferSource.mock.results.map(result => result.value as FakeSource)
    )
  }

  function gains(): FakeGain[] {
    return FakeAudioContext.instances.flatMap(context =>
      context.createGain.mock.results.map(result => result.value as FakeGain)
    )
  }
})
