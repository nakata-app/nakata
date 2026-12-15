#!/usr/bin/env node
// Postinstall for the Nakata wrapper package.
//
// Detects the platform, finds the matching native binary from optionalDependencies,
// and places it over the bin/nakata.exe placeholder. After this runs, `nakata` execs
// the native binary directly, with no Node.js process resident.
//
// If the native package isn't present (--omit=optional / --ignore-scripts), the
// stub stays and cli-wrapper.cjs (same dir) can be invoked as a require.resolve +
// spawn fallback. Platform map is duplicated in cli-wrapper.cjs, keep in sync.
//
// Native-CLI launcher shim: postinstall places the platform binary, this execs it.

const { spawnSync } = require('child_process')
const {
  copyFileSync,
  existsSync,
  linkSync,
  unlinkSync,
  chmodSync,
  readFileSync,
  writeFileSync,
  statSync,
} = require('fs')
const { arch } = require('os')
const path = require('path')

const PACKAGE_PREFIX = 'nakata'
const BINARY_NAME = 'nakata'
const WRAPPER_NAME = require('./package.json').name

const PLATFORMS = {
  'darwin-arm64': { pkg: PACKAGE_PREFIX + '-darwin-arm64', bin: BINARY_NAME },
  'darwin-x64': { pkg: PACKAGE_PREFIX + '-darwin-x64', bin: BINARY_NAME },
  'linux-x64': { pkg: PACKAGE_PREFIX + '-linux-x64', bin: BINARY_NAME },
  'linux-arm64': { pkg: PACKAGE_PREFIX + '-linux-arm64', bin: BINARY_NAME },
  'win32-x64': { pkg: PACKAGE_PREFIX + '-win32-x64', bin: BINARY_NAME + '.exe' },
}

function getPlatformKey() {
  const platform = process.platform
  let cpu = arch()
  // Rosetta 2: an x64 Node on Apple Silicon reports arch()==='x64'. Prefer the
  // native arm64 binary so we don't ship an x64 build that needs AVX.
  if (platform === 'darwin' && cpu === 'x64') {
    const r = spawnSync('sysctl', ['-n', 'sysctl.proc_translated'], { encoding: 'utf8' })
    if (r.stdout?.trim() === '1') cpu = 'arm64'
  }
  // Windows on ARM runs x64 binaries under emulation, so fall back to the x64
  // package there. npm refused to CREATE the svelka-win32-arm64 package name
  // ("triggered spam detection", 2026-07-25), and an unsupported-platform exit
  // would be a worse outcome than an emulated binary that actually works.
  if (platform === 'win32' && cpu === 'arm64') cpu = 'x64'
  return platform + '-' + cpu
}

function placeBinary(src, dest) {
  // Hardlink first (instant, zero extra disk; src and dest both under node_modules).
  try {
    linkSync(src, dest)
  } catch (err) {
    if (err.code === 'EEXIST') {
      const stub = statSync(dest).size < 4096 ? readFileSync(dest) : null
      unlinkSync(dest)
      try {
        linkSync(src, dest)
      } catch {
        try {
          copyFileSync(src, dest)
        } catch (copyErr) {
          if (stub) {
            try { writeFileSync(dest, stub, { mode: 0o755 }) } catch { /* ignore */ }
          }
          throw copyErr
        }
      }
    } else if (err.code === 'EXDEV' || err.code === 'EPERM') {
      copyFileSync(src, dest)
    } else {
      throw err
    }
  }
  if (process.platform !== 'win32') chmodSync(dest, 0o755)
}

