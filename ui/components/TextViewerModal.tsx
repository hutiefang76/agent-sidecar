import React, { useEffect } from 'react';
import { copyTextToClipboard } from '../clipboard.js';
import { SimpleMarkdown } from '../markdown.js';

/** v1.3.0：安全图片地址判定（仅允许 http(s) / 站内绝对路径 / 简单相对路径，拒绝 javascript:、data: 等危险协议） */
export function isSafeImageUrl(raw: string): boolean {
  const url = (raw ?? '').trim();
  if (!url) return false;
  if (/^https?:\/\//i.test(url)) return true;
  if (/^\/(?!\/)/.test(url)) return true;
  if (/^\.{1,2}\//.test(url)) return true;
  return false;
}

/** v1.3.0：从文本中提取安全图片地址（Markdown 图片语法 + 常见图片后缀直链） */
export function extractSafeImageUrls(
  text: string,
): Array<{ alt: string; url: string }> {
  const rawText = text ?? '';
  const found: Array<{ alt: string; url: string }> = [];
  const seen = new Set<string>();
  const push = (alt: string, url: string) => {
    const cleanUrl = url.trim();
    if (!isSafeImageUrl(cleanUrl) || seen.has(cleanUrl)) return;
    seen.add(cleanUrl);
    found.push({ alt: alt.trim(), url: cleanUrl });
  };
  const mdRe = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match: RegExpExecArray | null;
  while ((match = mdRe.exec(rawText)) !== null) {
    push(match[1] ?? '', match[2] ?? '');
  }
  const urlRe =
    /(https?:\/\/[^\s<>"'`]+?\.(?:png|jpe?g|gif|webp|svg|bmp)(?:\?[^\s<>"'`]*)?)/gi;
  while ((match = urlRe.exec(rawText)) !== null) {
    push('', match[1] ?? '');
  }
  return found;
}

/**
 * v1.3.0 只读长文本弹窗阅读器：
 * 干净居中模态窗体，支持 SimpleMarkdown、安全图片渲染（<img>）、一键复制、ESC / 点击遮罩关闭。
 */
export function TextViewerModal({
  title,
  text,
  markdown = false,
  mono = false,
  onClose,
  notify,
}: {
  title: string;
  text: string;
  markdown?: boolean;
  mono?: boolean;
  onClose: () => void;
  notify: (message: string) => void;
}): React.ReactElement {
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const images = markdown ? extractSafeImageUrls(text) : [];

  const handleCopy = () => {
    if (!text) {
      notify('没有可复制的内容');
      return;
    }
    void copyTextToClipboard(text)
      .then((ok) => notify(ok ? '已复制全文到剪贴板' : '复制失败，请手动选择文本复制'))
      .catch(() => notify('复制失败，请手动选择文本复制'));
  };

  return (
    <div
      className="text-viewer-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="text-viewer-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="text-viewer-head">
          <strong className="text-viewer-title" title={title}>
            {title}
          </strong>
          <span className="spacer" />
          <button
            type="button"
            className="text-viewer-copy"
            onClick={handleCopy}
            title="一键复制全文"
          >
            ⧉ 复制全文
          </button>
          <button
            type="button"
            className="text-viewer-close"
            onClick={onClose}
            title="关闭（ESC / 点击遮罩）"
          >
            ✕ 关闭
          </button>
        </div>
        <div className={`text-viewer-body ${mono ? 'mono' : ''}`}>
          {markdown ? (
            <SimpleMarkdown text={text || '（无正文）'} />
          ) : (
            <pre className="text-viewer-pre">{text || '（无正文）'}</pre>
          )}
          {images.length > 0 && (
            <div className="text-viewer-images">
              {images.map((img, idx) => (
                <figure key={`${img.url}-${idx}`} className="text-viewer-figure">
                  <img
                    src={img.url}
                    alt={img.alt || '附图'}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                  />
                  {img.alt && <figcaption>{img.alt}</figcaption>}
                </figure>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
