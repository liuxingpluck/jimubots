/**
 * JimuBots #266 独立实验调用栈分层文档 React 19 入口（apps/stack-doc/Main.tsx）。
 */
import * as React from 'react';
import * as ReactDOM from 'react-dom/client';
import * as appMod from './App.tsx';

/**
 * 挂载独立调用栈分层文档页面到 `#root`。
 */
function bootstrapStackDoc(): void {
  const rootEl = document.getElementById('root');
  if (rootEl === null) return;

  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <appMod.App />
    </React.StrictMode>,
  );
}

bootstrapStackDoc();
