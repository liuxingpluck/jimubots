#!/usr/bin/env node
/**
 * JimuBots v0.8.0 — 100% Zero-C:\, <=2-Core Portable Rust + Tauri v2 Shell Builder
 *
 * Iron Rules:
 * 1. ZERO C:\ writes: reuses portable Rust toolchain under `../jimubox/vmos/cache/rust` (shared F:\ cache)
 *    and writes target/tmp/output strictly under `jimubots/cache/` and `jimubots/dist/jimubots.exe`.
 * 2. Strict CPU Cap <= 2 cores: `.cargo/config.toml` (`jobs = 2`) + `CARGO_BUILD_JOBS=2` + `-j 2`.
 * 3. Automatically discovers D:\ (or other drive) Visual Studio / MSVC + Windows 10/11 SDK.
 *
 * Usage:
 *   node scripts/build-shell-portable.mjs --probe
 *   node scripts/build-shell-portable.mjs [--test] [--offline] [--debug]
 */
import * as cp from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SHELL_TAURI_DIR = path.join(REPO_ROOT, 'apps', 'shell', 'src-tauri');

const DEFAULT_RUST_ROOT = path.resolve(REPO_ROOT, '..', 'jimubox', 'vmos', 'cache', 'rust');
const RUST_ROOT = process.env.JIMUBOX_RUST_DIR
  ? path.resolve(process.env.JIMUBOX_RUST_DIR)
  : DEFAULT_RUST_ROOT;
const RUSTUP_HOME = path.join(RUST_ROOT, 'rustup');
const CARGO_HOME = path.join(RUST_ROOT, 'cargo');

const CACHE_DIR = path.join(REPO_ROOT, 'cache');
const CARGO_TARGET_DIR = path.join(CACHE_DIR, 'rust-target');
const TMP_DIR = path.join(CACHE_DIR, 'tmp');
const DIST_DIR = path.join(REPO_ROOT, 'dist');
const OUT_BIN_EXE = path.join(DIST_DIR, 'jimubots.exe');
const CPU_JOBS_CAP = '2';

const rawArgs = process.argv.slice(2);
const argSet = new Set(rawArgs);
let customOutExe = '';
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === '--out' && rawArgs[i + 1]) {
    customOutExe = path.resolve(rawArgs[i + 1]);
  }
}
const TARGET_OUT_EXE = customOutExe || OUT_BIN_EXE;

function isCDrive(p) {
  const norm = String(p || '').replace(/\\/g, '/').toLowerCase();
  return norm === 'c:' || norm.startsWith('c:/');
}

function safeExists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function safeReaddir(p) {
  try {
    return fs.readdirSync(p);
  } catch {
    return [];
  }
}

