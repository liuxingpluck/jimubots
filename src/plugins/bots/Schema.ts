/**
 * bots 插件表结构向后兼容重导出垫片（严守 `#762` 零运行时迁移红线）：
 * 核心定义已冻结迁入 `../agent-core/BotsSchema.ts`，本路径保持原样导出以确保
 * `scripts/Db_Migrate.ts` 与 `src/plugins/swarm/index.ts` 零改动兼容。
 */
export * from '../agent-core/BotsSchema.ts';
