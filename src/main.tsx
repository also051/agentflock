import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { HubSetup } from './components/HubSetup';
import { getHubBase, isNativeApp } from './api';
import './index.css';

const container = document.getElementById('root');
if (!container) throw new Error('未找到 #root 挂载节点');

const native = isNativeApp();
const needsSetup = native && !getHubBase();

createRoot(container).render(
  <StrictMode>{needsSetup ? <HubSetup /> : <App />}</StrictMode>,
);

// 生产环境注册 Service Worker（PWA 安装与 Web Push 的前提）；原生壳不注册。
if (!native && import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {
      // 注册失败不影响主应用；可由用户手动刷新重试
    });
  });
}
