/**
 * 左侧「架构」子菜单积木栈（Stack-Doc）一键入口单测（#440）：
 * 1. 验证菜单路径、展示文案与悬浮提示常量；
 * 2. 验证浏览器环境下 `openStackDocPage` 以 `window.open('/stack-doc/', '_blank', 'noopener,noreferrer')` 打开新标签页；
 * 3. 验证 `web/ArchNavMenu.tsx` 与 `web/Main.tsx` 源码已正确接线且遵守前端扁平目录规范。
 */
import * as testMod from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as nativeLinks from '../NativeLinks.ts';

/** `web/` 目录绝对路径。 */
const WEB_DIR = path.resolve(import.meta.dirname, '..');

testMod.describe('#440 架构子菜单积木栈（Stack-Doc）一键入口', () => {
  testMod.test('菜单路径、标签与提示词符合规范', () => {
    testMod.expect(nativeLinks.STACK_DOC_ROUTE).toBe('/stack-doc/');
    testMod.expect(nativeLinks.STACK_DOC_MENU_LABEL).toBe('积木栈（Stack-Doc）');
    testMod.expect(nativeLinks.STACK_DOC_MENU_TOOLTIP).toBe('打开积木栈实时调用链与架构评审');
  });

  testMod.test('浏览器环境下 openStackDocPage 在新标签页打开 /stack-doc/ 且不覆盖当前对话页', () => {
    const openCalls: Array<{ readonly url: string; readonly target: string; readonly features: string }> = [];
    const globalRef = globalThis as unknown as { window?: unknown };
    const prevWindow = globalRef.window;

    globalRef.window = {
      open: (url: string, target: string, features: string): null => {
        openCalls.push({ url, target, features });
        return null;
      },
    };
    try {
      nativeLinks.openStackDocPage();
    } finally {
      globalRef.window = prevWindow;
    }

    testMod.expect(openCalls).toEqual([
      {
        url: '/stack-doc/',
        target: '_blank',
        features: 'noopener,noreferrer',
      },
    ]);
  });

  testMod.test('ArchNavMenu 与 Main.tsx 接线完整（含 4 项架构菜单入口）', () => {
    const menuSrc = fs.readFileSync(path.join(WEB_DIR, 'ArchNavMenu.tsx'), 'utf8');
    testMod.expect(menuSrc).toContain('架构画布');
    testMod.expect(menuSrc).toContain('骨架竖图');
    testMod.expect(menuSrc).toContain('架构原理');
    testMod.expect(menuSrc).toContain('nativeLinks.STACK_DOC_MENU_LABEL');
    testMod.expect(menuSrc).toContain('nativeLinks.STACK_DOC_MENU_TOOLTIP');
    testMod.expect(menuSrc).toContain('nativeLinks.openStackDocPage()');

    const mainSrc = fs.readFileSync(path.join(WEB_DIR, 'Main.tsx'), 'utf8');
    testMod.expect(mainSrc).toContain('<archNavMenu.ArchFlyoutMenu');
    testMod.expect(mainSrc).toContain('<archNavMenu.ArchMobileSwitch');
  });
});
