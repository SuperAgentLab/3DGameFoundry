import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config';
import type { LoadedSkill } from './types';

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) meta[kv[1].trim().toLowerCase()] = kv[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return { meta, body: m[2].trim() };
}

function listSubfiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(d, entry.name);
      if (entry.isDirectory()) walk(abs);
      else out.push(path.relative(dir, abs).split(path.sep).join('/'));
    }
  };
  walk(dir);
  return out;
}

function loadSkillDir(skillDir: string): LoadedSkill | null {
  const skillFile = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(skillFile) || !fs.statSync(skillFile).isFile()) return null;
  const raw = fs.readFileSync(skillFile, 'utf8');
  const { meta, body } = parseFrontmatter(raw);
  const name = meta.name || path.basename(skillDir);
  const description = meta.description || body.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'))?.trim() || '';
  return {
    name,
    description,
    dir: skillDir,
    skillFile,
    content: body,
    references: listSubfiles(path.join(skillDir, 'references')),
    scripts: listSubfiles(path.join(skillDir, 'scripts')),
  };
}

/**
 * 扫描并发现所有可用技能包（约定路径：skills/<name>/SKILL.md）。
 * 支持多个目录合并（后者同名技能覆盖前者，便于游戏项目级覆盖全局技能）。
 */
export function discoverSkills(roots: string[] = [PATHS.skills]): LoadedSkill[] {
  const byName = new Map<string, LoadedSkill>();
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const skill = loadSkillDir(path.join(root, entry.name));
      if (skill) byName.set(skill.name, skill);
    }
  }
  return [...byName.values()];
}

/** 按名称加载技能包；传入 ['*'] 加载全部已发现技能 */
export function loadSkills(names: string[], roots: string[] = [PATHS.skills]): LoadedSkill[] {
  const clean = names.map((s) => s.trim()).filter(Boolean);
  if (!clean.length) return [];
  const available = discoverSkills(roots);
  if (clean.includes('*') || clean.includes('all')) return available;

  const byName = new Map(available.map((s) => [s.name, s]));
  const result: LoadedSkill[] = [];
  for (const name of clean) {
    const found = byName.get(name);
    if (!found) {
      const hint = available.length ? `可用技能：${available.map((s) => s.name).join(', ')}` : '当前 skills/ 目录下没有已安装的技能包';
      throw new Error(`找不到技能 "${name}"（${hint}）`);
    }
    if (!result.some((x) => x.name === found.name)) result.push(found);
  }
  return result;
}

/** 把加载好的技能包格式化为附加系统提示词（按约定只列出 references/scripts，不自动执行脚本） */
export function formatSkillsPrompt(skills: LoadedSkill[]): string {
  if (!skills.length) return '';
  const blocks = skills.map((s) => {
    const extras: string[] = [];
    if (s.references.length) extras.push(`参考文档（位于 ${s.dir}/references/）：${s.references.join('、')}`);
    if (s.scripts.length) extras.push(`辅助脚本（位于 ${s.dir}/scripts/，按需查看）：${s.scripts.join('、')}`);
    return [
      `## Skill: ${s.name}${s.description ? ` — ${s.description}` : ''}`,
      s.content,
      ...extras,
    ]
      .filter(Boolean)
      .join('\n\n');
  });
  return `\n\n# 已启用的扩展技能（Skills）\n${blocks.join('\n\n---\n\n')}`;
}
