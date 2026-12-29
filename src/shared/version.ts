/**
 * 应用唯一版本与品牌真源：
 * package.json / plugin/plugin.json / MCP Server / UI 统一引用，避免版本检查出现两个不同数字。
 * v2.0.0：全局品牌升级为 AgentSidecar（agent-sidecar），保留旧品牌兼容别名。
 */
export const APP_VERSION = '2.0.0';
export const APP_NAME = 'AgentSidecar';
export const APP_ID = 'agent-sidecar';

/** 旧品牌兼容别名（老数据目录 / 旧鉴权头 / 旧环境变量等兼容引用，勿用于新展示文案） */
export const LEGACY_APP_NAME = 'Agent拼好饭';
export const LEGACY_APP_ID = 'agent-pinhaofan';
