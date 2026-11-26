#!/usr/bin/env node
/**
 * 闲聊模式演示脚本：模拟总助主动开口。
 *
 * Bridge 以「文本流」模式（cliPreset=custom）启动它，stdout 就是最终消息内容。
 * 真实环境里这里应该是 kscc / Claude Code；测试用它来验证「闲聊走真实 run」的链路。
 *
 * 用法：node companion-demo-agent.mjs [内容]
 */
const text =
  process.argv[2] ||
  '今天过得怎么样？刚才路过楼下那家咖啡店，突然想起你上次说想试试手冲。';

console.log(text);
