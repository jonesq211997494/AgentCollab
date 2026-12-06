import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initMotion } from './motion';
// 界面字体随应用打包：拉丁字母和数字用 Inter，中文用思源黑体（Noto Sans SC，按字符分片按需加载），代码用 JetBrains Mono；见 styles.css 的 --font
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import '@fontsource-variable/noto-sans-sc';
import './styles.css';

initMotion();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
