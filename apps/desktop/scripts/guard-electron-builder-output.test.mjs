import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vitest'
import { installedAppsIn, refuseLivePack } from './guard-electron-builder-output.mjs'

/**
 * electron-builder cleans its output dir before it packs. A pack aimed at the config default
 * (`release/`) therefore deletes the installed app before anything exists to replace it with, and
 * an interrupted pack leaves the user with no app at all. The updater stages elsewhere; a hand-run
 * `pnpm run builder` must be refused rather than destroy the only copy of the app.
 */

/** A desktop dir shaped like hers: config with `directories.output`, and a pack under it. */
function fakeDesktop({ output = 'release', live = true, withApp = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'builder-output-guard-'))
  const app = path.join(root, 'apps/desktop')
  fs.mkdirSync(app, { recursive: true })
  fs.writeFileSync(path.join(app, 'electron-builder.config.cjs'),
    `module.exports = { directories: { output: ${JSON.stringify(output)} } }\n`)
  if (live) {
    // Windows packs `win-unpacked/Hermes.exe`; macOS packs `mac-arm64/Hermes.app/Contents/MacOS/Hermes`.
    const packed = path.join(app, output, withApp ? 'mac-arm64' : 'win-unpacked')
    const payload = withApp ? path.join(packed, 'Hermes.app/Contents/MacOS') : packed
    fs.mkdirSync(payload, { recursive: true })
    fs.writeFileSync(path.join(payload, withApp ? 'Hermes' : 'Hermes.exe'), 'MZ')
  }
  return { root, app, output: path.join(app, output) }
}

test('a raw pack that would wipe an installed app is refused, naming the staged command', () => {
  const desktop = fakeDesktop()
  try {
    assert.deepEqual(installedAppsIn(desktop.output), ['win-unpacked'])
    const refusal = refuseLivePack({ app: desktop.app, argv: ['--dir'], environment: {} })

    assert.match(refusal, /win-unpacked/)
    assert.match(refusal, /-c\.directories\.output=/)
    assert.match(refusal, /HERMES_BUILDER_PACK_LIVE/)
  } finally {
    fs.rmSync(desktop.root, { recursive: true, force: true })
  }
})

test('the updater staged pack, an opt-in, and a machine with no installed app are all admitted', () => {
  const staged = fakeDesktop()
  const fresh = fakeDesktop({ live: false })
  const mac = fakeDesktop({ withApp: true })
  try {
    // The updater packs into a sibling staging dir and promotes it by renames: nothing live is wiped.
    assert.equal(refuseLivePack({ app: staged.app, argv: ['--dir', '-c.directories.output=../.staging-1-2'], environment: {} }), null)
    // A pack in place is allowed once someone says the tree under release/ is disposable.
    assert.equal(refuseLivePack({ app: staged.app, argv: ['--dir'], environment: { HERMES_BUILDER_PACK_LIVE: '1' } }), null)
    // A clean checkout (release CI) has nothing to destroy.
    assert.equal(refuseLivePack({ app: fresh.app, argv: ['--dir'], environment: {} }), null)
    // macOS names its unpacked tree after the target, not `<target>-unpacked`.
    assert.deepEqual(installedAppsIn(mac.output), ['mac-arm64'])
    assert.match(refuseLivePack({ app: mac.app, argv: ['--dir'], environment: {} }), /mac-arm64/)
  } finally {
    for (const { root } of [staged, fresh, mac]) fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a half-written pack with no launchable payload is not an installed app', () => {
  const desktop = fakeDesktop({ live: false })
  try {
    const partial = path.join(desktop.output, 'win-unpacked')
    fs.mkdirSync(partial, { recursive: true })
    fs.writeFileSync(path.join(partial, 'chrome_100_percent.pak'), 'staged by an interrupted pack')
    fs.writeFileSync(path.join(partial, 'LICENSE'), 'extension-less, and not a payload')

    assert.deepEqual(installedAppsIn(desktop.output), [])
    assert.equal(refuseLivePack({ app: desktop.app, argv: ['--dir'], environment: {} }), null)
  } finally {
    fs.rmSync(desktop.root, { recursive: true, force: true })
  }
})

test('the guard reads a non-default output dir out of the builder config', () => {
  const desktop = fakeDesktop({ output: 'dist-release' })
  try {
    assert.match(refuseLivePack({ app: desktop.app, argv: ['--dir'], environment: {} }), /dist-release/)
    assert.equal(refuseLivePack({ app: desktop.app, argv: ['--dir', '-c.directories.output=other'], environment: {} }), null)
  } finally {
    fs.rmSync(desktop.root, { recursive: true, force: true })
  }
})

test('an unreadable config or absent output dir cannot crash the builder child', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'builder-output-guard-'))
  try {
    assert.equal(refuseLivePack({ app: root, argv: ['--dir'], environment: {} }), null)
    assert.deepEqual(installedAppsIn(path.join(root, 'nope')), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
