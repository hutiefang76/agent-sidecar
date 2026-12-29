import assert from 'node:assert/strict';
import test from 'node:test';
import { APP_VERSION } from '../src/shared/version.js';
import { formatAgentDisplayName } from '../ui/dag-layout.js';
import { hasNewerUiVersion, isServerVersionNewer } from '../ui/pipeline-helpers.js';

/* ------------------ 测试 1：内部主统一拟人化称呼「项目经理-Max」 ------------------ */

test('1. formatAgentDisplayName：未激活与已激活 internal_boss 均统一返回拟人化名「项目经理-Max」', () => {
  // 未激活（isVirtual=true）无 displayName、旧 title 仍统一兜底
  assert.equal(
    formatAgentDisplayName({
      kind: 'internal_boss',
      isVirtual: true,
      title: '内部主 Agent',
      id: 'boss:internal',
    }),
    '项目经理-Max',
  );
  // 未激活且后端下发泛化技术称呼 displayName 也统一映射
  assert.equal(
    formatAgentDisplayName({
      kind: 'internal_boss',
      isVirtual: true,
      displayName: '内部主 Agent',
      title: '内部主 Agent · 虚拟调度中枢（0 Token）',
      id: 'boss:internal',
    }),
    '项目经理-Max',
  );
  // 已激活 internal_boss 默认兜底
  assert.equal(
    formatAgentDisplayName({
      kind: 'internal_boss',
      isVirtual: false,
      isInternalBoss: true,
      title: '项目经理-Max',
      id: 'boss:internal',
    }),
    '项目经理-Max',
  );
  assert.equal(
    formatAgentDisplayName({
      kind: 'internal_boss',
      isVirtual: false,
      displayName: '内部主 Agent',
      id: 'boss:internal',
    }),
    '项目经理-Max',
  );
  // 已有真实 displayName 时保留
  assert.equal(
    formatAgentDisplayName({
      kind: 'internal_boss',
      isVirtual: false,
      displayName: 'Max',
    }),
    'Max',
  );
  assert.equal(
    formatAgentDisplayName({
      kind: 'internal_boss',
      isVirtual: true,
      displayName: '项目经理-Max',
    }),
    '项目经理-Max',
  );
  // 老调用方式（仅 isInternalBoss）保持向后兼容
  assert.equal(
    formatAgentDisplayName({ isInternalBoss: true, id: 'boss:internal' }),
    '项目经理-Max',
  );
  assert.equal(
    formatAgentDisplayName({
      roleLabel: '内部主 Agent',
      archetype: 'manager',
      id: 'b1',
    }),
    '项目经理-Max',
  );
  // 普通子 Agent 真实 displayName 不受影响
  assert.equal(
    formatAgentDisplayName({ displayName: '审核员-Luna', id: 'ag-1' }),
    '审核员-Luna',
  );
});

/* ------------------ 测试 2：同版本不报新版，刷新完成后按钮必恢复普通「刷新」 ------------------ */

test('2. isServerVersionNewer：serverVersion === APP_VERSION 严格返回 false，仅严格更新版本返回 true', () => {
  // 刷新完成后：serverVersion === APP_VERSION 必须恢复普通「刷新」
  assert.equal(isServerVersionNewer(APP_VERSION, APP_VERSION), false);
  assert.equal(hasNewerUiVersion(APP_VERSION), false);
  assert.equal(isServerVersionNewer('1.5.1', '1.5.1'), false);
  assert.equal(isServerVersionNewer('2.0.0', '2.0.0'), false);

  // 仅严格更新的版本返回 true
  assert.equal(isServerVersionNewer('1.6.0', '1.5.1'), true);
  assert.equal(isServerVersionNewer('1.5.2', '1.5.1'), true);
  assert.equal(isServerVersionNewer('2.0.0', '1.99.99'), true);
  assert.equal(hasNewerUiVersion('9.9.9'), true);

  // 旧版本 / 非法 / 缺失一律不误报
  assert.equal(isServerVersionNewer('1.5.0', '1.5.1'), false);
  assert.equal(isServerVersionNewer('1.5.1', '1.6.0'), false);
  assert.equal(isServerVersionNewer('1.5.9', '1.6.0'), false);
  assert.equal(hasNewerUiVersion('1.5.0'), false);
  assert.equal(isServerVersionNewer(undefined, '1.5.1'), false);
  assert.equal(isServerVersionNewer('1.5.1', undefined), false);
  assert.equal(isServerVersionNewer('abc', '1.5.1'), false);
  assert.equal(isServerVersionNewer('1.6', '1.5.1'), false);
});
