import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config';
import { fileTree } from '../project/workspace';
import { importAnyText, searchAllText } from '../assets/library';
import type { Tool } from './loop';

export interface ToolContext {
  gameDir: string;
  /** 运行完整验证并返回文字报告 */
  runChecks: () => Promise<string>;
}

const BLOCKED_DIRS = new Set(['node_modules', '.git', 'dist', '.agent']);
const MAX_READ_CHARS = 60000;

function resolveInGame(ctx: ToolContext, rel: unknown): string {
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('缺少 path 参数');
  const abs = path.resolve(ctx.gameDir, rel);
  const relative = path.relative(ctx.gameDir, abs);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`路径必须位于游戏目录内：${rel}`);
  const first = relative.split(path.sep)[0];
  if (BLOCKED_DIRS.has(first)) throw new Error(`不允许访问 ${first}/`);
  return abs;
}

function str(v: unknown, name: string): string {
  if (typeof v !== 'string') throw new Error(`参数 ${name} 必须是字符串`);
  return v;
}

export const LESSONS_FILE = path.join(PATHS.knowledge, 'lessons.md');

export function createCoderTools(ctx: ToolContext): Tool[] {
  return [
    {
      spec: {
        name: 'list_files',
        description: '列出游戏项目中的所有文件（相对路径和字节数）。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      run: async () => fileTree(ctx.gameDir),
    },
    {
      spec: {
        name: 'read_file',
        description: '读取游戏项目中的文本文件。大文件可用 start_line/end_line（从 1 开始）分段读取。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对游戏根目录的路径，如 src/game/Game.ts' },
            start_line: { type: 'integer' },
            end_line: { type: 'integer' },
          },
          required: ['path'],
        },
      },
      run: async (a) => {
        const file = resolveInGame(ctx, a.path);
        if (!fs.existsSync(file)) throw new Error(`文件不存在：${a.path}`);
        const text = fs.readFileSync(file, 'utf8');
        const lines = text.split('\n');
        const start = typeof a.start_line === 'number' ? Math.max(1, a.start_line) : 1;
        const end = typeof a.end_line === 'number' ? Math.min(lines.length, a.end_line) : lines.length;
        const body = lines.slice(start - 1, end).join('\n');
        const header = `// ${a.path}（第 ${start}-${end} 行，共 ${lines.length} 行）\n`;
        if (body.length > MAX_READ_CHARS) {
          return `${header}${body.slice(0, MAX_READ_CHARS)}\n…文件过长已截断，请用 start_line/end_line 分段读取`;
        }
        return header + body;
      },
    },
    {
      spec: {
        name: 'write_file',
        description: '创建或整体覆盖一个文本文件（自动创建目录）。单个文件尽量控制在 400 行以内，大功能拆成多个模块。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' } },
          required: ['path', 'content'],
        },
      },
      run: async (a) => {
        const file = resolveInGame(ctx, a.path);
        const content = str(a.content, 'content');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
        return `已写入 ${a.path}（${content.split('\n').length} 行）`;
      },
    },
    {
      spec: {
        name: 'edit_file',
        description: '在文件中把 old_string 精确替换为 new_string。old_string 必须在文件中唯一（除非 replace_all=true），需包含足够的上下文。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            old_string: { type: 'string' },
            new_string: { type: 'string' },
            replace_all: { type: 'boolean' },
          },
          required: ['path', 'old_string', 'new_string'],
        },
      },
      run: async (a) => {
        const file = resolveInGame(ctx, a.path);
        if (!fs.existsSync(file)) throw new Error(`文件不存在：${a.path}`);
        const oldStr = str(a.old_string, 'old_string');
        const newStr = str(a.new_string, 'new_string');
        const text = fs.readFileSync(file, 'utf8');
        const count = oldStr ? text.split(oldStr).length - 1 : 0;
        if (count === 0) throw new Error('没有找到 old_string，请先 read_file 确认当前内容（注意空格和缩进）');
        if (count > 1 && !a.replace_all) throw new Error(`old_string 出现了 ${count} 次，请提供更多上下文使其唯一，或设置 replace_all`);
        const next = a.replace_all ? text.split(oldStr).join(newStr) : text.replace(oldStr, () => newStr);
        fs.writeFileSync(file, next);
        return `已修改 ${a.path}（替换 ${a.replace_all ? count : 1} 处）`;
      },
    },
    {
      spec: {
        name: 'delete_file',
        description: '删除游戏项目中的一个文件。',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
      run: async (a) => {
        const file = resolveInGame(ctx, a.path);
        if (!fs.existsSync(file)) throw new Error(`文件不存在：${a.path}`);
        fs.rmSync(file);
        return `已删除 ${a.path}`;
      },
    },
    {
      spec: {
        name: 'search_assets',
        description:
          '在免费资源库中搜索（中英文关键词，如 "robot 角色"、"car"、"草地"、"夜晚 城市"）：3D 模型，以及 Poly Haven 的 CC0 PBR 贴图（ph:tex/…）和 HDRI 环境贴图（ph:hdri/…）。返回资源 id、许可证和动画列表。',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' }, limit: { type: 'integer' } },
          required: ['query'],
        },
      },
      run: async (a) => searchAllText(str(a.query, 'query'), typeof a.limit === 'number' ? a.limit : 8),
    },
    {
      spec: {
        name: 'import_asset',
        description:
          '把资源导入游戏：模型放到 public/assets/ 下并返回加载路径、动画名和近似尺寸；ph:tex/… 与 ph:hdri/… 会下载并登记到资产清单，返回资产 id 和用法。',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      },
      run: async (a) => importAnyText(ctx.gameDir, str(a.id, 'id')),
    },
    {
      spec: {
        name: 'run_checks',
        description: '运行完整验证：TypeScript 类型检查 → Vite 构建 → 无头浏览器运行（控制台错误、资源 404、黑屏检测、getState 契约）→ 自动化输入场景。修改代码后务必调用。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      run: async () => ctx.runChecks(),
    },
    {
      spec: {
        name: 'add_lesson',
        description: '记录一条可复用的经验（踩过的坑与解决办法），之后的所有游戏都会参考。只记录通用、确定有效的经验，一句话即可。',
        parameters: { type: 'object', properties: { lesson: { type: 'string' } }, required: ['lesson'] },
      },
      run: async (a) => {
        const lesson = str(a.lesson, 'lesson').trim().replace(/\n+/g, ' ');
        fs.appendFileSync(LESSONS_FILE, `- ${lesson}\n`);
        return '已记录';
      },
    },
    {
      spec: {
        name: 'finish',
        description: '当前任务全部完成且 run_checks 通过后调用，给出简短的中文总结（做了什么、关键文件、已知限制）。',
        parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
      },
      run: async () => '好的，已提交给验证与评审。',
    },
  ];
}