function runCapture(cmd, cmdArgs, options = {}) {
  const res = cp.spawnSync(cmd, cmdArgs, {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
  return {
    status: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    error: res.error ? String(res.error.message || res.error) : null,
  };
}

function findDirsShallow(baseDir, maxDepth, predicate, depth = 0, out = []) {
  if (depth > maxDepth || !safeExists(baseDir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(baseDir, ent.name);
    if (predicate(full, ent)) {
      out.push(full);
    }
    if (ent.isDirectory() && depth < maxDepth) {
      findDirsShallow(full, maxDepth, predicate, depth + 1, out);
    }
  }
  return out;
}

function discoverWindowsSdk() {
  const drives = ['D:', 'E:', 'F:', 'C:'];
  const sdkRoots = [];
  for (const d of drives) {
    sdkRoots.push(`${d}\\Windows Kits\\10`);
    sdkRoots.push(`${d}\\Program Files (x86)\\Windows Kits\\10`);
  }
  const found = [];
  for (const root of sdkRoots) {
    if (!safeExists(root)) continue;
    const libRoot = path.join(root, 'Lib');
    const libVersions = safeReaddir(libRoot)
      .filter((v) => /^\d+\.\d+\.\d+\.\d+$/.test(v))
      .sort()
      .reverse();
    const validVersions = libVersions.filter((v) => {
      const um = path.join(libRoot, v, 'um', 'x64');
      const ucrt = path.join(libRoot, v, 'ucrt', 'x64');
      return safeExists(path.join(um, 'kernel32.lib')) && safeExists(path.join(ucrt, 'ucrt.lib'));
    });
    if (validVersions.length > 0) {
      found.push({ root, validVersions });
    }
  }
  return found;
}

function discoverVisualStudio() {
  const result = {
    vswherePath: null,
    vswhereInstallations: [],
    msvcToolchains: [],
  };

  const vswhereDrives = ['D:', 'C:', 'E:', 'F:'];
  const vswhereSubdirs = [
    'Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe',
    'Program Files\\Microsoft Visual Studio\\Installer\\vswhere.exe',
  ];
  for (const d of vswhereDrives) {
    for (const sub of vswhereSubdirs) {
      const cand = `${d}\\${sub}`;
      if (!safeExists(cand)) continue;
      result.vswherePath = cand;
      const out = runCapture(cand, ['-all', '-products', '*', '-format', 'json']);
      if (out.status === 0 && out.stdout) {
        try {
          result.vswhereInstallations = JSON.parse(out.stdout);
        } catch {
          result.vswhereInstallations = [];
        }
      }
      break;
    }
    if (result.vswherePath) break;
  }

  const vsRoots = new Set();
  for (const inst of result.vswhereInstallations) {
    if (inst && inst.installationPath) vsRoots.add(inst.installationPath);
  }
  const probeRoots = [];
  for (const d of ['D:', 'E:', 'F:', 'C:']) {
    probeRoots.push(`${d}\\Program Files\\Microsoft Visual Studio`);
    probeRoots.push(`${d}\\Program Files (x86)\\Microsoft Visual Studio`);
    probeRoots.push(`${d}\\Microsoft Visual Studio`);
    probeRoots.push(`${d}\\VS`);
    probeRoots.push(`${d}\\VisualStudio`);
    probeRoots.push(`${d}\\BuildTools`);
  }
  for (const r of probeRoots) {
    if (!safeExists(r)) continue;
    const vcDirs = findDirsShallow(r, 3, (_full, ent) => ent.isDirectory() && ent.name === 'VC');
    for (const vc of vcDirs) {
      vsRoots.add(path.dirname(vc));
    }
  }

  for (const root of vsRoots) {
    const msvcBase = path.join(root, 'VC', 'Tools', 'MSVC');
    if (!safeExists(msvcBase)) continue;
    const versions = safeReaddir(msvcBase).sort().reverse();
    for (const ver of versions) {
      const linkExe = path.join(msvcBase, ver, 'bin', 'Hostx64', 'x64', 'link.exe');
      const clExe = path.join(msvcBase, ver, 'bin', 'Hostx64', 'x64', 'cl.exe');
      const libDir = path.join(msvcBase, ver, 'lib', 'x64');
      const incDir = path.join(msvcBase, ver, 'include');
      const vcvars64 = path.join(root, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
      if (safeExists(linkExe) || safeExists(clExe)) {
        result.msvcToolchains.push({
          vsRoot: root,
          version: ver,
          binDir: path.dirname(linkExe),
          linkExe: safeExists(linkExe) ? linkExe : null,
          clExe: safeExists(clExe) ? clExe : null,
          libDir: safeExists(libDir) ? libDir : null,
          incDir: safeExists(incDir) ? incDir : null,
          vcvars64: safeExists(vcvars64) ? vcvars64 : null,
        });
      }
    }
  }
  return result;
}

function setEnvCaseInsensitive(envObj, key, value) {
  const lower = key.toLowerCase();
  for (const existing of Object.keys(envObj)) {
    if (existing.toLowerCase() === lower && existing !== key) {
      delete envObj[existing];
    }
  }
  envObj[key] = value;
}

function getEnvCaseInsensitive(envObj, key) {
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(envObj)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

function captureVcVarsEnv(vcvars64Path) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const initEnv = { ...process.env };
  setEnvCaseInsensitive(initEnv, 'TEMP', TMP_DIR);
  setEnvCaseInsensitive(initEnv, 'TMP', TMP_DIR);
  const helperCmd = path.join(TMP_DIR, `_jimubots_vcvars_${process.pid}.cmd`);
  fs.writeFileSync(
    helperCmd,
    `@echo off\r\ncall "${vcvars64Path}" >nul 2>&1\r\nif errorlevel 1 exit /b %errorlevel%\r\nset\r\n`,
    'utf8'
  );
  let res;
  try {
    res = runCapture('cmd.exe', ['/d', '/c', helperCmd], { env: initEnv });
  } finally {
    try {
      fs.unlinkSync(helperCmd);
    } catch {
      // ignore cleanup error
    }
  }
  if (res.status !== 0) {
    throw new Error(`Failed to initialize vcvars64.bat (${vcvars64Path}): ${res.stderr || res.stdout}`);
  }
  const env = {};
  for (const line of res.stdout.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    env[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return env;
}

function buildPortableEnv(extraBinDirs = [], msvcEnv = null) {
  const checkedZeroCDirs = [RUSTUP_HOME, CARGO_HOME, CARGO_TARGET_DIR, TMP_DIR, DIST_DIR, OUT_BIN_EXE];
  for (const dir of checkedZeroCDirs) {
    if (isCDrive(dir)) {
      throw new Error(`Zero-C:\\ violation: refused C: drive path ${dir}`);
    }
  }
  for (const dir of [CARGO_TARGET_DIR, TMP_DIR, DIST_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const baseEnv = { ...process.env };
  if (msvcEnv) {
    for (const [k, v] of Object.entries(msvcEnv)) {
      setEnvCaseInsensitive(baseEnv, k, v);
    }
  }

  const cargoBin = path.join(CARGO_HOME, 'bin');
  const prepended = [...extraBinDirs, cargoBin].filter(Boolean);
  const currentPath = getEnvCaseInsensitive(baseEnv, 'PATH');
  const mergedPath = [...prepended, currentPath].filter(Boolean).join(';');

  setEnvCaseInsensitive(baseEnv, 'PATH', mergedPath);
  setEnvCaseInsensitive(baseEnv, 'RUSTUP_HOME', RUSTUP_HOME);
  setEnvCaseInsensitive(baseEnv, 'CARGO_HOME', CARGO_HOME);
  setEnvCaseInsensitive(baseEnv, 'CARGO_TARGET_DIR', CARGO_TARGET_DIR);
  setEnvCaseInsensitive(baseEnv, 'TEMP', TMP_DIR);
  setEnvCaseInsensitive(baseEnv, 'TMP', TMP_DIR);
  setEnvCaseInsensitive(baseEnv, 'CARGO_BUILD_JOBS', CPU_JOBS_CAP);
  setEnvCaseInsensitive(baseEnv, 'CARGO_NET_GIT_FETCH_WITH_CLI', 'true');
  return baseEnv;
}

function runStreaming(cmd, cmdArgs, options = {}) {
  console.log(`\n>>> ${cmd} ${cmdArgs.join(' ')}`);
  const res = cp.spawnSync(cmd, cmdArgs, {
    stdio: 'inherit',
    windowsHide: true,
    ...options,
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`Command failed with exit code ${res.status}: ${cmd} ${cmdArgs.join(' ')}`);
  }
}

function verifyPe32Plus(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 256 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
    throw new Error(`Invalid MZ header in ${filePath}`);
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 6 >= buf.length || buf.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') {
    throw new Error(`Invalid PE signature in ${filePath}`);
  }
  const machine = buf.readUInt16LE(peOffset + 4);
  const magic = buf.readUInt16LE(peOffset + 24);
  return {
    isPe32Plus: machine === 0x8664 && magic === 0x20b,
    machineHex: `0x${machine.toString(16)}`,
    optionalMagicHex: `0x${magic.toString(16)}`,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.length,
  };
}

function runProbe() {
  const vs = discoverVisualStudio();
  const sdk = discoverWindowsSdk();
  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        arch: process.arch,
        cpus: process.env.NUMBER_OF_PROCESSORS || null,
        repoRoot: REPO_ROOT,
        rustRoot: RUST_ROOT,
        rustupHomeExists: safeExists(RUSTUP_HOME),
        cargoHomeExists: safeExists(CARGO_HOME),
        cargoTargetDir: CARGO_TARGET_DIR,
        tmpDir: TMP_DIR,
        outBinExe: OUT_BIN_EXE,
        zeroCPathsVerified: [RUSTUP_HOME, CARGO_HOME, CARGO_TARGET_DIR, TMP_DIR, OUT_BIN_EXE].every(
          (p) => !isCDrive(p)
        ),
        visualStudio: vs,
        windowsSdk: sdk,
      },
      null,
      2
    )
  );
}

function main() {
  if (argSet.has('--probe')) {
    runProbe();
    return;
  }

  if (process.platform !== 'win32') {
    throw new Error('build-shell-portable.mjs must execute on Windows host to compile jimubots.exe.');
  }

  const startMs = Date.now();
  const vsInfo = discoverVisualStudio();
  const sdkInfo = discoverWindowsSdk();
  if (vsInfo.msvcToolchains.length === 0 || sdkInfo.length === 0) {
    throw new Error('No complete MSVC + Windows 10/11 SDK toolchain found on host.');
  }

  const tc = vsInfo.msvcToolchains[0];
  const extraBinDirs = [];
  let msvcEnv;
  if (tc.vcvars64) {
    console.log(`[jimubots-shell-build] Loading MSVC via ${tc.vcvars64}`);
    msvcEnv = captureVcVarsEnv(tc.vcvars64);
  } else {
    const sdk = sdkInfo[0];
    const ver = sdk.validVersions[0];
    extraBinDirs.push(tc.binDir);
    msvcEnv = {
      LIB: [
        tc.libDir,
        path.join(sdk.root, 'Lib', ver, 'um', 'x64'),
        path.join(sdk.root, 'Lib', ver, 'ucrt', 'x64'),
      ]
        .filter(Boolean)
        .join(';'),
      INCLUDE: [
        tc.incDir,
        path.join(sdk.root, 'Include', ver, 'um'),
        path.join(sdk.root, 'Include', ver, 'ucrt'),
        path.join(sdk.root, 'Include', ver, 'shared'),
      ]
        .filter(Boolean)
        .join(';'),
    };
  }

  const env = buildPortableEnv(extraBinDirs, msvcEnv);
  const cargoExe = path.join(CARGO_HOME, 'bin', 'cargo.exe');
  const rustcExe = path.join(CARGO_HOME, 'bin', 'rustc.exe');
  if (!safeExists(cargoExe) || !safeExists(rustcExe)) {
    throw new Error(`Missing portable Rust toolchain under ${CARGO_HOME}\\bin`);
  }

  console.log('[jimubots-shell-build] Zero-C:\\ & <=2-Core Configuration:');
  console.log(`  RUSTUP_HOME      = ${env.RUSTUP_HOME}`);
  console.log(`  CARGO_HOME       = ${env.CARGO_HOME}`);
  console.log(`  CARGO_TARGET_DIR = ${env.CARGO_TARGET_DIR}`);
  console.log(`  TEMP / TMP       = ${env.TEMP}`);
  console.log(`  CARGO_BUILD_JOBS = ${env.CARGO_BUILD_JOBS}`);
  console.log(`  OUT_BIN_EXE      = ${TARGET_OUT_EXE}`);

  runStreaming(rustcExe, ['--version'], { cwd: SHELL_TAURI_DIR, env });
  runStreaming(cargoExe, ['--version'], { cwd: SHELL_TAURI_DIR, env });

  const offlineArgs = argSet.has('--offline') ? ['--offline'] : [];

  if (argSet.has('--test')) {
    runStreaming(cargoExe, ['test', '-j', CPU_JOBS_CAP, ...offlineArgs], {
      cwd: SHELL_TAURI_DIR,
      env,
    });
  }

  const isDebug = argSet.has('--debug');
  const buildArgs = ['build', '-j', CPU_JOBS_CAP, ...offlineArgs];
  if (!isDebug) {
    buildArgs.push('--release');
  }
  runStreaming(cargoExe, buildArgs, { cwd: SHELL_TAURI_DIR, env });

  const profileDir = isDebug ? 'debug' : 'release';
  const builtExe = path.join(CARGO_TARGET_DIR, profileDir, 'jimubots.exe');
  if (!safeExists(builtExe)) {
    throw new Error(`Expected built executable not found at ${builtExe}`);
  }

  const atomicTmp = `${TARGET_OUT_EXE}.tmp.${process.pid}`;
  fs.copyFileSync(builtExe, atomicTmp);
  fs.renameSync(atomicTmp, TARGET_OUT_EXE);

  const pe = verifyPe32Plus(TARGET_OUT_EXE);
  if (!pe.isPe32Plus) {
    throw new Error(`Built binary is not valid PE32+ x86_64: ${JSON.stringify(pe)}`);
  }
  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);

  console.log('\n[jimubots-shell-build] SUCCESS!');
  console.log(`  Source binary : ${builtExe}`);
  console.log(`  Output binary : ${TARGET_OUT_EXE}`);
  console.log(`  PE Format     : PE32+ x86_64 (${pe.machineHex} / ${pe.optionalMagicHex})`);
  console.log(`  Size (bytes)  : ${pe.sizeBytes} (${(pe.sizeBytes / (1024 * 1024)).toFixed(2)} MiB)`);
  console.log(`  SHA-256       : ${pe.sha256}`);
  console.log(`  Elapsed (sec) : ${elapsedSec}s`);
  console.log(`  CPU Jobs Cap  : ${CPU_JOBS_CAP}`);
}

main();
