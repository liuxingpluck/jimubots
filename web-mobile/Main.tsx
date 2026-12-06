/**
 * 积木 AI 独立手机端浏览器启动入口：
 * 引入独立手机端 Sass 主样式表，并将 React 19 根组件挂载到 #root 容器。
 */
import * as reactDomClient from 'react-dom/client';
import * as appMod from './App.tsx';
import './styles/main.scss';

const rootEl = document.getElementById('root');
if (rootEl !== null) {
  const reactRoot = reactDomClient.createRoot(rootEl);
  reactRoot.render(<appMod.App />);
}
