/**
 * JimuBots 单文件可执行程序专用薄入口：
 * 直接调用 Main.runMain（统一支持 version / serve / db-migrate 子命令），规避单文件二进制内虚拟路径检测差异。
 */
import * as mainMod from './Main.ts';

mainMod
  .runMain(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    let detail = String(err);
    if (err instanceof Error) {
      detail = err.message;
    }
    console.error(`[jimubots] 启动失败：${detail}`);
    process.exit(1);
  });
