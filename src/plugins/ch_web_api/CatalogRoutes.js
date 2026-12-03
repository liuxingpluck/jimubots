// @ts-check
/**
 * 积木 AI 模型与工具目录只读查询路由模块（归属 ch_web_api 插件目录）：
 * 暴露 GET /api/models（脱敏供应商模型清单）与 GET /api/tools（全部已注册工具目录清单）。
 */
import * as chatHelpers from './ChatHelpers.js';

/**
 * 从配置快照提取全部可用脱敏模型选项（绝不含 apiKey 与 proxy 凭据）。
 * 建议英文：buildSanitizedModelList
 * @param {{ readonly config: import('../../Types.ts').ConfigSnapshot }} input 只读配置快照。
 * @returns {Array<{
 *   readonly id: string,
 *   readonly provider: string,
 *   readonly model: string,
 *   readonly api: string,
 * }>} 模型列表。
 */
function 构造脱敏模型清单(input) {
  /** @type {Array<{ readonly id: string, readonly provider: string, readonly model: string, readonly api: string }>} */
  const models = [];
  const seen = new Set();
  for (const provider of Object.values(input.config.providers)) {
    for (const rawModel of provider.models) {
      const modelName = rawModel.trim();
      if (modelName.length === 0) {
        continue;
      }
      const fullId = `${provider.id}/${modelName}`;
      if (seen.has(fullId)) {
        continue;
      }
      seen.add(fullId);
      models.push({
        id: fullId,                /** 完整模型标识（provider/model） */
        provider: provider.id,     /** 上游供应商唯一标识 */
        model: modelName,          /** 纯模型名称 */
        api: provider.api,         /** 上游协议类型 */
      });
    }
  }
  return models;
}

/**
 * 注册模型目录与工具目录只读查询路由（GET /api/models 与 GET /api/tools）。
 * 建议英文：registerCatalogRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与总线门面依赖。
 */
export function 注册目录查询路由(deps) {
  const bus = deps.bus;

  deps.app.get('/api/models', async (req) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const config = bus.readVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '读取供应商模型列表供顶部选择器使用',
    });
    const models = 构造脱敏模型清单({ config });
    return { ok: true, count: models.length, models };
  });

  deps.app.get('/api/tools', async (req) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const tools = bus.callFn({
      from: 'ch_web_api',
      plugin: 'tools',
      fn: 'listAll',
      args: [],
      reason: '读取全部已注册工具清单供前端展示',
    });
    return { ok: true, count: tools.length, tools };
  });
}
