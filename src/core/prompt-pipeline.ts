import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PermissionMode, RoleSpec } from '../shared/types.js';

export interface PromptCompileContext {
  cwd: string;
  role: RoleSpec;
  userPrompt: string;
  skills: string[];
  mcpHints: string[];
  /** 中间件按顺序拼接的上下文片段 */
  sections: string[];
  /** 记录实际成功注入的 Skill 与 MCP 提示 */
  resolvedSkills: string[];
  resolvedMcpHints: string[];
}

/** 提示词工程中间件接口（开闭原则：未来新增 LLM 自动提示词优化器只需实现此接口并注册） */
export interface PromptMiddleware {
  readonly name: string;
  apply(ctx: PromptCompileContext): Promise<void> | void;
}

/** 中间件 1：注入角色定义与权限边界 */
export class RoleContractMiddleware implements PromptMiddleware {
  readonly name = 'role-contract';

  apply(ctx: PromptCompileContext): void {
    const permLine = permissionDescription(ctx.role.permissionMode);
    const lines = [
      `# 角色契约`,
      `- 角色：${ctx.role.label} (${ctx.role.archetype})`,
      `- 工作目录：${ctx.cwd}`,
      `- 权限模式：${permLine}`,
    ];
    if (ctx.role.systemPromptAddon) {
      lines.push(`- 角色要求：${ctx.role.systemPromptAddon}`);
    }
    if (ctx.role.permissionMode === 'accept-edits') {
      lines.push(
        `- 最小权限纪律：仅使用文件读写/检索工具修改工作区代码，严禁主动执行 shell / npm / tsc / mvn / git 等命令（避免触发非交互审批拦截）；改完文件后直接简洁汇报改动清单，编译与测试由外层 0-Token 门禁统一执行。`,
      );
    } else if (ctx.role.permissionMode === 'read-only') {
      lines.push(
        `- 最小权限纪律：严格只读分析，禁止修改文件或执行任何写入型 shell 命令。`,
      );
    }
    ctx.sections.push(lines.join('\n'));
  }
}

/** 中间件 2：解析并按需注入系统/项目 SKILL.md 规范 */
export class SkillInjectorMiddleware implements PromptMiddleware {
  readonly name = 'skill-injector';
  private readonly maxCharsPerSkill: number;

  constructor(maxCharsPerSkill = 4000) {
    this.maxCharsPerSkill = maxCharsPerSkill;
  }

  apply(ctx: PromptCompileContext): void {
    const requested = Array.from(
      new Set([...(ctx.role.defaultSkills ?? []), ...ctx.skills]),
    );
    if (requested.length === 0) return;

    const blocks: string[] = [];
    for (const ref of requested) {
      const resolvedPath = resolveSkillFile(ref, ctx.cwd);
      if (!resolvedPath) continue;
      try {
        const raw = fs.readFileSync(resolvedPath, 'utf8').trim();
        const clipped =
          raw.length > this.maxCharsPerSkill
            ? raw.slice(0, this.maxCharsPerSkill) + '\n...(已截断，完整内容见源文件)'
            : raw;
        ctx.resolvedSkills.push(ref);
        blocks.push(`## Skill: ${ref} (${resolvedPath})\n${clipped}`);
      } catch {
        // 忽略不可读文件，保持编排健壮
      }
    }
    if (blocks.length > 0) {
      ctx.sections.push(`# 已注入系统 Skills\n\n${blocks.join('\n\n')}`);
    }
  }
}

/** 中间件 3：注入 MCP 工具协作提示 */
export class McpHintMiddleware implements PromptMiddleware {
  readonly name = 'mcp-hints';

  apply(ctx: PromptCompileContext): void {
    const hints = Array.from(
      new Set([...(ctx.role.defaultMcpHints ?? []), ...ctx.mcpHints]),
    );
    if (hints.length === 0) return;
    ctx.resolvedMcpHints.push(...hints);
    ctx.sections.push(
      `# 可优先使用的 MCP 能力\n${hints.map((h) => `- ${h}`).join('\n')}`,
    );
  }
}

