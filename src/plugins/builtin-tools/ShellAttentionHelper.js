// @ts-check
/**
 * 积木 AI 桌面壳任务栏闪烁提醒辅助模块（归属 plugins/builtin-tools 插件目录）：
 * 1. 核心职责：从 config.yaml 的 ports.shell（或环境变量 JIMUBOTS_SHELL_PORT）解析桌面壳控制端口，
 *    向 POST http://127.0.0.1:<shellPort>/shell/attention 发起轻量闪烁提醒，无桌面壳或离线测试时静默跳过；
 * 2. 核心导出：触发桌面任务栏闪烁（供 CommandApprovalStore 与 ch_web_api/ApprovalRoutes 调用）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/** 桌面壳闪烁控制请求最大等待毫秒数（快速失败，绝不阻塞主流程）。 */
const SHELL_ATTENTION_TIMEOUT_MS = 1_500;

/**
 * 从配置快照或环境变量解析桌面壳本地回环控制端口号（无效或未配置返回 0）。
 * @param {import('../../types/Types.ts').ConfigSnapshot} config 全局配置快照。
 * @returns {number} 合法控制端口号，未配置返回 0。
 */
function 解析桌面壳控制端口(config) {
  const envPort = Number(process.env.JIMUBOTS_SHELL_PORT);                     // 可选环境变量显式指定的壳端口
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65_535) {
    return envPort;
  }
  if (!recordUtils.isPlainObject(config.raw)) return 0;

  const portsObj = recordUtils.toPlainObject(config.raw.ports);                // config.yaml ports 区块
  const cfgPort = Number(portsObj.shell);                                      // 配置中声明的 shell 控制口
  if (Number.isInteger(cfgPort) && cfgPort > 0 && cfgPort <= 65_535) {
    return cfgPort;
  }
  return 0;
}

/**
 * 尽最大努力触发桌面壳任务栏窗口闪烁提醒（用于新消息到达或 CLI 命令待审核提醒）。
 * 调用方：CommandApprovalStore.js、ch_web_api/ApprovalRoutes.js。
 * 建议英文：triggerShellAttention
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly fromModule: string }} input 总线与调用源模块名。
 * @returns {Promise<boolean>} 桌面壳返回 flashed=true 时返回 true，否则返回 false。
 */
export async function 触发桌面任务栏闪烁(input) {
  const config = input.bus.ReadVal({
    from: input.fromModule,
    plugin: 'resources',
    key: 'config',
    reason: '读取桌面壳 ports.shell 控制口以触发任务栏闪烁提醒',
  });
  const shellPort = 解析桌面壳控制端口(config);                                // 解析后的桌面壳控制口
  if (shellPort === 0) return false;

  const ac = new AbortController();                                            // 短超时中止控制器
  const timerId = setTimeout(() => ac.abort(), SHELL_ATTENTION_TIMEOUT_MS);
  try {
    const res = await fetch(`http://127.0.0.1:${String(shellPort)}/shell/attention`, {
      method: 'POST',
      signal: ac.signal,
    });
    if (!res.ok) return false;

    /** 解析后的桌面壳 JSON 响应 @type {unknown} */
    const rawJson = await res.json().catch(() => ({}));
    const payload = recordUtils.toPlainObject(rawJson);
    return payload.flashed === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timerId);
  }
}
