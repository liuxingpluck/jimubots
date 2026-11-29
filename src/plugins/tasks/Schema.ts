/**
 * tasks 插件表结构向后兼容重导出垫片（严守 `#762` 零运行时迁移红线）：
 * 核心定义已原样冻结迁入 `../ctlist/TasksSchema.ts`（`tasks=v1`），
 * 本路径保持原样导出以确保离线迁移脚本与既有测试导入零改动。
 */
export * from '../ctlist/TasksSchema.ts';
