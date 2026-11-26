import { registerPlugin } from '@capacitor/core';

export interface ForegroundSyncPlugin {
  start(options: { hubUrl: string }): Promise<void>;
  stop(): Promise<void>;
  isRunning(): Promise<{
    running: boolean;
    connected: boolean;
    lastError: string;
    lastEventAt: number;
  }>;
  testNotification(): Promise<void>;
}

/** Android 原生前台服务：保持 SSE 长连接并发本地通知 */
export const ForegroundSync = registerPlugin<ForegroundSyncPlugin>('ForegroundSync');
