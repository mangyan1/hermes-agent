// electron-builder cleans its output directory before it writes a byte. A pack aimed at the config
// default therefore deletes the app the user runs before anything exists to replace it with, and an
// interrupted pack (reboot, power cut, failed copy) leaves no app at all - an icon that opens a white
// window. The updater never does this: it packs into `.staging-*` and promotes the verified tree by two
// renames (hermes_cli/main_desktop.py `_swap_staged_desktop_app`: "only the verified staging tree may
// replace the running app, never a failed or incomplete build"). This is that rule at the one boundary
// both paths share - the builder child process about to wipe its output dir.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const app = path.resolve(import.meta.dirname, '..')

// The staged pack names its own output dir; only the config default can aim at the live tree.
const STAGED_OUTPUT = /(?:-c|--config)\.directories\.output(?:=|$)/

/** @param {string} directory @returns {import('node:fs').Dirent[]} */
function read(directory) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * The launchable payload of an unpacked pack sits at its top: `Hermes.exe`, `Hermes.app`, or the
 * extension-less ELF on Linux. A directory without one is a pack that died halfway, not an app.
 */
function hasPayload(directory) {
  return read(directory).some(entry => {
    if (entry.isDirectory()) return entry.name.endsWith('.app')
    if (!entry.isFile()) return false
    if (path.extname(entry.name).toLowerCase() === '.exe') return true
    if (path.extname(entry.name) || process.platform === 'win32') return false
    try {
      return (fs.statSync(path.join(directory, entry.name)).mode & 0o111) !== 0
    } catch {
      return false
    }
  })
}

/** The installed apps electron-builder would delete when it cleans *output*. */
export function installedAppsIn(output) {
  return read(output)
    .filter(entry => entry.isDirectory() && hasPayload(path.join(output, entry.name)))
    .map(entry => entry.name)
}

/** electron-builder's own resolution: `directories.output` relative to the workspace. */
function configuredOutput(directory) {
  try {
    const config = createRequire(path.join(directory, 'package.json'))(path.join(directory, 'electron-builder.config.cjs'))

    return path.resolve(directory, config?.directories?.output || 'release')
  } catch {
    return path.join(directory, 'release')
  }
}

/** The refusal to print instead of packing, or null when this pack may clean its output dir. */
export function refuseLivePack({ app: directory = app, argv = process.argv.slice(2), environment = process.env } = {}) {
  if (environment.HERMES_BUILDER_PACK_LIVE === '1' || argv.some(arg => STAGED_OUTPUT.test(arg))) return null
  const output = configuredOutput(directory)
  const installed = installedAppsIn(output)
  if (!installed.length) return null
  return [
    `x electron-builder deletes its output directory before it packs, and ${output}`,
    `  still holds the installed app (${installed.join(', ')}). Anything that stops the pack after`,
    `  that wipe - a reboot, a power cut, a failed copy - leaves no app on disk: a shortcut that`,
    `  opens a white window and a JavaScript error. A custom update did exactly that here once.`,
    ``,
    `  Pack where nothing is live and let the updater promote it: that path verifies the pack,`,
    `  keeps the previous app, and rolls back on any failure.`,
    ``,
    `    pnpm run builder --dir --publish never -c.directories.output=.staging-manual`,
    ``,
    `  Packing in place is fine when nothing under the output dir is an app you need. Say so:`,
    ``,
    `    HERMES_BUILDER_PACK_LIVE=1 pnpm run builder --dir`,
    ``
  ].join('\n')
}

// Acts only inside the builder child it is injected into: run-electron-builder.mjs passes both the
// --import and this variable, so importing this module from a test cannot exit the test process.
if (process.env.HERMES_BUILDER_OUTPUT_GUARD === '1') {
  const refusal = refuseLivePack()

  if (refusal) {
    process.stderr.write(refusal)
    process.exit(1)
  }
}
