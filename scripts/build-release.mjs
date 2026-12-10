import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const cwd = join(root, 'src-tauri')
const remaps = new Map()
for (const [path, label] of [
  [homedir(), '/build/home'],
  [process.env.CARGO_HOME || join(homedir(), '.cargo'), '/build/cargo'],
  [process.env.RUSTUP_HOME || join(homedir(), '.rustup'), '/build/rustup'],
  [root, '/build/chainpilot'],
  [process.env.CARGO_TARGET_DIR, '/build/target'],
]) {
  if (!path) continue
  const absolute = resolve(cwd, path)
  let physical = absolute
  try { physical = realpathSync.native(absolute) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  for (const source of [absolute, physical]) {
    const windows = source.replaceAll('/', '\\').replace(/\\+$/, '')
    if (/^[a-z]:$/i.test(windows)) continue
    const slashPath = windows.replaceAll('\\', '/')
    for (const prefix of [windows + '\\', slashPath + '/', '\\\\?\\' + windows + '\\']) {
      remaps.set(prefix, label + '/')
    }
  }
}

const flags = [...remaps].map(([prefix, label]) => `--remap-path-prefix=${prefix}=${label}`)
const result = spawnSync('cargo', ['build', '--release', '--locked', '--features', 'custom-protocol'], {
  cwd,
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') },
  stdio: 'inherit',
})
if (result.error) console.error(result.error.message)
process.exitCode = result.status ?? 1
