/**
 * 应用唯一版本与品牌真源：
 * package.json / plugin/plugin.json / MCP Server / UI 统一引用，避免版本检查出现两个不同数字。
 * v2.0.0：全局品牌升级为 AgentSidecar（agent-sidecar），保留旧品牌兼容别名。
 * v2.1.0：Codex 智能自动拉起看板（SSE 在线防重）+ 5 套标准化 Workflow 谱系与启动公示。
 * v2.1.1：Codex 优先使用桌面端右侧内置浏览器/页面标签打开看板，仅显式 openInBrowser: true 才拉起外部系统浏览器。
 * v2.2.0：门禁分层模型（build / regression / functional / check）+ 防伪门禁 0-Token 测评告警 + Agent→门禁边标注「验证」+ 监督提醒中立化。
 */
export const APP_VERSION = '2.2.0';
export const APP_NAME = 'AgentSidecar';
export const APP_ID = 'agent-sidecar';

/** 旧品牌兼容别名（老数据目录 / 旧鉴权头 / 旧环境变量等兼容引用，勿用于新展示文案） */
export const LEGACY_APP_NAME = 'Agent拼好饭';
export const LEGACY_APP_ID = 'agent-pinhaofan';
