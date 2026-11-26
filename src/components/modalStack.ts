/**
 * 弹窗层级栈
 *
 * 多个全屏弹层（总览 / 记忆 / 提案 / 主动提醒）可能叠在一起，
 * 只有「最上层」应该响应 Escape 与遮罩点击，否则一次按键会关掉全部弹窗。
 *
 * 用法：
 *   useModalLayer('proposal', open);                 // 打开时入栈，关闭/卸载时出栈
 *   if (!isTopModal('proposal')) return;             // 事件处理器里先判顶层
 *
 * 入栈顺序 = 打开顺序（后打开的在上面），与 z-index 无关；
 * Toast 与图片 Lightbox 不参与（它们保持 z-[80]，不拦截 Escape）。
 */
import { useEffect } from 'react';

const stack: string[] = [];

function push(id: string): void {
  const index = stack.indexOf(id);
  if (index >= 0) stack.splice(index, 1);
  stack.push(id);
}

function remove(id: string): void {
  const index = stack.indexOf(id);
  if (index >= 0) stack.splice(index, 1);
}

/** 当前弹层是否位于最上层（没有弹层时返回 false） */
export function isTopModal(id: string): boolean {
  return stack.length > 0 && stack[stack.length - 1] === id;
}

/** 弹层打开时注册到层级栈，关闭或卸载时自动出栈 */
export function useModalLayer(id: string, open: boolean): void {
  useEffect(() => {
    if (!open) {
      remove(id);
      return;
    }
    push(id);
    return () => remove(id);
  }, [id, open]);
}
