# Skills（声明式扩展技能目录）

本目录用于存放可插拔的声明式技能包，遵循统一约定：

```text
skills/
  <skill-name>/
    SKILL.md          # 必需：技能说明（支持顶部 YAML frontmatter: name / description）
    references/       # 可选：规范文档、检查清单、示例片段
    scripts/          # 可选：辅助脚本（不会自动执行）
```

## 启用方式

1. 命令行单次启用：
   ```bash
   npm run create -- "太空站潜行逃脱" --skills threejs-quality
   npm run resume -- my-game --skills threejs-quality
   ```
2. 通过环境变量默认启用（`.env`）：
   ```env
   AGENT_SKILLS=threejs-quality
   ```
   设为 `*` 会自动加载 `skills/` 下全部技能包。
3. 游戏项目级覆盖：在 `workspace/<game>/skills/<skill-name>/SKILL.md` 放置同名技能可覆盖全局版本。

## 如何新增一个技能

只需新建 `skills/<你的技能名>/SKILL.md`，无需修改 `src/` 代码。`HarnessBuilder` 会在构建编码会话时自动发现并注入到 Builtin / Cursor / Copilot 任意执行内核中。
