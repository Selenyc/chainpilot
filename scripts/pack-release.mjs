import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const release = join(root, 'dist-release')
const manifest = [
  'chainpilot.exe', 'setup.ps1', 'setup/Deployment.psm1', 'setup/catalog.json', 'AGENTS.md', 'config.example.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
  'RUST-STDLIB-COPYRIGHT.html', 'SECURITY.md',
  'README.md', 'README.zh-CN.md', 'CHANGELOG.md',
]

function optionValues(args) {
  let tag
  let check = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tag' && !tag) {
      tag = args[++i]
      if (!tag) throw new Error('--tag requires a value')
    } else if (args[i] === '--check' && !check) {
      check = true
    } else {
      throw new Error('Usage: node scripts/pack-release.mjs --tag vX.Y.Z [--check]')
    }
  }
  if (!tag || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag)) {
    throw new Error('Expected --tag vX.Y.Z')
  }
  return { tag, check }
}

async function checkVersion(tag) {
  const npm = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const npmLock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'))
  const tauri = JSON.parse(await readFile(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'))
  const cargo = await readFile(join(root, 'src-tauri', 'Cargo.toml'), 'utf8')
  const cargoPackage = cargo.split(/^\s*\[/m).find(section => section.startsWith("package]")) ?? ''
  const cargoVersion = cargoPackage.match(/^version\s*=\s*"([^"]+)"\s*$/m)?.[1]
  const cargoLock = await readFile(join(root, 'src-tauri', 'Cargo.lock'), 'utf8')
  const cargoLockVersion = cargoLock.match(/^name = "chainpilot"\r?\nversion = "([^"]+)"/m)?.[1]
  for (const [file, version] of [
    ['package.json', npm.version], ['package-lock.json', npmLock.version],
    ['package-lock.json root package', npmLock.packages[''].version],
    ['Cargo.toml', cargoVersion], ['Cargo.lock', cargoLockVersion], ['tauri.conf.json', tauri.version],
  ]) {
    if (version !== tag.slice(1)) throw new Error(file + ' reports ' + version + ' but the release tag is ' + tag)
  }
  const bootstrap = await readFile(join(root, 'setup.ps1'), 'utf8')
  if (!bootstrap.includes("$releaseVersion='" + npm.version + "'")) throw new Error('setup.ps1 version mismatch')
  if (npm.name !== 'chainpilot' || tauri.mainBinaryName !== 'chainpilot') {
    throw new Error('The release manifests must name chainpilot as the executable')
  }
}

function assertPrivateBuild(binary) {
  const home = homedir()
  const username = userInfo().username.toLowerCase()
  const paths = new Set([home, home.replaceAll('\\', '/'), root, root.replaceAll('\\', '/')])
  // Short account names can collide with arbitrary bytes. Always check the full home path.
  if (username.length >= 5) paths.add(username)
  const encodings = [
    binary.toString('latin1'),
    binary.toString('utf16le'),
    binary.subarray(1).toString('utf16le'),
  ].map(text => text.toLowerCase())
  if ([...paths].some(path => encodings.some(text => text.includes(path.toLowerCase())))) {
    throw new Error('Release executable contains a build-machine account name or absolute path')
  }
  console.log('Verified: no build-machine account name or absolute path (byte and UTF-16LE scans)')
}

function assertWindowsX64(binary) {
  if (binary.length < 64 || binary.readUInt16LE(0) !== 0x5a4d) throw new Error('Expected a Windows PE executable')
  const header = binary.readUInt32LE(60)
  if (header + 24 > binary.length || binary.readUInt32LE(header) !== 0x00004550
    || binary.readUInt16LE(header + 4) !== 0x8664 || !(binary.readUInt16LE(header + 22) & 0x0002)
    || (binary.readUInt16LE(header + 22) & 0x2000)) {
    throw new Error('Expected a Windows x64 PE executable')
  }
}

// Fixed timestamps and order make the archive reproducible for identical input files.
function archive(files) {
  const local = []
  const central = []
  let offset = 0
  let directorySize = 0
  for (const { name, data } of files) {
    const filename = Buffer.from(name, 'utf8')
    const compressed = deflateRawSync(data, { level: 9 })
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x0800, 6)
    header.writeUInt16LE(8, 8)
    header.writeUInt16LE(33, 12)
    header.writeUInt32LE(crc32(data), 14)
    header.writeUInt32LE(compressed.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(filename.length, 26)
    local.push(header, filename, compressed)

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    header.copy(entry, 6, 4)
    entry.writeUInt32LE(offset, 42)
    central.push(entry, filename)
    directorySize += entry.length + filename.length
    offset += header.length + filename.length + compressed.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directorySize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, end])
}

try {
  const { tag, check } = optionValues(process.argv.slice(2))
  await checkVersion(tag)
  if (check) {
    console.log('Version verified: ' + tag)
  } else {
    const target = resolve(root, 'src-tauri', process.env.CARGO_TARGET_DIR || 'target')
    const exe = join(target, 'release', 'chainpilot.exe')
    const sysroot = execFileSync('rustc', ['--print', 'sysroot'], {
      cwd: join(root, 'src-tauri'), encoding: 'utf8',
    }).trim()
    const sources = {
      'chainpilot.exe': exe,
      'RUST-STDLIB-COPYRIGHT.html': join(sysroot, 'share', 'doc', 'rust', 'COPYRIGHT-library.html'),
    }
    const files = await Promise.all(manifest.map(async name => ({
      name, data: await readFile(sources[name] ?? join(root, name)),
    })))
    if (files.some(file => !file.data.length)) throw new Error('The portable archive contains an empty input')
    assertWindowsX64(files[0].data)
    assertPrivateBuild(files[0].data)
    const bytes = archive(files)
    const filename = 'chainpilot-' + tag + '-windows-x64-portable.zip'
    const hash = createHash('sha256').update(bytes).digest('hex')
    await mkdir(release, { recursive: true })
    await writeFile(join(release, filename), bytes)
    await writeFile(join(release, 'SHA256SUMS.txt'), hash + '  ' + filename + '\n', 'utf8')
    console.log(filename + ' (' + bytes.length + ' bytes)')
    console.log(hash)
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}

