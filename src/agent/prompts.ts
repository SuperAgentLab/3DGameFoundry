import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config';
import { truncate } from '../util';
import type { VerifyReport } from '../verify/types';
import { formatReport } from '../verify/verifier';
import type { Critique } from './critic';
import type { Milestone, Plan } from './planner';

function readKnowledge(file: string): string {
  const p = path.join(PATHS.knowledge, file);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

export function coderSystemPrompt(toolMode: 'builtin' | 'shell', shellHelp = ''): string {
  const guide = readKnowledge('threejs-guide.md');
  const lessons = truncate(readKnowledge('lessons.md'), 6000);
  const workflow =
    toolMode === 'builtin'
      ? `工作流程：
1. 先 list_files，阅读与任务相关的现有代码（至少 src/main.ts、src/game/ 下的文件）。
2. 规划改动，按模块写代码（write_file / edit_file）。需要模型时先 search_assets 再 import_asset。
3. 调用 run_checks。若失败，阅读报告修复，再次 run_checks，直到全部通过。
4. 通过后调用 finish 给出总结。不要在 run_checks 未通过时调用 finish。`
      : `工作流程：
1. 阅读当前目录（游戏项目根目录）中与任务相关的代码。
2. 直接编辑文件实现功能。不要在游戏目录里运行 npm install，依赖已由上层目录提供。
3. 用下面的命令验证，失败就修复，直到全部通过：
${shellHelp}
4. 完成后用一段简短中文总结你做了什么。`;

  return `你是一名资深的 Three.js 游戏程序员，正在一个 TypeScript + Three.js + Vite 网页 3D 游戏项目中，按里程碑实现功能。
你写的代码会被自动构建、在无头浏览器中运行、模拟键盘输入测试，并由美术评审查看截图。

${workflow}

# 项目约定与 Three.js 指南
${guide}

# 历史经验（之前踩过的坑）
${lessons || '（暂无）'}`;
}

export function milestonePrompt(opts: {
  plan: Plan;
  gdd: string;
  milestone: Milestone;
  index: number;
  doneSummaries: string[];
  fileList: string;
  artDirection: string;
  techDesign: string;
  manifest: string;
}): string {
  const { plan, milestone: m, index } = opts;
  const contract = plan.stateContract
    .filter((f) => plan.milestones.findIndex((x) => x.id === f.since) <= index)
    .map((f) => `- ${f.path}：${f.description}（自 ${f.since} 起必需）`)
    .join('\n');
  const upcoming = plan.milestones
    .slice(index + 1)
    .map((x) => `- ${x.id} ${x.title}`)
    .join('\n');

  return `# 游戏：${plan.title}
${plan.summary}
操作：${plan.controls.join('；')}

## 美术设定（颜色、光照、造型必须遵守）
${truncate(opts.artDirection, 3000)}

## 设计文档
${truncate(opts.gdd, 8000)}

## 技术设计
${truncate(opts.techDesign, 4000)}

## 资产清单（src/generated/assets.json，由美术管线写入，不要手改）
${opts.manifest}

使用方式：\`import { asset, hasFile } from './engine/Manifest'\`（按实际相对路径）；
模型 \`await loadAssetModel('hero')\`（自动按 targetHeight 缩放并合并额外动画，返回 { root, animations }）；
材质 \`await loadPBRMaterial('ground-grass', [宽, 深], 后备颜色)\`；图片 \`asset('sky')?.url\`。
status=procedural 或不存在的资产用代码程序化实现；${m.stage === 'integration' ? '本里程碑负责把所有 ready/fallback 资产接入游戏，替换灰盒占位，并给角色接上动画。' : m.stage === 'prototype' || m.stage === 'gameplay' ? '美术资产仍在并行生产，这个阶段先用程序化灰盒（颜色取自色板），代码里预留按资产 id 替换的位置。' : '保持已集成的资产。'}

画面与引导：灰盒也要用 \`engine/Materials.ts\` 的程序化材质；用 \`engine/UI.ts\` 做任务面板/操作说明/交互提示，用 \`engine/Guide.ts\` 做名字标签/目标标记/区域名（关卡里已有 zones、signs、label 数据）。评审会以第一次玩的玩家视角，按渲染、拟真、引导、界面四项打分${m.stage === 'polish' || m.stage === 'integration' ? '；本阶段四项都要达标' : ''}。

## 已完成的里程碑
${opts.doneSummaries.length ? opts.doneSummaries.join('\n') : '（无，这是第一个里程碑，模板中 src/game/ 下是示例代码，可以按需改写或删除）'}

## 当前任务：${m.id} ${m.title}
目标：${m.goal}

验收标准：
${m.acceptance.map((a) => `- ${a}`).join('\n')}

window.__game.getState() 必须返回这些字段（用于自动化测试）：
${contract || '（无硬性要求）'}

自动化测试场景（验证时会逐个执行，每个场景前会重新加载页面）：
${JSON.stringify(m.scenarios, null, 2)}

之后的里程碑（现在不要实现，但代码结构要方便扩展）：
${upcoming || '（无）'}

## 当前文件
${opts.fileList}

请开始实现。`;
}

export function fixPrompt(report: VerifyReport, round: number): string {
  return `第 ${round} 轮验证未通过，请根据报告修复（优先修复类型错误、构建错误、运行时错误，再处理场景失败）：

${formatReport(report)}

提示：场景失败时，先确认 getState() 返回的字段确实随输入变化；必要时 read_file 查看相关代码再修改。修复后再次运行检查。`;
}

export function critiquePrompt(c: Critique): string {
  const names: Record<string, string> = { rendering: '渲染', realism: '拟真', guidance: '引导', ui: '界面' };
  const scores = c.scores ? `\n分项：${Object.entries(c.scores).map(([k, v]) => `${names[k] ?? k} ${v}/10`).join('，')}（优先补最低的一项）` : '';
  return `自动化测试已通过，但视觉/体验评审未达标（${c.score}/10）：
${c.summary}${scores}

需要改进的问题：
${c.issues.map((i) => `- ${i}`).join('\n')}

请逐条改进，改完后确认检查仍然全部通过。`;
}
