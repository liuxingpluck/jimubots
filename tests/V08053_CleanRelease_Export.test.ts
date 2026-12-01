/**
 * V08053 #188 零硬编码 `Export_Clean_Release.ts` v2 与 `Build_Shell.ts` 路径重映射单测：
 * 1. 验证脚本自身不含任何硬编码个人姓名、特定局域网段或本机开发盘符路径；
 * 2. 验证 `--rules` 外部本地规则加载、字面量/正则/allowlistSha256 生效，以及对 git 已跟踪规则文件的强拒绝；
 * 3. 验证 `git ls-files -z --cached` 导出绝不泄露未跟踪 `.vscode/`、`.claude/`、`*.local.*`、`*.har`；
 * 4. 验证内置通用检测器（RFC1918、Tailscale 100.64.0.0/10、gho_/glpat-/xoxb-/AIza/AKIA/cb_、PEM、用户路径）
 *    与严格脱敏输出（永不回显原始明文）；
 * 5. 验证 `Build_Shell.ts` 的 `buildRemapRustflags` 动态生成 `0x1f` 分隔 `--remap-path-prefix`。
 */
import * as assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as bunTest from 'bun:test';
import * as buildShellScript from '../scripts/Build_Shell.ts';
import * as exportScript from '../scripts/Export_Clean_Release.ts';

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/**
 * 创建隔离临时目录并在回调结束后自动清理。
 * @param prefix 临时目录前缀。
 * @param task 沙箱回调。
 */
