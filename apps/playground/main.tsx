/**
 * JimuBots 双形态学习系统前端入口（main.tsx）：
 * 挂载 React 19 根节点并渲染 App.tsx。
 */
import * as React from 'react';
import * as reactDomClient from 'react-dom/client';
import * as appMod from './App.tsx';

/** 定位挂载容器并渲染根应用。 */
function mountPlaygroundApp(): void {
  const rootElement = document.getElementById('root');
  if (rootElement === null) {
    throw new Error('apps/playground/main.tsx：未找到 #root 挂载节点');
  }
  const reactRoot = reactDomClient.createRoot(rootElement);
  reactRoot.render(
    <React.StrictMode>
      <appMod.App />
    </React.StrictMode>,
  );
}

mountPlaygroundApp();
