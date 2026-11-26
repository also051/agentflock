#!/usr/bin/env node
/**
 * 测试用假 `tailscale whois --json`。
 * 由 auth-e2e 通过 `TAILSCALE_WHOIS_CMD` 注入；生产构建会忽略该变量。
 */
const ip = process.argv[process.argv.length - 1];
const users = {
  '100.64.0.5': { login: 'me@example.com', node: 'node-1' },
  '100.64.0.6': { login: 'other@example.com', node: 'node-2' },
};

const entry = users[ip];
if (!entry) {
  process.exitCode = 1;
} else {
  process.stdout.write(
    JSON.stringify({
      User: { LoginName: entry.login },
      Node: { ID: entry.node },
    }),
  );
}
