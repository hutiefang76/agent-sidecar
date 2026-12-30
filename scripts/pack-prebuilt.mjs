#!/usr/bin/env node
// AgentSidecar 零依赖预编译打包脚本（npm run pack:prebuilt）。
// 把运行所需的最小文件集打成 release/agent-sidecar-v<version>-prebuilt.tar.gz：
//   - 只包含已构建的单文件产物（dist/server.mjs、dist/index.html、dist/hook.mjs）、
//     统一 CLI（bin/agent-sidecar.mjs）、安装核心库（scripts/install.mjs）、插件目录与文档；
//   - 不含 node_modules/、src/、ui/、tests/、.workflow/；
//   - 用户解压后 0 次 `npm install`、0 次 `npm run build`，直接 `node bin/agent-sidecar.mjs install --auto` 即可。
// 使用系统 `tar` 命令（shell: false，跨平台兼容 Windows 10+ / macOS / Linux），无需任何 npm 依赖。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

/** 预编译包运行必需的单文件构建产物（缺一不可） */
const REQUIRED_BUILD_OUTPUTS = ['dist/server.mjs', 'dist/index.html', 'dist/hook.mjs'];

/** 打包白名单（相对仓库根目录）；白名单制天然排除 node_modules/、src/、ui/、tests/、.workflow/ */
const PACKAGE_ENTRIES = [
  'bin/agent-sidecar.mjs',
  'dist/server.mjs',
  'dist/index.html',
  'dist/hook.mjs',
  'scripts/install.mjs',
  'plugin',
  'package.json',
  'README.md',
  'INSTALL.md',
  'docs/ARCHITECTURE.md',
  'LICENSE',
];

const EXCLUDED_BASENAMES = new Set(['.DS_Store', 'Thumbs.db']);

function fail(message) {
  console.error(`[FAIL] ${message}`);
  process.exit(1);
}

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    fail(`读取 package.json 版本失败: ${detail}`);
  }
  fail('package.json 中缺少 version 字段');
  return '';
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function copyIntoStaging(stagingDir, relEntry) {
  const src = path.join(ROOT_DIR, relEntry);
  const dest = path.join(stagingDir, relEntry);
  const stat = fs.statSync(src);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (stat.isDirectory()) {
    fs.cpSync(src, dest, {
      recursive: true,
      filter: (entry) => !EXCLUDED_BASENAMES.has(path.basename(entry)),
    });
    return;
  }
  fs.copyFileSync(src, dest);
}

function main() {
  const version = readVersion();

  // 1) 校验构建产物已就绪
  const missingBuilds = REQUIRED_BUILD_OUTPUTS.filter(
    (rel) => !fs.existsSync(path.join(ROOT_DIR, rel)),
  );
  if (missingBuilds.length > 0) {
    fail(
      `缺少构建产物 ${missingBuilds.join('、')}，请先运行 \`npm run build\` 生成单文件产物后再打包。`,
    );
  }

  // 2) 校验打包清单齐全
  const missingEntries = PACKAGE_ENTRIES.filter((rel) => !fs.existsSync(path.join(ROOT_DIR, rel)));
  if (missingEntries.length > 0) {
    fail(`打包清单缺少文件/目录: ${missingEntries.join('、')}`);
  }

  // 3) 在系统临时目录组装最小文件集（白名单制）
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-prebuilt-'));
  const archiveName = `agent-sidecar-v${version}-prebuilt.tar.gz`;
  const stableArchiveName = 'agent-sidecar-prebuilt.tar.gz';
  const releaseDir = path.join(ROOT_DIR, 'release');
  const outPath = path.join(releaseDir, archiveName);
  const stableOutPath = path.join(releaseDir, stableArchiveName);
  try {
    for (const relEntry of PACKAGE_ENTRIES) copyIntoStaging(stagingDir, relEntry);

    const topLevelEntries = [...new Set(PACKAGE_ENTRIES.map((rel) => rel.split('/')[0]))];
    // 4) 用系统 tar 打包（shell: false；在 staging 目录内使用相对路径，规避 Windows 盘符 / GNU tar 兼容问题）
    const tarResult = spawnSync('tar', ['-czf', archiveName, ...topLevelEntries], {
      cwd: stagingDir,
      shell: false,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (tarResult.error) {
      throw new Error(`调用系统 tar 失败: ${tarResult.error.message}（请确认系统已安装 tar 命令）`);
    }
    if (tarResult.status !== 0) {
      throw new Error(
        `tar 打包失败（exit=${tarResult.status}）${tarResult.stderr ? `\n${tarResult.stderr}` : ''}`,
      );
    }
    const stagedArchive = path.join(stagingDir, archiveName);
    if (!fs.existsSync(stagedArchive)) {
      throw new Error('tar 已退出但未找到生成的归档文件，打包中止。');
    }
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.copyFileSync(stagedArchive, outPath);
    // v2.1.0：同步生成跨版本永久有效的稳定文件名资产，
    // 使 GitHub Release 的 releases/latest/download/agent-sidecar-prebuilt.tar.gz 永不 404。
    fs.copyFileSync(stagedArchive, stableOutPath);
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fail(error instanceof Error ? error.message : String(error));
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }

  const size = formatBytes(fs.statSync(outPath).size);
  const relOut = path.relative(ROOT_DIR, outPath).split(path.sep).join('/');
  const relStableOut = path.relative(ROOT_DIR, stableOutPath).split(path.sep).join('/');
  console.log(`\n[OK] 预编译包已生成: ${relOut}（${size}）`);
  console.log(`[OK] 稳定名副本已生成: ${relStableOut}（${size}，GitHub Release 请一并上传，供 releases/latest/download 永久链接使用）`);
  console.log(
    '     包含: bin/agent-sidecar.mjs、dist/server.mjs、dist/index.html、dist/hook.mjs、scripts/install.mjs、plugin/、package.json、README.md、INSTALL.md、docs/ARCHITECTURE.md、LICENSE',
  );
  console.log(
    '     不含: node_modules/、src/、ui/、tests/、.workflow/（解压即用，无需 npm install / npm run build）',
  );
  console.log('\n用户侧 5 秒安装:');
  console.log(`   mkdir -p agent-sidecar && tar -xzf ${archiveName} -C agent-sidecar`);
  console.log('   cd agent-sidecar && node bin/agent-sidecar.mjs install --auto');
  console.log('   node bin/agent-sidecar.mjs doctor');
}

main();
