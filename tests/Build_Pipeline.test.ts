/**
 * 单文件构建流水线与入口单测：
 * 验证 scripts/Build.ts 参数解析、C 盘与受保护目录护栏、以及 Main.ts / CliEntry.ts 双入口版本输出。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as buildMod from '../scripts/Build.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const EXPECTED_APP_VERSION = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'version.json'), 'utf8')) as {
    readonly version: string;
  }
).version.trim();

void test.describe('Build.ts 参数解析与路径护栏', () => {
  void test.it('默认输出到仓库 dist 目录，支持 --out / --target / --skip-checks 参数', () => {
    const defaults = buildMod.parseBuildArgs([], REPO_ROOT);
    assert.equal(defaults.outDir, path.resolve(REPO_ROOT, 'dist'));
    assert.equal(defaults.target, undefined);
    assert.equal(defaults.skipChecks, false);

    const custom = buildMod.parseBuildArgs(
      ['--out', 'cache/custom-dist', '--target=bun-windows-x64', '--skip-checks'],
      REPO_ROOT,
    );
    assert.equal(custom.outDir, path.resolve(REPO_ROOT, 'cache/custom-dist'));
    assert.equal(custom.target, 'bun-windows-x64');
    assert.equal(custom.skipChecks, true);

    const safeData = buildMod.parseBuildArgs(['--out=cache/jimubotsData-out'], REPO_ROOT);
    assert.equal(safeData.outDir, path.resolve(REPO_ROOT, 'cache/jimubotsData-out'));
  });

  void test.it('严格拦截系统 C 盘、jmbotsData、jmbotsDataS4 与相邻受保护仓库路径', () => {
    const cDriveRel = ['c', ':tmp-out'].join('');
    const cDriveSlash = ['C', ':', '/', 'temp', '/jimubots'].join('');
    assert.throws(() => buildMod.parseBuildArgs(['--out', cDriveRel], REPO_ROOT), /C 盘/u);
    assert.throws(() => buildMod.parseBuildArgs(['--out', cDriveSlash], REPO_ROOT), /C 盘/u);
    assert.throws(() => buildMod.parseBuildArgs(['--out', ''], REPO_ROOT), /不能为空/u);

    const cReason = buildMod.getBlockedOutReason(cDriveSlash, cDriveSlash, REPO_ROOT);
    assert.match(cReason ?? '', /C 盘/u);

    assert.throws(() => buildMod.parseBuildArgs(['--out', '../../AIJMBots/jmbotsData'], REPO_ROOT), /路径护栏/u);
    assert.throws(() => buildMod.parseBuildArgs(['--out', '../../AIJMBots/jmbotsDataS4'], REPO_ROOT), /路径护栏/u);
    assert.throws(() => buildMod.parseBuildArgs(['--out', '../jmbots/dist'], REPO_ROOT), /路径护栏/u);
    assert.throws(() => buildMod.parseBuildArgs(['--out', '../jimubox/bin'], REPO_ROOT), /路径护栏/u);
    assert.throws(() => buildMod.parseBuildArgs(['--out', 'cache/jmbotsDataS4/out'], REPO_ROOT), /路径护栏/u);
  });
});

void test.describe('Main.ts 与 CliEntry.ts 命令行入口行为一致', () => {
  void test.it('直接运行 Main.ts 正常输出当前 version.json 对应版本', { timeout: 60_000 }, () => {
    const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, 'src/Main.ts'), 'version'], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    assert.equal(proc.exitCode, 0, `src/Main.ts stderr: ${proc.stderr.toString()}`);
    assert.equal(proc.stdout.toString().trim(), `jimubots v${EXPECTED_APP_VERSION}`);
  });

  void test.it('直接运行 CliEntry.ts 正常输出当前 version.json 对应版本', { timeout: 60_000 }, () => {
    const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, 'src/CliEntry.ts'), 'version'], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    assert.equal(proc.exitCode, 0, `src/CliEntry.ts stderr: ${proc.stderr.toString()}`);
    assert.equal(proc.stdout.toString().trim(), `jimubots v${EXPECTED_APP_VERSION}`);
  });
});