/** 提示词自动优化器配置（开闭原则：内置 0-Token 确定性护栏，也可按需接入 LLM 改写器） */
export interface PromptOptimizerOptions {
  /** deterministic：纯规则追加执行护栏（0-Token）；llm：调用 refiner 改写任务说明 */
  mode?: 'deterministic' | 'llm';
  /** 仅 llm 模式使用：将原始任务草稿改写为更清晰的指令，失败时自动降级 */
  refiner?: (draft: string, ctx: PromptCompileContext) => Promise<string>;
}

const GUARDRAIL_DETECTION_PATTERN = /(?:#\s*执行护栏|禁止跳过测试)/;
const PRODUCTION_SAFETY_PATTERN =
  /(生产机|生产环境|生产服务器|线上机器|线上环境|\bprod\b|production|备份)/i;

/** 中间件 4：提示词优化器（默认 0-Token 确定性护栏，可选 LLM 改写且失败降级并告知） */
export class PromptOptimizerMiddleware implements PromptMiddleware {
  readonly name = 'prompt-optimizer';
  private readonly mode: 'deterministic' | 'llm';
  private readonly refiner?: (draft: string, ctx: PromptCompileContext) => Promise<string>;

  constructor(options: PromptOptimizerOptions = {}) {
    this.mode = options.mode ?? 'deterministic';
    this.refiner = options.refiner;
  }

  async apply(ctx: PromptCompileContext): Promise<void> {
    const prompt = ctx.userPrompt.trim();
    if (!prompt) return;

    const refiner = this.refiner;
    if (this.mode === 'llm' && refiner) {
      try {
        const optimized = (await refiner(ctx.userPrompt, ctx)).trim();
        if (optimized) {
          // 原始任务指令由紧随其后的 OutputDisciplineMiddleware 以 `# 任务指令` 保留，避免重复
          ctx.sections.push([`# 优化后任务说明`, optimized].join('\n'));
          this.applyProductionSafetyGuardrail(ctx);
          return;
        }
      } catch {
        // 不静默吞错：降级为确定性护栏，并在护栏中告知调用方
        this.applyDeterministic(ctx, '提示词优化器回退为确定性护栏。');
        return;
      }
    }

    this.applyDeterministic(ctx);
  }

  private applyDeterministic(ctx: PromptCompileContext, fallbackNote?: string): void {
    const hasExplicitGuardrail =
      GUARDRAIL_DETECTION_PATTERN.test(ctx.userPrompt) ||
      ctx.sections.some((s) => s.startsWith('# 执行护栏'));
    if (!hasExplicitGuardrail) {
      const lines = [`# 执行护栏`];
      if (ctx.role.permissionMode === 'read-only') {
        lines.push('- 只读审查：禁止修改任何业务文件，只输出带证据的分级审查结论。');
      } else {
        lines.push('- 最小化变更：仅修改完成任务所必需的文件与代码，禁止无关重构。');
        lines.push('- 不得跳过测试或吞错：必须执行相关测试并如实反馈失败信息。');
        lines.push('- 保留已有向后兼容接口：不得破坏既有公开接口与调用方。');
      }
      if (fallbackNote) lines.push(`- ${fallbackNote}`);
      ctx.sections.push(lines.join('\n'));
    }
    this.applyProductionSafetyGuardrail(ctx);
  }

  /** 生产环境安全护栏：命中生产/线上/备份关键词时自动追加只读探测与人工确认约束 */
  private applyProductionSafetyGuardrail(ctx: PromptCompileContext): void {
    if (!PRODUCTION_SAFETY_PATTERN.test(ctx.userPrompt)) return;
    if (
      ctx.userPrompt.includes('# 生产环境安全护栏') ||
      ctx.sections.some((s) => s.startsWith('# 生产环境安全护栏'))
    ) {
      return;
    }
    ctx.sections.push(
      [
        `# 生产环境安全护栏`,
        '- 只读探测优先：先只读检查现状与风险，绝不擅自修改配置、重启服务或删除原目录。',
        '- 写操作必须限速/隔离并先汇报人工确认：任何变更先说明影响与回滚方案，等待人工确认后再执行。',
        '- 每项结论必须附带实际命令或文件证据：禁止凭猜测下结论。',
      ].join('\n'),
    );
  }
}

/** 中间件 5：确定性 0-Token 输出规范收口（保证低成本模型回报清晰可复用） */
export class OutputDisciplineMiddleware implements PromptMiddleware {
  readonly name = 'output-discipline';

  apply(ctx: PromptCompileContext): void {
    ctx.sections.push(
      [
        `# 任务指令`,
        ctx.userPrompt.trim(),
        ``,
        `# 汇报要求`,
        `完成后请用简洁要点总结：1) 已完成改动及涉及文件路径；2) 验证结果或阻塞项；3) 若需要管理者/人工拍板请明确列出。`,
      ].join('\n'),
    );
  }
}

/** 可插拔提示词编译管线 */
export class PromptPipeline {
  private readonly middlewares: PromptMiddleware[];

  constructor(middlewares?: PromptMiddleware[]) {
    this.middlewares = middlewares ?? [
      new RoleContractMiddleware(),
      new SkillInjectorMiddleware(),
      new McpHintMiddleware(),
      new PromptOptimizerMiddleware(),
      new OutputDisciplineMiddleware(),
    ];
  }

  /** 允许未来动态追加/插入中间件（例如自动提示词优化器） */
  use(middleware: PromptMiddleware, insertBefore?: string): void {
    if (!insertBefore) {
      this.middlewares.push(middleware);
      return;
    }
    const idx = this.middlewares.findIndex((m) => m.name === insertBefore);
    if (idx === -1) {
      this.middlewares.push(middleware);
    } else {
      this.middlewares.splice(idx, 0, middleware);
    }
  }

  async compile(input: {
    cwd: string;
    role: RoleSpec;
    userPrompt: string;
    skills?: string[];
    mcpHints?: string[];
    /** v1.6.0：调用方注入的上下文契约片段（如团队花名册 / 上游交接拟人名） */
    contextSections?: string[];
  }): Promise<{
    compiledPrompt: string;
    resolvedSkills: string[];
    resolvedMcpHints: string[];
  }> {
    const ctx: PromptCompileContext = {
      cwd: input.cwd,
      role: input.role,
      userPrompt: input.userPrompt,
      skills: input.skills ?? [],
      mcpHints: input.mcpHints ?? [],
      sections: [],
      resolvedSkills: [],
      resolvedMcpHints: [],
    };
    for (const mw of this.middlewares) {
      await mw.apply(ctx);
    }
    // v1.6.0：上下文契约片段（团队花名册等）追加在最后由调用方按需注入，不改变既有中间件顺序
    const extraSections = (input.contextSections ?? [])
      .map((section) => (typeof section === 'string' ? section.trim() : ''))
      .filter((section) => section.length > 0);
    if (extraSections.length > 0) {
      ctx.sections.push(...extraSections);
    }
    return {
      compiledPrompt: ctx.sections.join('\n\n---\n\n'),
      resolvedSkills: ctx.resolvedSkills,
      resolvedMcpHints: ctx.resolvedMcpHints,
    };
  }
}

function permissionDescription(mode: PermissionMode): string {
  switch (mode) {
    case 'read-only':
      return '只读（禁止修改代码或执行写入型命令）';
    case 'accept-edits':
      return '允许编辑工作区文件（限制危险外部命令）';
    case 'workspace-write':
      return '允许在工作区内读写代码并执行本地验证命令';
    case 'auto':
      return '自动模式（遵循本地沙箱边界）';
  }
}

function resolveSkillFile(ref: string, cwd: string): string | undefined {
  const candidates: string[] = [];
  if (path.isAbsolute(ref)) {
    candidates.push(ref, path.join(ref, 'SKILL.md'));
  } else {
    const home = os.homedir();
    candidates.push(
      path.join(cwd, ref),
      path.join(cwd, '.agents', 'skills', ref, 'SKILL.md'),
      path.join(home, '.agents', 'skills', ref, 'SKILL.md'),
      path.join(home, '.gemini', 'antigravity', 'builtin', 'skills', ref, 'SKILL.md'),
      path.join(home, '.gemini', 'config', 'skills', ref, 'SKILL.md'),
    );
  }
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return undefined;
}