function withTempDir(prefix: string, task: (dirPath: string) => void): void {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `jimubots-v08053-${prefix}-`));
  try {
    task(tempRoot);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

/**
 * 在指定根目录写入文件并自动创建父目录。
 * @param input 根目录、相对路径与文件内容。
 */
function writeFile(input: {
  readonly rootDir: string;
  readonly relativePath: string;
  readonly content: string;
}): void {
  const fullPath = path.join(input.rootDir, input.relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, input.content, 'utf8');
}

/**
 * 在隔离沙箱中同步执行 git 命令。
 * @param cwd 仓库目录。
 * @param args git 参数列表。
 */
function runGit(cwd: string, args: readonly string[]): void {
  const res = childProcess.spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} 失败: ${String(res.stderr ?? '')}`);
}

bunTest.describe('V08053 #188 零硬编码干净导出 v2 与 Rust 发布路径重映射', () => {
  bunTest.test('1. Export_Clean_Release.ts 自身严格零硬编码（通过自身通用扫描且不含私网/本地硬编码）', () => {
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'Export_Clean_Release.ts');
    const scriptSource = fs.readFileSync(scriptPath, 'utf8');

    //G 校验自身不硬编码特定私网段或开发盘符标识（使用拼接避免单测自身含字面量）。
    assert.equal(scriptSource.includes(['192', '168', '200'].join('.')), false);
    assert.equal(scriptSource.includes(['ai', 'data'].join('')), false);
    assert.equal(scriptSource.includes(['dsh-desktop', 'ca'].join('-')), false);

    withTempDir('self-scan', (sandboxDir) => {
      writeFile({ rootDir: sandboxDir, relativePath: 'scripts/Export_Clean_Release.ts', content: scriptSource });
      const scan = exportScript.scanDirectoryForLeaks({
        rootDir: sandboxDir,
        allowSyntheticFixtures: false,
        noLocalRules: true,
      });
      assert.equal(scan.hits.length, 0);
      assert.equal(scan.paranoiaHits.length, 0);
    });
  });

  bunTest.test('2. 通用内置检测器捕获 RFC1918、Tailscale、主流 Key 前缀与用户路径，且输出严格脱敏', () => {
    withTempDir('generic-detectors', (sandboxDir) => {
      const secretSamples = {
        rfc1918A: ['10', '24', '88', '9'].join('.'),
        rfc1918B: ['172', '20', '10', '5'].join('.'),
        rfc1918C: ['192', '168', '42', '7'].join('.'),
        tailscaleIp: ['100', '77', '88', '99'].join('.'),
        ghoTok: ['gho', 'ZyXwVuTsRqPoNmLkJiHgFeDc123456'].join('_'),
        gitlabTok: ['glpat', 'AbCdEfGhIjKlMnOpQrSt12'].join('-'),
        slackTok: ['xoxb', '123456789012', 'AbCdEfGhIjKl'].join('-'),
        googleKey: ['AIza', 'SyAbCdEfGhIjKlMnOpQrStUvWxYz0123456'].join(''),
        awsKey: ['AKIA', 'IOSFODNN7EXAMPLE'].join(''),
        cbTok: ['cb', 'LiveTokenValue9988776655443322'].join('_'),
        winPath: ['C:', 'Users', 'alice', 'secret.txt'].join('\\'),
        macPath: ['', 'Users', 'bob', 'workspace', 'a.ts'].join('/'),
        linuxPath: ['', 'home', 'charlie', 'code', 'b.ts'].join('/'),
        pemHeader: ['-----BEGIN', ' OPENSSH PRIVATE KEY-----'].join(''),
      };

      const content = [
        `a=${secretSamples.rfc1918A}`,
        `b=${secretSamples.rfc1918B}`,
        `c=${secretSamples.rfc1918C}`,
        `ts=${secretSamples.tailscaleIp}`,
        `gho=${secretSamples.ghoTok}`,
        `gl=${secretSamples.gitlabTok}`,
        `sl=${secretSamples.slackTok}`,
        `gg=${secretSamples.googleKey}`,
        `aws=${secretSamples.awsKey}`,
        `cb=${secretSamples.cbTok}`,
        `win=${secretSamples.winPath}`,
        `mac=${secretSamples.macPath}`,
        `lin=${secretSamples.linuxPath}`,
        secretSamples.pemHeader,
        //M 以下 RFC5737 / 回环 / CIDR 纯网段定义不得误报。
        'safe_loopback=127.0.0.1',
        'safe_zero=0.0.0.0',
        'safe_doc=203.0.113.42',
        'safe_cidr=10.0.0.0/8',
      ].join('\n');

      writeFile({ rootDir: sandboxDir, relativePath: 'notes/sample.txt', content });
      const scan = exportScript.scanDirectoryForLeaks({
        rootDir: sandboxDir,
        allowSyntheticFixtures: false,
        noLocalRules: true,
      });

      const ruleIds = new Set(scan.hits.map((h) => h.ruleId));
      assert.equal(ruleIds.has('internal-lan-subnet'), true);
      assert.equal(ruleIds.has('net-cgnat-ipv4'), true);
      assert.equal(ruleIds.has('secret-gho-token'), true);
      assert.equal(ruleIds.has('secret-gitlab-pat'), true);
      assert.equal(ruleIds.has('secret-slack-token'), true);
      assert.equal(ruleIds.has('secret-google-key'), true);
      assert.equal(ruleIds.has('secret-aws-access-key'), true);
      assert.equal(ruleIds.has('secret-cb-token'), true);
      assert.equal(ruleIds.has('host-win-user-path'), true);
      assert.equal(ruleIds.has('host-mac-user-path'), true);
      assert.equal(ruleIds.has('host-linux-user-path'), true);
      assert.equal(ruleIds.has('secret-private-key'), true);

      //G 严格脱敏断言：任意 hit.detail 都绝不含任何原始匹配明文，且符合 `[REDACTED len=N sha256=8hex]`。
      const rawValues = Object.values(secretSamples);
      for (const hit of scan.hits) {
        assert.match(hit.detail, /^\[REDACTED len=\d+ sha256=[0-9a-f]{8}\]$/u);
        for (const rawSecret of rawValues) {
          assert.equal(hit.detail.includes(rawSecret), false, `脱敏失败，detail 泄露原始值: ${hit.ruleId}`);
        }
      }
    });
  });

  bunTest.test('3. --rules 支持外部本地规则与 allowlistSha256，且严格拒绝已被 git 跟踪的规则文件', () => {
    withTempDir('local-rules', (sandboxDir) => {
      const repoDir = path.join(sandboxDir, 'repo');
      const rulesFile = path.join(sandboxDir, 'private.release-audit.local.json');
      writeFile({ rootDir: repoDir, relativePath: 'src/note.txt', content: 'token=my-private-codename-xyz\n' });
      fs.writeFileSync(
        rulesFile,
        JSON.stringify({
          extraLiteralTerms: ['my-private-codename'],
          extraRegexPatterns: [{ name: 'local-custom-tag', pattern: 'codename-[a-z]{3}', flags: 'i' }],
        }),
        'utf8',
      );

      const firstScan = exportScript.scanDirectoryForLeaks({
        rootDir: repoDir,
        rulesPath: rulesFile,
        allowSyntheticFixtures: false,
      });
      assert.equal(firstScan.hits.length, 2);
      assert.equal(firstScan.hits.some((h) => h.ruleId === 'local-literal-1'), true);
      assert.equal(firstScan.hits.some((h) => h.ruleId === 'local-custom-tag'), true);

      //M 使用命中指纹写入 allowlistSha256 后，对应命中精确豁免。
      fs.writeFileSync(
        rulesFile,
        JSON.stringify({
          extraLiteralTerms: ['my-private-codename'],
          extraRegexPatterns: [{ name: 'local-custom-tag', pattern: 'codename-[a-z]{3}', flags: 'i' }],
          allowlistSha256: firstScan.hits.map((h) => h.sha256),
        }),
        'utf8',
      );
      const allowedScan = exportScript.scanDirectoryForLeaks({
        rootDir: repoDir,
        rulesPath: rulesFile,
        allowSyntheticFixtures: false,
      });
      assert.equal(allowedScan.hits.length, 0);

      //G 将规则文件纳入 git 跟踪后，加载器必须硬拒绝。
      runGit(repoDir, ['init']);
      runGit(repoDir, ['config', 'user.email', 'ci@example.com']);
      runGit(repoDir, ['config', 'user.name', 'CI']);
      const trackedRules = path.join(repoDir, '.release-audit.local.json');
      fs.writeFileSync(trackedRules, JSON.stringify({ extraLiteralTerms: ['secret-term'] }), 'utf8');
      runGit(repoDir, ['add', '.release-audit.local.json']);
      assert.throws(() => {
        exportScript.loadLocalAuditRules({ searchDir: repoDir, rulesPath: trackedRules });
      }, /已被 git 跟踪/u);
    });
  });

  bunTest.test('4. git ls-files -z 导出绝不泄露未跟踪的 .vscode/、.claude/、*.local.* 与 *.har', () => {
    withTempDir('git-ls-files-export', (sandboxDir) => {
      const repoDir = path.join(sandboxDir, 'repo');
      const outDir = path.join(sandboxDir, 'clean-out');
      writeFile({ rootDir: repoDir, relativePath: 'src/index.ts', content: 'export const ready = true;\n' });
      writeFile({ rootDir: repoDir, relativePath: 'README.md', content: '# Clean Repo\n' });
      //M 写入未跟踪的本地敏感文件（含真实样式泄露内容）。
      writeFile({ rootDir: repoDir, relativePath: '.vscode/settings.json', content: '{"a":1}\n' });
      writeFile({ rootDir: repoDir, relativePath: '.claude/memory.md', content: 'private notes\n' });
      writeFile({ rootDir: repoDir, relativePath: 'debug.local.json', content: '{"k":"secret"}\n' });
      writeFile({ rootDir: repoDir, relativePath: 'capture.har', content: '{"log":{}}\n' });

      runGit(repoDir, ['init']);
      runGit(repoDir, ['config', 'user.email', 'ci@example.com']);
      runGit(repoDir, ['config', 'user.name', 'CI']);
      runGit(repoDir, ['add', 'src/index.ts', 'README.md']);

      const result = exportScript.exportCleanRelease({
        sourceDir: repoDir,
        outDir,
        noLocalRules: true,
      });
      assert.equal(result.usedGitLsFiles, true);
      assert.equal(result.exportedFileCount, 2);
      assert.equal(result.leakHits.length, 0);
      assert.equal(fs.existsSync(path.join(outDir, 'src/index.ts')), true);
      assert.equal(fs.existsSync(path.join(outDir, '.vscode')), false);
      assert.equal(fs.existsSync(path.join(outDir, '.claude')), false);
      assert.equal(fs.existsSync(path.join(outDir, 'debug.local.json')), false);
      assert.equal(fs.existsSync(path.join(outDir, 'capture.har')), false);
    });
  });

  bunTest.test('5. Build_Shell.ts 动态生成 0x1f 分隔的 --remap-path-prefix 且支持含空格路径', () => {
    const built = buildShellScript.buildRemapRustflags({
      repoRoot: ['D:', 'work space', 'jimubots'].join('\\'),
      cargoHome: ['C:', 'Users', 'example user', '.cargo'].join('\\'),
      rustupHome: ['C:', 'Users', 'example user', '.rustup'].join('\\'),
      targetDir: ['D:', 'shared cache', 'target'].join('\\'),
      platform: 'win32',
      existingEncoded: '-Ctarget-feature=+crt-static',
    });
    assert.equal(built.flags[0], '-Ctarget-feature=+crt-static');
    assert.equal(built.flags.some((f) => f.endsWith('=/rustup')), true);
    assert.equal(built.flags.some((f) => f.endsWith('=/cargo')), true);
    assert.equal(built.flags.some((f) => f.endsWith('=/jimubots')), true);
    assert.equal(built.flags.some((f) => f.endsWith('=/target')), true);
    assert.equal(built.encoded.split('\x1f').length, built.flags.length);
  });

  bunTest.test('6. #290 公开导出默认排除 tests/、web/tests/ 与 *.test.*，传 --include-tests 时按需包含', () => {
    const defaultOpts = exportScript.parseExportArgs({ args: ['--check-only'], repoRoot: REPO_ROOT });
    assert.equal(defaultOpts.includeTests, false);
    const withTestsOpts = exportScript.parseExportArgs({
      args: ['--check-only', '--include-tests'],
      repoRoot: REPO_ROOT,
    });
    assert.equal(withTestsOpts.includeTests, true);

    assert.equal(
      exportScript.isExcludedRelativePath({ relativePath: 'tests/Stage0.test.ts', isDirectory: false }),
      true,
    );
    assert.equal(
      exportScript.isExcludedRelativePath({ relativePath: 'web/tests/ChatWeb.test.ts', isDirectory: false }),
      true,
    );
    assert.equal(
      exportScript.isExcludedRelativePath({
        relativePath: 'ztools/eslint-plugin-jimubots/Plugin.test.ts',
        isDirectory: false,
      }),
      true,
    );
    assert.equal(
      exportScript.isExcludedRelativePath({
        relativePath: 'tests/Stage0.test.ts',
        isDirectory: false,
        includeTests: true,
      }),
      false,
    );

    withTempDir('test-free-export', (sandboxDir) => {
      const repoDir = path.join(sandboxDir, 'repo');
      const outPublic = path.join(sandboxDir, 'out-public');
      const outWithTests = path.join(sandboxDir, 'out-with-tests');
      writeFile({ rootDir: repoDir, relativePath: 'src/app.ts', content: 'export const ok = true;\n' });
      writeFile({ rootDir: repoDir, relativePath: 'tests/App.test.ts', content: 'export const t = 1;\n' });
      writeFile({ rootDir: repoDir, relativePath: 'web/tests/Ui.test.ts', content: 'export const w = 1;\n' });
      writeFile({
        rootDir: repoDir,
        relativePath: 'ztools/eslint-plugin-jimubots/Plugin.test.ts',
        content: 'export const p = 1;\n',
      });
      writeFile({
        rootDir: repoDir,
        relativePath: 'ztools/eslint-plugin-jimubots/index.mjs',
        content: 'export default {};\n',
      });

      const pubRes = exportScript.exportCleanRelease({ sourceDir: repoDir, outDir: outPublic, noLocalRules: true });
      assert.equal(pubRes.leakHits.length, 0);
      assert.equal(pubRes.exportedFileCount, 2);
      assert.equal(fs.existsSync(path.join(outPublic, 'src/app.ts')), true);
      assert.equal(fs.existsSync(path.join(outPublic, 'ztools/eslint-plugin-jimubots/index.mjs')), true);
      assert.equal(fs.existsSync(path.join(outPublic, 'tests')), false);
      assert.equal(fs.existsSync(path.join(outPublic, 'web/tests')), false);
      assert.equal(fs.existsSync(path.join(outPublic, 'ztools/eslint-plugin-jimubots/Plugin.test.ts')), false);

      const fullRes = exportScript.exportCleanRelease({
        sourceDir: repoDir,
        outDir: outWithTests,
        includeTests: true,
        noLocalRules: true,
      });
      assert.equal(fullRes.leakHits.length, 0);
      assert.equal(fullRes.exportedFileCount, 5);
      assert.equal(fs.existsSync(path.join(outWithTests, 'tests/App.test.ts')), true);
      assert.equal(fs.existsSync(path.join(outWithTests, 'web/tests/Ui.test.ts')), true);
      assert.equal(fs.existsSync(path.join(outWithTests, 'ztools/eslint-plugin-jimubots/Plugin.test.ts')), true);
    });
  });
});
