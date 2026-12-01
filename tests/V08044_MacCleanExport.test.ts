/**
 * Task 5（#86 + #88 + #97）macOS 适配、零泄露干净导出与 GitHub Actions 工作流单元测试：
 * 1. 验证 Export_Clean_Release 排除规则（阻断 docs/协作、ztools/dsh-control、config.yaml、*.pem，
 *    同时显式保留 ztools/eslint-plugin-jimubots 与 ztools/check-rules）；
 * 2. 验证 scanDirectoryForLeaks 精确捕获注入的密钥、内网 IP 与本机绝对路径泄露，且干净目录返回 0 命中；
 * 3. 验证 Build.ts darwin 目标产物命名无 `.exe` 及 macOS 路径护栏兼容；
 * 4. 验证 Package_Mac.ts 组装干净便携包（jimubotsData 严格仅含 config.example.yaml）；
 * 5. 验证 .github/workflows/build-macos.yml 仅 workflow_dispatch 手动触发且零硬编码密钥。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as bunTest from 'bun:test';
import * as yaml from 'yaml';
import * as buildScript from '../scripts/Build.ts';
import * as exportScript from '../scripts/Export_Clean_Release.ts';
import * as packageMacScript from '../scripts/Package_Mac.ts';
import * as testTmp from './TestTmp.ts';

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/**
 * 在系统临时目录下创建隔离测试沙箱并自动执行回调与清理。
 * @param prefix 临时目录名称前缀。
 * @param task 隔离测试回调。
 */