function main() {
  const platformKey = getPlatformKey()
  const info = PLATFORMS[platformKey]
  if (!info) {
    console.error(`[${WRAPPER_NAME} postinstall] Unsupported platform: ${process.platform} ${arch()}`)
    console.error(`  Supported: ${Object.keys(PLATFORMS).join(', ')}`)
    return
  }

  let src
  try {
    const pkgDir = path.dirname(require.resolve(info.pkg + '/package.json'))
    src = path.join(pkgDir, info.bin)
  } catch {
    try {
      const legacyPkg = info.pkg.replace(/^nakata-/, 'svelka-')
      const legacyBin = info.bin.replace(/^nakata/, 'svelka')
      const pkgDir = path.dirname(require.resolve(legacyPkg + '/package.json'))
      src = path.join(pkgDir, legacyBin)
    } catch {
      console.error(`[${WRAPPER_NAME} postinstall] Native package "${info.pkg}" not found.`)
      console.error('  This happens with --omit=optional or when the download failed.')
      console.error('  Fallback: node ' + path.join(__dirname, 'cli-wrapper.cjs'))
      return
    }
  }

  const dest = path.join(__dirname, 'bin', info.bin)
  const legacyDest = path.join(__dirname, 'bin', info.bin.replace(/^nakata/, 'svelka'))
  try {
    require('fs').mkdirSync(path.dirname(dest), { recursive: true })
  } catch {}
  try { unlinkSync(dest) } catch {}
  try { unlinkSync(legacyDest) } catch {}
  try {
    placeBinary(src, dest)
    if (dest !== legacyDest) {
      try { placeBinary(src, legacyDest) } catch {}
    }
  } catch (err) {
    console.error(`[${WRAPPER_NAME} postinstall] Failed to place binary: ${err.message}`)
    console.error('  Fallback: node ' + path.join(__dirname, 'cli-wrapper.cjs'))
    process.exitCode = 1
  }

  // Wire: Nakata'nın peer mesajlaşma bağımlılığı. Wire native paketi
  // optionalDependencies'te varsa, binary'yi ~/.nakata/wire/wire altına
  // yerleştir. Böylece `npm install nakata-cli` wire'ı da otomatik getirir.
  placeWireBinary(platformKey)
}

function wireSupportsDurable(binPath) {
  try {
    return (
      spawnSync(binPath, ['post', '--help'], { stdio: 'ignore', timeout: 1500 }).status === 0
    )
  } catch {
    return false
  }
}

function placeWireBinary(platformKey) {
  const WIRE_PREFIX = 'wire'
  const WIRE_BIN = 'wire'
  const wirePlatforms = {
    'darwin-arm64': { pkg: WIRE_PREFIX + '-darwin-arm64', bin: WIRE_BIN },
    'darwin-x64': { pkg: WIRE_PREFIX + '-darwin-x64', bin: WIRE_BIN },
    'linux-x64': { pkg: WIRE_PREFIX + '-linux-x64', bin: WIRE_BIN },
    'linux-arm64': { pkg: WIRE_PREFIX + '-linux-arm64', bin: WIRE_BIN },
    'win32-x64': { pkg: WIRE_PREFIX + '-win32-x64', bin: WIRE_BIN + '.exe' },
  }
  const info = wirePlatforms[platformKey]
  if (!info) return

  let src
  try {
    const pkgDir = path.dirname(require.resolve(info.pkg + '/package.json'))
    src = path.join(pkgDir, info.bin)
  } catch {
    // Wire paketi yoksa sessizce atla (wire opsiyonel bağımlılık).
    return
  }

  const dest = path.join(require('os').homedir(), '.nakata', 'wire', 'wire')
  if (existsSync(dest) && (wireSupportsDurable(dest) || !wireSupportsDurable(src))) {
    // Mevcut sağlıklı (veya npm paketinden yeni) wire ikilisini eski/eksik paketle ezme.
    return
  }
  try {
    require('fs').mkdirSync(path.dirname(dest), { recursive: true })
    placeBinary(src, dest)
  } catch (err) {
    if ((err.code === 'EPERM' || err.code === 'EACCES') && existsSync(dest)) {
      return
    }
    console.error(`[${WRAPPER_NAME} postinstall] Failed to place wire binary: ${err.message}`)
  }
}

main()
