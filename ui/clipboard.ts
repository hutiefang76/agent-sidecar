/**
 * v1.6.1 共享剪贴板工具（App 工作台与总控 GlobalConsole 共用）。
 *
 * 关键修复：Antigravity MCP App 的 sandboxed iframe 会通过 Permissions-Policy
 * 拦截 navigator.clipboard.writeText()；而且如果在 execCommand('copy') 之前
 * 先 await navigator.clipboard.writeText()，await 会让浏览器丢失同步 user
 * activation，导致 document.execCommand('copy') 也一起失败。
 *
 * 因此必须先同步执行离屏 textarea + execCommand('copy')（保留同步 user
 * activation）；只有同步复制失败或返回 false 时，才异步回退到 Clipboard API。
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  // 1) 同步阶段：离屏 textarea + focus/select + execCommand('copy')
  //    注意：此处绝不能先 await，否则会丢失同步 user activation。
  if (typeof document !== 'undefined') {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.readOnly = true;
    textarea.setAttribute('readonly', '');
    textarea.setAttribute('aria-hidden', 'true');
    textarea.tabIndex = -1;
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '0';
    textarea.style.width = '1px';
    textarea.style.height = '1px';
    textarea.style.padding = '0';
    textarea.style.border = '0';
    textarea.style.outline = 'none';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    textarea.style.zIndex = '-1';

    const previousActive =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    document.body.appendChild(textarea);
    let copied = false;
    try {
      textarea.focus({ preventScroll: true });
      textarea.select();
      textarea.setSelectionRange(0, text.length);
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    } finally {
      if (textarea.parentNode) textarea.parentNode.removeChild(textarea);
      try {
        if (previousActive?.isConnected) {
          previousActive.focus({ preventScroll: true });
        }
      } catch {
        // 忽略焦点恢复失败
      }
    }
    if (copied) return true;
  }

  // 2) 异步兜底：仅当同步 execCommand('copy') 失败 / 返回 false 时才尝试 Clipboard API
  try {
    const clip =
      typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clip?.writeText) {
      await clip.writeText(text);
      return true;
    }
  } catch {
    // sandboxed iframe / 权限拒绝 / 无 user activation 都会走到这里
  }
  return false;
}