function withTempDir(prefix: string, task: (dirPath: string) => void): void {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `jimubots-${prefix}-`));
  try {
    task(tempRoot);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

/**
 * 在指定根目录写入文件并自动创建父目录。
 * @param input 目标根目录、相对路径与文件内容单对象入参。
 */
function writeTreeFile(input: {
  readonly rootDir: string;
  readonly relativePath: string;
  readonly content: string;
}): void {
  const targetPath = path.join(input.rootDir, input.relativePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, input.content, 'utf8');
}

bunTest.describe('V08044 macOS 适配、零泄露导出与 CI 工作流验收', () => {
  bunTest.test('1. Export_Clean_Release 排除规则阻断内部与敏感路径，显式保留 CI Lint 与骨架工具', () => {
    const mustExcludePaths: ReadonlyArray<{ readonly relativePath: string; readonly isDirectory: boolean }> = [
      { relativePath: 'docs/协作', isDirectory: true },
      { relativePath: 'docs/协作/20261128_交接.md', isDirectory: false },
      { relativePath: 'docs/开发进度', isDirectory: true },
      { relativePath: 'docs/WINDOWS_BIGBROTHER_COLLAB_GUIDE.md', isDirectory: false },
      { relativePath: 'ztools/dsh-control', isDirectory: true },
      { relativePath: 'ztools/dsh-control/ca.pem', isDirectory: false },
      { relativePath: 'ztools/wait-relay', isDirectory: true },
      { relativePath: 'ztools/checklist-worker', isDirectory: true },
      { relativePath: 'ztools/sys-watch', isDirectory: true },
      { relativePath: '.git', isDirectory: true },
      { relativePath: 'node_modules', isDirectory: true },
      { relativePath: 'dist', isDirectory: true },
      { relativePath: 'cache', isDirectory: true },
      { relativePath: 'jimubotsData', isDirectory: true },
      { relativePath: '.env', isDirectory: false },
      { relativePath: '.env.local', isDirectory: false },
      { relativePath: 'config.yaml', isDirectory: false },
      { relativePath: 'config.yml', isDirectory: false },
      { relativePath: '.npmrc', isDirectory: false },
      { relativePath: '.netrc', isDirectory: false },
      { relativePath: 'credentials.json', isDirectory: false },
      { relativePath: 'sub/.npmrc', isDirectory: false },
      { relativePath: 'certs/internal.pem', isDirectory: false },
      { relativePath: 'certs/private.key', isDirectory: false },
      { relativePath: 'certs/store.p12', isDirectory: false },
      { relativePath: 'runtime/app.log', isDirectory: false },
      { relativePath: 'data/jimubots.sqlite', isDirectory: false },
      { relativePath: 'data/jimubots.db-wal', isDirectory: false },
    ];
    for (const entry of mustExcludePaths) {
      assert.equal(
        exportScript.isExcludedRelativePath(entry),
        true,
        `预期排除但未拦截：${entry.relativePath}`,
      );
    }

    const mustPreservePaths: ReadonlyArray<{ readonly relativePath: string; readonly isDirectory: boolean }> = [
      { relativePath: 'ztools/eslint-plugin-jimubots', isDirectory: true },
      { relativePath: 'ztools/eslint-plugin-jimubots/index.mjs', isDirectory: false },
      { relativePath: 'ztools/check-rules', isDirectory: true },
      { relativePath: 'ztools/check-rules/Check_Skeleton.ts', isDirectory: false },
      { relativePath: 'config.example.yaml', isDirectory: false },
      { relativePath: 'scripts/Build.ts', isDirectory: false },
      { relativePath: '.github/workflows/build-macos.yml', isDirectory: false },
    ];
    for (const entry of mustPreservePaths) {
      assert.equal(
        exportScript.isExcludedRelativePath(entry),
        false,
        `预期保留却被误排除：${entry.relativePath}`,
      );
    }

    withTempDir('export-filter', (sandboxDir) => {
      const fakeRepo = path.join(sandboxDir, 'repo');
      const cleanOut = path.join(sandboxDir, 'clean');
      writeTreeFile({ rootDir: fakeRepo, relativePath: 'src/ok.ts', content: 'export const ok = true;\n' });
      writeTreeFile({
        rootDir: fakeRepo,
        relativePath: 'ztools/eslint-plugin-jimubots/index.mjs',
        content: 'export const pluginOk = true;\n',
      });
      writeTreeFile({
        rootDir: fakeRepo,
        relativePath: 'ztools/check-rules/Check_Skeleton.ts',
        content: 'export const skeletonOk = true;\n',
      });
      writeTreeFile({ rootDir: fakeRepo, relativePath: 'config.example.yaml', content: 'server:\n  port: 30186\n' });
      //M 写入会被排除的敏感/内部条目，验证导出后完全消失且不触发泄露。
      writeTreeFile({
        rootDir: fakeRepo,
        relativePath: 'docs/协作/internal.md',
        content: ['F:', 'aidata', 'secret'].join('\\'),
      });
      writeTreeFile({
        rootDir: fakeRepo,
        relativePath: 'ztools/dsh-control/dsh.pem',
        content: ['-----BEGIN', ' PRIVATE KEY-----'].join(''),
      });
      writeTreeFile({
        rootDir: fakeRepo,
        relativePath: 'config.yaml',
        content: `api_key: ${['sk', 'realProdLeak9876543210'].join('-')}\n`,
      });
      writeTreeFile({ rootDir: fakeRepo, relativePath: 'config.yml', content: 'token: secret\n' });
      writeTreeFile({ rootDir: fakeRepo, relativePath: '.npmrc', content: '//registry.npmjs.org/:_authToken=tok\n' });
      writeTreeFile({ rootDir: fakeRepo, relativePath: '.netrc', content: 'machine example login u password p\n' });
      writeTreeFile({ rootDir: fakeRepo, relativePath: 'credentials.json', content: '{"secret":"x"}\n' });

      const exportResult = exportScript.exportCleanRelease({ sourceDir: fakeRepo, outDir: cleanOut });
      assert.equal(exportResult.leakHits.length, 0);
      assert.equal(exportResult.exportedFileCount, 4);
      assert.equal(fs.existsSync(path.join(cleanOut, 'ztools/eslint-plugin-jimubots/index.mjs')), true);
      assert.equal(fs.existsSync(path.join(cleanOut, 'ztools/check-rules/Check_Skeleton.ts')), true);
      assert.equal(fs.existsSync(path.join(cleanOut, 'config.example.yaml')), true);
      assert.equal(fs.existsSync(path.join(cleanOut, 'docs/协作')), false);
      assert.equal(fs.existsSync(path.join(cleanOut, 'ztools/dsh-control')), false);
      assert.equal(fs.existsSync(path.join(cleanOut, 'config.yaml')), false);
      assert.equal(fs.existsSync(path.join(cleanOut, 'config.yml')), false);
      assert.equal(fs.existsSync(path.join(cleanOut, '.npmrc')), false);
      assert.equal(fs.existsSync(path.join(cleanOut, '.netrc')), false);
      assert.equal(fs.existsSync(path.join(cleanOut, 'credentials.json')), false);

      //M 验证 --check-only（scanDirectoryForLeaks）同样将这些敏感文件报告为 forbidden-secret-file。
      const checkOnlyHits = exportScript.scanDirectoryForLeaks({ rootDir: fakeRepo, enforceForbiddenPaths: true });
      const flaggedFiles = new Set(checkOnlyHits.hits.map((h) => h.file));
      assert.equal(flaggedFiles.has('.npmrc'), true);
      assert.equal(flaggedFiles.has('.netrc'), true);
      assert.equal(flaggedFiles.has('config.yml'), true);
      assert.equal(flaggedFiles.has('credentials.json'), true);
    });
  });

  bunTest.test('2. scanDirectoryForLeaks 捕获密钥、内网 IP 与本机路径泄露，干净目录通过', () => {
    withTempDir('leak-scanner', (sandboxDir) => {
      const cleanDir = path.join(sandboxDir, 'clean-tree');
      writeTreeFile({
        rootDir: cleanDir,
        relativePath: 'README.md',
        content: '# JimuBots\nListen on 127.0.0.1:30186\n',
      });
      writeTreeFile({
        rootDir: cleanDir,
        relativePath: 'config.example.yaml',
        content: 'server:\n  host: 127.0.0.1\n  port: 30186\n  api_key: your_api_key_here\n',
      });

      const cleanScan = exportScript.scanDirectoryForLeaks({ rootDir: cleanDir });
      assert.equal(cleanScan.hits.length, 0);
      assert.equal(cleanScan.scannedFileCount, 2);

      //M 构造隔离的泄露样本（采用动态拼接以遵守 JM007 与自身零泄露约束）。
      const leakyDir = path.join(sandboxDir, 'leaky-tree');
      const leakedLines = [
        `win_home=${['C:', 'Users', 'devhost', 'notes.txt'].join('\\')}`,
        `win_cjk_home=${['C:', 'Users', '张三', 'notes.txt'].join('\\')}`,
        `mac_home=${['', 'Users', 'alice', 'workspace'].join('/')}`,
        `linux_home=${['', 'home', 'devhost', 'work'].join('/')}`,
        `lan_host=http://${['192', '168', '10', '130'].join('.')}:30186`,
        `gh_tok=${['ghp', 'AbCdEfGhIjKlMnOpQrSt123456'].join('_')}`,
        `gh_pat=${['github', 'pat', '11XYZ9876543210RealProdToken'].join('_')}`,
        `aws_ak=${['AKIA', 'IOSFODNN7EXAMPLE'].join('')}`,
        `json_api_key={"${['api', 'key'].join('_')}": "${['liveProdKey', '998877665544'].join('')}"}`,
        `model_key=${['sk', 'projRealLeakToken9988776655'].join('-')}`,
        ['-----BEGIN', ' RSA PRIVATE KEY-----'].join(''),
      ].join('\n');
      writeTreeFile({ rootDir: leakyDir, relativePath: 'notes/leaked.txt', content: leakedLines });

      const leakyScan = exportScript.scanDirectoryForLeaks({ rootDir: leakyDir, noLocalRules: true });
      const ruleIds = new Set(leakyScan.hits.map((hit) => hit.ruleId));
      assert.equal(ruleIds.has('host-win-user-path'), true);
      assert.equal(ruleIds.has('host-mac-user-path'), true);
      assert.equal(ruleIds.has('host-linux-user-path'), true);
      assert.equal(ruleIds.has('internal-lan-subnet'), true);
      assert.equal(ruleIds.has('secret-ghp-token'), true);
      assert.equal(ruleIds.has('secret-github-pat'), true);
      assert.equal(ruleIds.has('secret-aws-access-key'), true);
      assert.equal(ruleIds.has('secret-api-key-assignment'), true);
      assert.equal(ruleIds.has('secret-sk-key'), true);
      assert.equal(ruleIds.has('secret-private-key'), true);
      assert.equal(leakyScan.hits.every((hit) => hit.line >= 1), true);

      //M 验证排除占位用户名（macOS runner/Shared/example/user、Windows Public/Default）不误报。
      const safeUserDir = path.join(sandboxDir, 'safe-user-paths');
      const safeUserLines = [
        ['', 'Users', 'runner', 'work', 'jimubots'].join('/'),
        ['', 'Users', 'Shared', 'cache', 'tool'].join('/'),
        ['C:', 'Users', 'Public', 'Documents'].join('\\'),
      ].join('\n');
      writeTreeFile({ rootDir: safeUserDir, relativePath: 'docs/ci.md', content: safeUserLines });
      const safeUserScan = exportScript.scanDirectoryForLeaks({ rootDir: safeUserDir });
      assert.equal(safeUserScan.hits.length, 0);
    });
  });

  bunTest.test('3. Build.ts darwin 目标产物命名严格无 .exe，且跨平台本机探针判断正确', () => {
    assert.equal(buildScript.getExeSuffix('bun-darwin-arm64'), '');
    assert.equal(buildScript.getExeSuffix('bun-darwin-x64'), '');
    assert.equal(buildScript.getExeSuffix('bun-linux-x64'), '');
    assert.equal(buildScript.getExeSuffix('bun-windows-x64'), '.exe');
    assert.equal(buildScript.getOutputBinaryName({ target: 'bun-darwin-arm64' }), 'jimubots-server');
    assert.equal(buildScript.getOutputBinaryName({ target: 'bun-darwin-x64' }), 'jimubots-server');
    assert.equal(buildScript.getOutputBinaryName({ platform: 'darwin' }), 'jimubots-server');
    assert.equal(buildScript.getOutputBinaryName({ platform: 'win32' }), 'jimubots-server.exe');

    assert.equal(
      buildScript.isRunnableOnCurrentHost({ target: 'bun-darwin-arm64', platform: 'darwin', arch: 'arm64' }),
      true,
    );
    assert.equal(
      buildScript.isRunnableOnCurrentHost({ target: 'bun-darwin-arm64', platform: 'win32', arch: 'x64' }),
      false,
    );
    assert.equal(
      buildScript.isRunnableOnCurrentHost({ target: 'bun-darwin-x64', platform: 'darwin', arch: 'arm64' }),
      false,
    );

    const macRunnerOut = ['', 'opt', 'runner', 'jimubots', 'dist'].join('/');
    const macBlocked = buildScript.getBlockedOutReason(macRunnerOut, macRunnerOut, REPO_ROOT);
    assert.equal(macBlocked, undefined);
  });

  bunTest.test('4. Package_Mac.ts 组装干净便携包且预置同源零密钥 config.yaml 与根级 SKILL.md', () => {
    withTempDir('package-mac', (sandboxDir) => {
      const fakeRepo = path.join(sandboxDir, 'repo');
      const fakeDist = path.join(fakeRepo, 'dist');
      const fakeApp = path.join(sandboxDir, 'JimuBots.app');
      const outDir = path.join(sandboxDir, 'mac-stage');

      writeTreeFile({ rootDir: fakeRepo, relativePath: 'config.example.yaml', content: 'server:\n  port: 30186\n' });
      writeTreeFile({
        rootDir: fakeRepo,
        relativePath: 'web/public/SKILL.md',
        content: '# JimuBots Local Control\n',
      });
      writeTreeFile({
        rootDir: fakeRepo,
        relativePath: 'docs/architecture-map.html',
        content: '<!doctype html><title>Arch</title>',
      });
      writeTreeFile({ rootDir: fakeDist, relativePath: 'jimubots-server', content: '#!/bin/sh\necho jimubots v0.8\n' });
      for (const subdir of packageMacScript.MAC_STATIC_SUBDIRS) {
        writeTreeFile({ rootDir: fakeDist, relativePath: `${subdir}/index.html`, content: `<h1>${subdir}</h1>` });
      }
      writeTreeFile({ rootDir: fakeApp, relativePath: 'Contents/MacOS/jimubots', content: 'stub-app' });

      const opts = packageMacScript.parsePackageMacArgs({
        args: ['--out', outDir, '--dist', fakeDist, '--arch', 'arm64', '--app-bundle', fakeApp, '--skip-smoke'],
        repoRoot: fakeRepo,
      });
      const staged = packageMacScript.stageMacBundle(opts);

      assert.equal(staged.arch, 'arm64');
      assert.equal(staged.docsCopied, true);
      assert.equal(staged.skillMdCopied, true);
      assert.deepEqual(staged.dataDirEntries, ['config.example.yaml', 'config.yaml']);
      assert.equal(fs.existsSync(path.join(outDir, 'SKILL.md')), true);
      assert.equal(fs.existsSync(path.join(outDir, 'jimubotsData/config.yaml')), true);
      assert.equal(
        fs.readFileSync(path.join(outDir, 'jimubotsData/config.yaml'), 'utf8'),
        fs.readFileSync(path.join(outDir, 'jimubotsData/config.example.yaml'), 'utf8'),
      );
      assert.equal(fs.existsSync(path.join(outDir, 'runtime/jimubots-server')), true);
      assert.equal(fs.existsSync(path.join(outDir, 'runtime/web/index.html')), true);
      assert.equal(fs.existsSync(path.join(outDir, 'runtime/checklist/index.html')), true);
      assert.equal(fs.existsSync(path.join(outDir, 'runtime/knowledge/index.html')), true);
      assert.equal(fs.existsSync(path.join(outDir, 'runtime/playground/index.html')), true);
      assert.equal(fs.existsSync(path.join(outDir, 'runtime/docs/architecture-map.html')), true);
      assert.equal(fs.existsSync(path.join(outDir, 'JimuBots.app/Contents/Resources/runtime/jimubots-server')), true);
      assert.equal(
        fs.existsSync(path.join(outDir, 'JimuBots.app/Contents/Resources/runtime/config.example.yaml')),
        true,
      );
      assert.equal(fs.existsSync(path.join(outDir, 'README-macOS.txt')), true);

      const readmeText = fs.readFileSync(staged.readmePath, 'utf8');
      assert.equal(readmeText.includes('xattr -cr'), true);

      const dmgReadmeText = packageMacScript.buildMacDmgReadme('arm64');
      assert.equal(dmgReadmeText.includes('~/Library/Application Support/JimuBots/jimubotsData/'), true);
      assert.equal(dmgReadmeText.includes('./runtime/jimubots-server'), false);
    });
  });

  bunTest.test('5. .github/workflows/build-macos.yml 结构合法、仅 workflow_dispatch 且零硬编码密钥', () => {
    const workflowPath = path.join(REPO_ROOT, '.github', 'workflows', 'build-macos.yml');
    assert.equal(fs.existsSync(workflowPath), true, '缺少 .github/workflows/build-macos.yml');

    const rawYaml = fs.readFileSync(workflowPath, 'utf8');
    const parsed = yaml.parse(rawYaml) as Record<string, unknown>;
    assert.equal(typeof parsed, 'object');
    assert.notEqual(parsed, null);

    const onSection = parsed.on as Record<string, unknown>;
    assert.deepEqual(Object.keys(onSection), ['workflow_dispatch']);

    const dispatchSection = onSection.workflow_dispatch as Record<string, unknown>;
    const inputs = dispatchSection.inputs as Record<string, Record<string, unknown>>;
    assert.equal(inputs.runner?.default, 'macos-15');
    assert.deepEqual(inputs.runner?.options, ['macos-15', 'macos-latest', 'macos-15-xlarge']);
    assert.equal(inputs.arch?.default, 'arm64');
    assert.deepEqual(inputs.arch?.options, ['arm64', 'x64']);

    assert.equal(rawYaml.includes('Export_Clean_Release.ts --check-only'), true);
    assert.equal(rawYaml.includes('cargo tauri build'), true);
    assert.equal(rawYaml.includes('/api/health'), true);

    //G 工作流自身通过零泄露扫描，确保零硬编码密钥或内网路径。
    withTempDir('workflow-leak-check', (sandboxDir) => {
      writeTreeFile({ rootDir: sandboxDir, relativePath: '.github/workflows/build-macos.yml', content: rawYaml });
      const scan = exportScript.scanDirectoryForLeaks({ rootDir: sandboxDir, allowSyntheticFixtures: false });
      assert.equal(scan.hits.length, 0);
    });
  });

  bunTest.test('6. Export_Clean_Release --out 拒绝根目录、源目录、父目录及内部子目录以防误删', () => {
    withTempDir('export-out-guard', (sandboxDir) => {
      const parentGuardFile = path.join(sandboxDir, 'keep-parent.txt');
      fs.writeFileSync(parentGuardFile, 'parent-must-survive', 'utf8');

      const fakeRepo = path.join(sandboxDir, 'repo');
      writeTreeFile({ rootDir: fakeRepo, relativePath: 'src/Main.ts', content: 'export const ok = 1;\n' });
      writeTreeFile({ rootDir: fakeRepo, relativePath: 'cache/keep.txt', content: 'keep\n' });

      const unsafeOutDirs: readonly string[] = [
        path.parse(fakeRepo).root,
        sandboxDir,
        fakeRepo,
        path.join(fakeRepo, 'src'),
        path.join(fakeRepo, 'cache', 'clean-out'),
      ];
      for (const badOut of unsafeOutDirs) {
        assert.throws(() => {
          exportScript.exportCleanRelease({ sourceDir: fakeRepo, outDir: badOut });
        }, /安全拦截/u);
      }

      assert.equal(fs.readFileSync(parentGuardFile, 'utf8'), 'parent-must-survive');
      assert.equal(fs.existsSync(path.join(fakeRepo, 'src/Main.ts')), true);
      assert.equal(fs.existsSync(path.join(fakeRepo, 'cache/keep.txt')), true);
    });

    //M 验证尚不存在的 --out 落在指向 sourceDir 的符号链接之下时，同样通过最近现存祖先 realpath 被安全拦截。
    const symSandbox = testTmp.createSymlinkTestTempDir('export-sym-guard-');
    try {
      const symRepo = path.join(symSandbox, 'repo');
      writeTreeFile({ rootDir: symRepo, relativePath: 'src/Main.ts', content: 'export const ok = 1;\n' });
      const linkIntoRepo = path.join(symSandbox, 'link-into-repo');
      testTmp.createDirSymlink(symRepo, linkIntoRepo);

      assert.throws(() => {
        exportScript.exportCleanRelease({
          sourceDir: symRepo,
          outDir: path.join(linkIntoRepo, 'nonexistent-nested-out'),
        });
      }, /安全拦截/u);
      assert.equal(fs.existsSync(path.join(symRepo, 'src/Main.ts')), true);
    } finally {
      testTmp.removeTestTempDir(symSandbox);
    }
  });

  bunTest.test('7. .github/workflows/release.yml 最小权限、无凭证持久化、tag 防注入及安全发布策略校验', () => {
    const releaseWorkflowPath = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');
    assert.equal(fs.existsSync(releaseWorkflowPath), true, '缺少 .github/workflows/release.yml');

    const rawYaml = fs.readFileSync(releaseWorkflowPath, 'utf8');
    const parsed = yaml.parse(rawYaml) as {
      readonly on?: {
        readonly workflow_dispatch?: {
          readonly inputs?: { readonly publish_release?: { readonly default?: unknown } };
        };
      };
      readonly permissions?: { readonly contents?: unknown };
      readonly jobs?: Readonly<
        Record<
          string,
          {
            readonly permissions?: { readonly contents?: unknown };
            readonly steps?: ReadonlyArray<{
              readonly id?: string;
              readonly uses?: string;
              readonly with?: Readonly<Record<string, unknown>>;
              readonly env?: Readonly<Record<string, unknown>>;
              readonly run?: string;
            }>;
          }
        >
      >;
    };

    assert.equal(parsed.permissions?.contents, 'read');
    assert.equal(parsed.on?.workflow_dispatch?.inputs?.publish_release?.default, false);

    const jobs = parsed.jobs ?? {};
    for (const [jobId, jobSpec] of Object.entries(jobs)) {
      if (jobId === 'publish-release') {
        assert.equal(jobSpec.permissions?.contents, 'write');
      }
      if (jobId !== 'publish-release') {
        assert.equal(jobSpec.permissions?.contents, undefined);
      }
      for (const step of jobSpec.steps ?? []) {
        if (typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')) {
          assert.equal(step.with?.['persist-credentials'], false, `${jobId} checkout must disable persist-credentials`);
        }
      }
    }

    const metaStep = jobs['quality-gate']?.steps?.find((step) => step.id === 'meta');
    assert.notEqual(metaStep, undefined);
    assert.equal(metaStep?.env?.INPUT_RELEASE_TAG, '${{ inputs.release_tag }}');
    assert.equal(metaStep?.run?.includes('${{ inputs.release_tag }}'), false);
    assert.equal(metaStep?.run?.includes('^v[0-9]+\\.[0-9]+\\.[0-9]+([.-][0-9A-Za-z.-]+)?$'), true);

    const ghReleaseStep = jobs['publish-release']?.steps?.find(
      (step) => typeof step.uses === 'string' && step.uses.startsWith('softprops/action-gh-release@'),
    );
    assert.notEqual(ghReleaseStep, undefined);
    assert.equal(ghReleaseStep?.with?.target_commitish, '${{ github.sha }}');

    withTempDir('release-wf-leak-check', (sandboxDir) => {
      writeTreeFile({ rootDir: sandboxDir, relativePath: '.github/workflows/release.yml', content: rawYaml });
      const scan = exportScript.scanDirectoryForLeaks({ rootDir: sandboxDir, allowSyntheticFixtures: false });
      assert.equal(scan.hits.length, 0);
    });
  });
});
