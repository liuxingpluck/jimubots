/**
 * JimuBots（积木Bot）唯一版本真相源读取模块：
 * 静态导入仓根 `version.json`（兼容 TypeScript NodeNext、JM006 与 `bun build --compile` 单二进制内嵌）。
 */

/** 仓根 `version.json` 提供的版本快照结构。 */
export interface VersionSnapshot {
  readonly appVersion: string;      /** 后端与主界面平台版本号 */
  readonly shellVersion: string;    /** 桌面壳子版本号 */
}

/**
 * 校验并归一化从 `version.json` 读取的语义化版本号字段。
 * @param rawValue 原始 JSON 字段值。
 * @param fieldName 版本字段名称。
 * @returns 去除首尾空白后的非空版本字符串。
 */
function normalizeVersionText(rawValue: unknown, fieldName: string): string {
  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    throw new Error(`version.json 缺少有效的非空版本号字段：${fieldName}`);
  }
  return rawValue.trim();
}

//M 通过静态路径 JSON 模块导入，确保 `bun build --compile` 将 version.json 内嵌进单二进制产物，零外部文件依赖。
const versionModule = await import('../../version.json', { with: { type: 'json' } });

/** 当前 JimuBots 平台版本号（沿用 0.x.xxx 三位迭代号规范，来自仓根 version.json）。 */
export const APP_VERSION = normalizeVersionText(versionModule.default.appVersion, 'appVersion');

/** 当前 JimuBots 桌面壳子版本号（来自仓根 version.json）。 */
export const SHELL_VERSION = normalizeVersionText(versionModule.default.shellVersion, 'shellVersion');

/**
 * 获取当前版本快照对象（同时包含平台版本与桌面壳子版本）。
 * @returns 只读版本快照。
 */
export function getVersionSnapshot(): VersionSnapshot {
  return {
    appVersion: APP_VERSION,        /** 后端与主界面平台版本号 */
    shellVersion: SHELL_VERSION,    /** 桌面壳子版本号 */
  };
}
