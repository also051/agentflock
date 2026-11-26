#!/usr/bin/env node
/**
 * 演示 Agent：读取 stdin 的指令，流式输出一段 Markdown。
 * 用于无需真实 CLI 的端到端验证。
 * 在「成员」中把命令设为：node scripts/demo-agent.mjs
 */
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
});
process.stdin.on('end', async () => {
  const prompt = input.trim() || '（没有收到内容）';
  const text = [
    `收到远程指令：**${prompt}**`,
    '',
    '> 这是演示 Agent。把「成员」里的执行命令换成你电脑上的 `claude -p` / `codex exec -` / `claude -p` / `dsh`，即可驱动真实 CLI。',
    '',
    '### 执行过程',
    '- [x] 解析需求',
    '- [x] 检查项目上下文',
    '- [x] 生成结果并流式回传',
    '',
    '演示完成。手机、电脑上的其他设备都能实时看到这段输出。',
    '',
  ].join('\n');

  for (let i = 0; i < text.length; i += 12) {
    process.stdout.write(text.slice(i, i + 12));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});
