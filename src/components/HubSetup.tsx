import { useState } from 'react';
import { Loader2, Radio, Server } from 'lucide-react';
import { setHubBase } from '../api';

function normalize(value: string): string {
  let url = value.trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  return url.replace(/\/+$/, '');
}

export function HubSetup(): React.ReactElement {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async (): Promise<void> => {
    const base = normalize(url);
    if (!base) {
      setError('请填写 Hub 地址');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(10_000) });
      if (!health.ok) throw new Error(`Hub 返回 ${health.status}`);
      const version = await fetch(`${base}/api/version`, { signal: AbortSignal.timeout(10_000) });
      if (!version.ok) throw new Error(`协议版本接口返回 ${version.status}`);
      const info = (await version.json()) as { protocolVersion?: number; minClientProtocol?: number };
      if ((info.protocolVersion ?? 0) < (info.minClientProtocol ?? 1)) {
        throw new Error('App 版本过旧，请更新 App');
      }
      setHubBase(base);
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : '连接失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app-shell flex min-h-[100dvh] items-center justify-center bg-slate-100 px-5 py-10">
      <div className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-6 shadow-xl">
        <div className="flex items-center gap-3">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500 to-violet-500 text-white shadow-lg">
            <Radio className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-slate-800">连接你的 Hub</h1>
            <p className="mt-0.5 text-[11px] text-slate-400">Agent 群 · Android 客户端</p>
          </div>
        </div>

        <p className="mt-5 text-[12px] leading-relaxed text-slate-500">
          填写运行 Hub 的电脑的 Tailscale 地址。手机需要先登录同一个 tailnet，并保持 Tailscale 开启。
        </p>

        <label className="mt-4 block text-[11px] font-medium text-slate-500">Hub 地址</label>
        <div className="mt-1.5 flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 focus-within:border-indigo-300 focus-within:bg-white">
          <Server className="h-4 w-4 shrink-0 text-slate-400" />
          <input
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void connect();
            }}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="https://<机器名>.<tailnet>.ts.net"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-slate-700 outline-none placeholder:text-slate-400"
          />
        </div>
        <p className="mt-2 text-[10px] leading-relaxed text-slate-400">
          例如：<code className="rounded bg-slate-100 px-1 py-0.5">https://<机器名>.<tailnet>.ts.net</code>
        </p>

        {error && (
          <p className="mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] leading-relaxed text-rose-600">
            {error}
          </p>
        )}

        <button
          type="button"
          disabled={busy}
          onClick={() => void connect()}
          className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-indigo-500 to-violet-500 px-4 py-3 text-sm font-medium text-white shadow-sm transition hover:brightness-110 active:scale-[0.99] disabled:opacity-60"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Radio className="h-4 w-4" />}
          {busy ? '正在连接…' : '连接'}
        </button>
      </div>
    </div>
  );
}
