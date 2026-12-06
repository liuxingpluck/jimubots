// @ts-check
/**
 * 积木 AI AOBB 多开浏览器控制工具注册模块（归属 aobb 插件目录）：
 * 1. 核心职责：向 tools 骨架注册 6 个标准浏览器自动化工具
 *    （aobb_status / aobb_list_pages / aobb_navigate / aobb_snapshot / aobb_act / aobb_close_pages）；
 * 2. 安全边界：网络与实例调度委托 AobbClient.js，在 aobb_close_pages 强制锁死 keepAtLeastOne: true；
 * 3. 核心导出：AOBB_TOOL_NAMES / resolveAobbBaseUrl / registerAobbTools。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as aobbClient from './AobbClient.js';

/** 本插件注册的 6 个 AOBB 工具唯一名称清单。 */
export const AOBB_TOOL_NAMES = [
  'aobb_status',
  'aobb_list_pages',
  'aobb_navigate',
  'aobb_snapshot',
  'aobb_act',
  'aobb_close_pages',
];

/**
 * 向 Tools 骨架登记全部 6 个 AOBB 浏览器控制工具。
 * 调用方：由 src/plugins/aobb/Index.js 的 AobbPlugin.constructor 调用。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 */
export function registerAobbTools(input) {
  const bus = input.bus;

  /**
   * 辅助登记单个归属 aobb 的工具定义。
   * @param {Omit<import('../../types/Types.ts').ToolSpec, 'owner' | 'sessionKinds'>} spec 工具规格。
   */
  const addTool = (spec) => {
    bus.CallFn({
      from: 'aobb',
      plugin: 'tools',
      fn: 'register',
      args: [{ ...spec, owner: 'aobb', sessionKinds: ['front', 'work'] }],
      reason: `登记 AOBB 浏览器工具 ${spec.name}`,
    });
  };

  addTool({
    name: 'aobb_status',
    description: '检查本地 AOBB 多开浏览器健康状态及当前运行实例列表',
    parameters: { type: 'object', properties: {} },
    run: async (toolInput) => {
      const baseUrl = aobbClient.resolveAobbBaseUrl({ bus });
      try {
        const [health, instances] = await Promise.all([
          aobbClient.requestAobbJson({
            baseUrl, routePath: '/api/v1/health', method: 'GET',
            signal: toolInput.signal, timeoutMs: 5000,
          }),
          aobbClient.requestAobbJson({
            baseUrl, routePath: '/api/v1/ai/instances', method: 'GET',
            signal: toolInput.signal, timeoutMs: 5000,
          }),
        ]);
        return JSON.stringify({ ok: true, online: true, baseUrl, health, instances });
      } catch (err) {
        return JSON.stringify({
          ok: false, online: false, baseUrl, error: recordUtils.getErrorMessage(err), instances: [],
        });
      }
    },
  });

  addTool({
    name: 'aobb_list_pages',
    description: '列出指定或全部运行中 AOBB 浏览器实例当前打开的页面标签列表',
    parameters: {
      type: 'object',
      properties: { instanceId: { type: 'string', description: '可选浏览器实例 ID（缺省列举全部实例）' } },
    },
    run: async (toolInput) => {
      const baseUrl = aobbClient.resolveAobbBaseUrl({ bus });
      const explicitId = recordUtils.readStringField({ record: toolInput.args, keys: ['instanceId'] });
      if (explicitId.length > 0) {
        const pages = await aobbClient.requestAobbJson({
          baseUrl, routePath: `/api/v1/ai/instances/${encodeURIComponent(explicitId)}/pages`,
          method: 'GET', signal: toolInput.signal,
        });
        return JSON.stringify({ ok: true, instanceId: explicitId, ...pages });
      }
      const instPayload = await aobbClient.requestAobbJson({
        baseUrl, routePath: '/api/v1/ai/instances', method: 'GET', signal: toolInput.signal,
      });
      const ids = aobbClient.extractInstanceIds(instPayload);
      const results = await Promise.all(ids.map(async (id) => {
        const pageRes = await aobbClient.requestAobbJson({
          baseUrl, routePath: `/api/v1/ai/instances/${encodeURIComponent(id)}/pages`,
          method: 'GET', signal: toolInput.signal,
        });
        return { instanceId: id, ...pageRes };
      }));
      return JSON.stringify({ ok: true, count: results.length, instances: results });
    },
  });

  addTool({
    name: 'aobb_navigate',
    description: '确保 AOBB 浏览器实例在线并导航打开目标 URL（默认复用自身标签页）',
    requiredParams: ['url'],
    parameters: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '可选目标浏览器实例 ID' },
        url: { type: 'string', description: '目标页面 HTTP(S) URL 地址' },
        reuseOwnTab: { type: 'boolean', description: '是否复用自身标签页（默认 true）' },
      },
      required: ['url'],
    },
    run: async (toolInput) => {
      const baseUrl = aobbClient.resolveAobbBaseUrl({ bus });
      const targetUrl = recordUtils.readStringField({ record: toolInput.args, keys: ['url'] });
      if (targetUrl.length === 0) throw new Error('url 不能为空');
      let reuseOwnTab = true;
      if (typeof toolInput.args.reuseOwnTab === 'boolean') reuseOwnTab = toolInput.args.reuseOwnTab;
      const instanceId = await aobbClient.resolveTargetInstanceId({
        baseUrl,
        explicitId: recordUtils.readStringField({ record: toolInput.args, keys: ['instanceId'] }),
        forceEnsure: true,
        signal: toolInput.signal,
      });
      const navRes = await aobbClient.requestAobbJson({
        baseUrl,
        routePath: `/api/v1/ai/instances/${encodeURIComponent(instanceId)}/navigate`,
        method: 'POST',
        body: { url: targetUrl, reuseOwnTab },
        signal: toolInput.signal,
      });
      return JSON.stringify({ ok: true, instanceId, ...navRes });
    },
  });

  addTool({
    name: 'aobb_snapshot',
    description: '抓取 AOBB 指定页面的可交互元素引用与文本快照',
    parameters: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '可选目标浏览器实例 ID' },
        pageId: { type: 'string', description: '可选目标页面 ID' },
        maxElements: { type: 'number', description: '可选最大返回元素数量' },
        maxTextChars: { type: 'number', description: '可选最大文本字符数上限' },
      },
    },
    run: async (toolInput) => {
      const baseUrl = aobbClient.resolveAobbBaseUrl({ bus });
      const instanceId = await aobbClient.resolveTargetInstanceId({
        baseUrl,
        explicitId: recordUtils.readStringField({ record: toolInput.args, keys: ['instanceId'] }),
        signal: toolInput.signal,
      });
      /** @type {Record<string, unknown>} */
      const body = {};
      const pageId = recordUtils.readOptionalText({ record: toolInput.args, key: 'pageId', trim: true });
      if (pageId !== undefined) body.pageId = pageId;
      if (typeof toolInput.args.maxElements === 'number') body.maxElements = toolInput.args.maxElements;
      if (typeof toolInput.args.maxTextChars === 'number') body.maxTextChars = toolInput.args.maxTextChars;
      const snap = await aobbClient.requestAobbJson({
        baseUrl, routePath: `/api/v1/ai/instances/${encodeURIComponent(instanceId)}/snapshot`,
        method: 'POST', body, signal: toolInput.signal,
      });
      return JSON.stringify({ ok: true, instanceId, ...snap });
    },
  });

  addTool({
    name: 'aobb_act',
    description: '在 AOBB 指定页面上执行点击、输入、按键、滚动或脚本求值交互动作',
    requiredParams: ['action'],
    parameters: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '可选目标浏览器实例 ID' },
        pageId: { type: 'string', description: '可选目标页面 ID' },
        action: { type: 'string', description: '交互动作名（click / type / press / scroll / eval 等）' },
        ref: { type: 'string', description: '可选元素快照引用标识' },
        text: { type: 'string', description: '可选输入文本内容' },
        key: { type: 'string', description: '可选按键名' },
        deltaY: { type: 'number', description: '可选纵向滚动像素增量' },
        expression: { type: 'string', description: '可选求值表达式' },
        humanize: { type: 'boolean', description: '可选拟人化操作开关' },
      },
      required: ['action'],
    },
    run: async (toolInput) => {
      const baseUrl = aobbClient.resolveAobbBaseUrl({ bus });
      const action = recordUtils.readStringField({ record: toolInput.args, keys: ['action'] });
      if (action.length === 0) throw new Error('action 不能为空');
      const instanceId = await aobbClient.resolveTargetInstanceId({
        baseUrl,
        explicitId: recordUtils.readStringField({ record: toolInput.args, keys: ['instanceId'] }),
        signal: toolInput.signal,
      });
      /** @type {Record<string, unknown>} */
      const body = { action };
      for (const strKey of ['pageId', 'ref', 'text', 'key', 'expression']) {
        const val = recordUtils.readOptionalText({ record: toolInput.args, key: strKey, allowEmpty: true });
        if (val !== undefined) body[strKey] = val;
      }
      if (typeof toolInput.args.deltaY === 'number') body.deltaY = toolInput.args.deltaY;
      if (typeof toolInput.args.humanize === 'boolean') body.humanize = toolInput.args.humanize;
      const actRes = await aobbClient.requestAobbJson({
        baseUrl, routePath: `/api/v1/ai/instances/${encodeURIComponent(instanceId)}/act`,
        method: 'POST', body, signal: toolInput.signal,
      });
      return JSON.stringify({ ok: true, instanceId, ...actRes });
    },
  });

  addTool({
    name: 'aobb_close_pages',
    description: '关闭指定 AOBB 浏览器实例的若干标签页（强制至少保留一个标签页）',
    requiredParams: ['pageIds'],
    parameters: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '可选目标浏览器实例 ID' },
        pageIds: { type: 'array', items: { type: 'string' }, description: '待关闭页面 ID 列表' },
        keepAtLeastOne: { type: 'boolean', description: '强制保留至少一个标签页（恒为 true）' },
      },
      required: ['pageIds'],
    },
    run: async (toolInput) => {
      const baseUrl = aobbClient.resolveAobbBaseUrl({ bus });
      if (!Array.isArray(toolInput.args.pageIds)) throw new Error('pageIds 必须为字符串数组');
      const pageIds = toolInput.args.pageIds.filter((id) => typeof id === 'string' && id.trim().length > 0);
      const instanceId = await aobbClient.resolveTargetInstanceId({
        baseUrl,
        explicitId: recordUtils.readStringField({ record: toolInput.args, keys: ['instanceId'] }),
        signal: toolInput.signal,
      });
      const closeRes = await aobbClient.requestAobbJson({
        baseUrl,
        routePath: `/api/v1/ai/instances/${encodeURIComponent(instanceId)}/pages/close`,
        method: 'POST',
        body: { pageIds, keepAtLeastOne: true },
        signal: toolInput.signal,
      });
      return JSON.stringify({ ok: true, instanceId, keepAtLeastOne: true, ...closeRes });
    },
  });
}
