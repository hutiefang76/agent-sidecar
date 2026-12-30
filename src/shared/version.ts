/**
 * 应用唯一版本与品牌真源：
 * package.json / plugin/plugin.json / MCP Server / UI 统一引用，避免版本检查出现两个不同数字。
 * v2.0.0：全局品牌升级为 AgentSidecar（agent-sidecar），保留旧品牌兼容别名。
 * v2.1.0：Codex 智能自动拉起看板（SSE 在线防重）+ 5 套标准化 Workflow 谱系与启动公示。
 * v2.1.1：Codex 优先使用桌面端右侧内置浏览器/页面标签打开看板，仅显式 openInBrowser: true 才拉起外部系统浏览器。
 * v2.2.0：门禁分层模型（build / regression / functional / check）+ 防伪门禁 0-Token 测评告警 + Agent→门禁边标注「验证」+ 监督提醒中立化。
 * v2.2.1：直派模式隐藏未激活内部主占位层（外部主直派时不再生成 boss:internal 占位节点）+ 审校 P2 收口（防伪门禁告警区分 0 门禁与仅 build、档位描述中立化、架构文档同步）。
 * v2.2.2：精准故障根因分类与原始线索直出（rawClue）+ 续跑再失败自动新开干净子 Agent。
 * v2.3.0：orchestrator 拆分为 retry-policy / digest-builder / host-focus / boss-coordinator 子模块 + 历史符号与档位描述中立化统一。
 * v2.4.0：orchestrator 二期拆分 gate-runner / autonomous-loop / global-overview / agent-executor 四个领域执行模块（宿主识别精简为单一 detectCurrentHostKind）。
 * v2.4.1：极速热修：Windows 裸 dsh.cmd 经 PATH 解析为真实路径根治启动失败 + 活跃流水线 0 子 Agent 时外部主节点显示执行中 + 根路由异常防二次写头。
 */
export const APP_VERSION = '2.4.1';
export const APP_NAME = 'AgentSidecar';
export const APP_ID = 'agent-sidecar';

/** 旧品牌兼容别名（老数据目录 / 旧鉴权头 / 旧环境变量等兼容引用，勿用于新展示文案） */
export const LEGACY_APP_NAME = 'Agent拼好饭';
export const LEGACY_APP_ID = 'agent-pinhaofan';
