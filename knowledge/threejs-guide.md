## 项目结构（必须遵守）

- `index.html`：已有 `#app`（画布容器）、`#hud`、`#overlay`（全屏提示层）。界面样式由 `engine/UI.ts` 注入，不要在 index.html 里堆样式。
- `src/main.ts`：入口。创建 `Engine` → `exposeTestHooks(() => game.getState())` → `await game.init()` → `engine.start(...)` → `markReady()`。保持这个顺序。
- `src/engine/`：通用引擎层，一般不改。
  - `Engine`：`renderer`、`scene`、`camera`（PerspectiveCamera）、`input`、`onUpdate(fn)`、`quality`；主循环里 dt 已限制（正常 0.05 秒，自动化测试 0.1 秒）。
    - 渲染已内置：ACES 色调映射、默认中性环境光照（RoomEnvironment，金属/光滑材质不会发黑）、后处理链（medium：MSAA + 泛光 + 暗角；high：再加 GTAO 环境光遮蔽）。画质 `?quality=low|medium|high`，默认 high，帧率低时自动降档；自动化测试默认 low（验证器另拍一张 high 效果图给评审）。
    - 主视图必须经由 `CameraRig` / `engine.renderView(scene, camera)` 渲染才会走后处理，不要自己调用 `renderer.render`。
    - `engine.setPostFX({ bloom, bloomThreshold, vignette, exposure })`：按美术方向调整（夜景/霓虹提高 bloom，雾天降低）；自发光材质 `emissiveIntensity > 1` 才会泛光。
    - `engine.setEnvironmentIntensity(v)`、`await engine.loadEnvironmentMap(url, { background, intensity, blurriness })`（.hdr 或等距柱状 jpg；`buildLevel` 会按 `level.environment.hdri` 自动加载）。
  - `Input`：`isDown(code)`、`wasPressed(code)`（本帧刚按下）、`axis(neg, pos)`、`mouse.{dx,dy,clicked,buttons}`。按键一律用 `KeyboardEvent.code`（KeyW、Space、ShiftLeft、ArrowUp、Enter）。
  - `Assets`：
    - `loadAssetModel(id)`：按资产 id 加载管线产出的模型，自动按清单的 `targetHeight` 缩放，并合并额外动画文件，返回 `{ root, animations, placeholder }`。
    - `loadModel(url, { targetHeight })`：按 URL 加载（`import_asset` 导入的资源库模型）。
    - `loadPBRMaterial(id, [宽, 深], 后备颜色)`：按资产 id 创建带颜色、法线、粗糙度贴图的材质，平铺次数会根据 `repeatMeters` 自动计算。
    - `loadTexture(url, { color, repeat })`。
    - 动画：`new Animator(root, animations).play('walk')`，每帧调用 `animator.update(dt)`；`animator.names` 可以列出可用动画。
    - `loadAssetLOD(id, [25, 60])`：静态模型带 LOD（清单里有 Blender 生成的 `lods` 时返回 `THREE.LOD`，远处自动换简化模型），适合大量重复摆放的道具。
  - `Manifest`：`asset(id)` 返回资产信息（`kind`、`status`、`url`、`maps`、`targetHeight`、`animations`、`lods`、`collider`），`hasFile(id)` 判断是否有可加载的文件，`allAssets()` 返回全部资产。`collider` 是 Blender 算出的碰撞盒（底部中心为原点）。
  - `Level`（关卡，**必须使用**，不要在代码里硬编码关卡坐标）：
    - 数据来自 `src/generated/level.json`（关卡设计师产出，**不要手改**）：坐标单位米、Y 向上、原点在场地中心、-Z 为北；`position` 是物体底部中心，`rotationY` 单位为度。
    - `await buildLevel(scene, engine)`（**务必传 engine**，否则环境光照与曝光不会按关卡设置）：构建天空/雾、环境光照（`environment.preset` 为 outdoor/indoor/night，或 HDRI）、带阴影的太阳光、所有静态物体，以及关卡里的指示牌（`signs`）。有 Blender 产物（清单里的 `level`，含烘焙 AO）时加载 `level.glb`，否则按布局构建灰盒——灰盒会按物体的 `surface`（或从名字推断）使用程序化 PBR 材质并带倒角，不再是纯色方块。返回 `{ root, sun, fromBlender, signs }`。
    - `spawn()` → `{ position, yaw }`；`markers('coin' | 'enemy' | ...)` 取标记点（动态物体在这些位置用代码生成）；`marker(id)`；`path(id)` → `{ points, loop }`（巡逻路线）；`vec3([x,y,z])`。
    - 引导数据：`zones()`（区域名与范围）、`zoneAt(pos)`、`signs()`、`routes()`（推荐路线）；标记点与物体可带 `label` / `icon`。这些由 `Guide.autoFromLevel()` 自动用上。
    - `resolveCircle(pos, radius)`：把角色推出静态碰撞体并限制在场地边界内（每帧移动后调用）；`colliders()` 返回 XZ 碰撞矩形。
  - `Materials`（程序化 PBR 材质，离线可用，代替纯色 `MeshStandardMaterial`）：
    - `surfaceMaterial(kind, { color, tileMeters, roughness, metalness, bump })`：`kind` 为 concrete / plaster / tiles / planks / brick / metal / carpet / grass / asphalt / fabric / stone / plastic / sand，自带颜色、法线、粗糙度贴图，结果有缓存，可以放心复用。`color` 用色板颜色给材质染色。
    - 贴图按"世界米数"平铺：自己建的几何体先 `applyWorldUV(geo)`，同一材质用在大小不同的物体上纹理密度也一致。
    - `surfaceBox([宽, 高, 深], kind, opts)`：带倒角、原点在底部中心的盒子，适合程序化道具、墙体、箱子。
    - 有美术管线的材质资产（`loadPBRMaterial`）时优先用资产，`surfaceMaterial` 作为后备。
  - `CameraRig`（相机，**必须使用**）：第一人称与第三人称两台相机**每帧同步跟随**，同一画布按模式渲染。
    - `const rig = new CameraRig(engine, { distance, height, eyeHeight })`；`rig.third` 就是 `engine.camera`，`rig.first` 是第一人称相机，`rig.active` 是当前主视角相机（射线检测/准星用它）。
    - 每帧调用 `rig.follow(角色脚底位置, yaw, dt, { pitch, thirdYaw })`：yaw 为角色朝向（`rotation.y`，yaw=0 面朝 -Z）；`thirdYaw` 可固定第三人称相机方位。
    - `rig.hideFromFirstPerson(玩家模型)`：玩家自己的身体只在第三人称画面出现。
    - V 切换主视角（第一 ↔ 第三），C 循环 单视图 → 画中画 → 分屏；URL 参数 `?view=first|third|pip|split`（可组合，如 `view=first,split`）。不要再绑定 V/C 做别的功能。
    - `getState()` 必须包含 `view: rig.state()`（`{ main: 'first'|'third', mode: 'single'|'pip'|'split' }`）。
    - 第一人称下操作要合理：移动方向相对视角（W 朝 yaw 方向前进），鼠标视角（点击画布后 Pointer Lock）可选。
  - `UI`（界面组件库，**用它代替自己拼 HTML**；颜色/字体/圆角来自 `src/generated/theme.json`，由美术总监按美术设定写入）：
    - `const ui = createUI()`。
    - `ui.bar('hp', { label: '生命', color: 'danger', max: 100 }).set(值, 上限?)`：状态条；`ui.counter('coins', { icon: '🪙', label: '金币' }).set(值, 总数?)`：计数器（变化时自动弹跳）。
    - `ui.objective(标题, [步骤…])`、`ui.completeStep(i)`、`ui.clearObjective()`：右上角任务面板，玩家随时知道要做什么。
    - `ui.prompt('E', '打开大门')` / `ui.hidePrompt()`：靠近可交互物体时的按键提示（离开范围要隐藏）。
    - `ui.toast(文字, 'success'|'danger'|'accent', 毫秒)`：短消息；`ui.banner(标题, 副标题)`：章节/区域横幅；`ui.flash()`：受伤闪屏。
    - `ui.controls([['WASD', '移动'], ['E', '交互']])`：左下角操作说明。
    - `ui.screen({ title, subtitle, lines: [['WASD', '移动']], hint: '按 Enter 开始', kind: 'menu'|'win'|'lose'|'pause' })` / `ui.hideScreen()`：开始/胜利/失败/暂停全屏界面。
    - `ui.state()` → `{ prompt, banner, toast, objective, step, screen }`，放进 `getState().ui` 方便测试断言。
    - 旧接口 `createHUD().set(text)`、`showOverlay(title, subtitle)`、`hideOverlay()` 仍可用。
  - `Guide`（场景引导系统，**必须使用**：玩家第一次进入时要能看懂自己在哪、要去哪、什么能交互）：
    - `const guide = new Guide(engine, rig, { occluders: built.root, ui })`，每帧 `guide.update(dt, 玩家位置)`。
    - `guide.autoFromLevel({ skipMarkerTypes })`：按 level.json 给带 `label` 的物体与标记点挂名字标签、进入区域时显示区域名横幅。默认跳过 `enemy` 标记（会移动的实体请对实体对象调用 `guide.label(obj, …)`，让标签跟随移动）；其他会移动或被拾取的标记类型也放进 `skipMarkerTypes`。
    - `guide.label(物体或位置, '商人', { kind: 'npc'|'item'|'poi'|'danger'|'exit'|'info', icon, maxDistance, offsetY })`：给动态生成的物体（NPC、道具、敌人、门）挂头顶标签，会被墙遮挡、随距离淡出；物体移除时 `guide.removeLabel(obj)`。
    - `guide.setObjective('找到钥匙', 目标物体或位置)`：目标光柱 + 地面光圈 + 屏幕上的目标标记（显示距离，离开视野时变成边缘箭头）+ 顶部指南针刻度；完成后切换到下一个目标或 `clearObjective()`。`nearestMarker(type, pos, 排除集合)` 可找最近的目标点。
    - `guide.showRoute('main')`：在地面显示关卡路线的箭头（教程段或迷路时用）。
    - `guide.state()` → `{ objective, targetDistance, zone, labels, route }`，放进 `getState().guide`。
  - `TestHooks`：`window.__game = { ready, getState }`。
- `src/game/`：游戏逻辑都写在这里，按职责拆模块，例如 `Game.ts`（总控与状态机）、`Player.ts`、`Enemy.ts`、`Collectibles.ts`、`Effects.ts`、`Audio.ts`（关卡构建用 `engine/Level.ts`，不要另写一套）。单个文件不超过约 400 行。
- `src/generated/assets.json`：资产清单，由美术管线写入，**不要手改**。代码只通过资产 id 引用美术资源，这样美术重做或替换某个资产时，代码不需要任何修改。
  - `status=ready`：正式资产；`fallback`：降级产物（来自资源库或程序化噪声），同样可以直接使用。
  - `status=procedural` 或资产不存在：用代码程序化实现，形状和颜色参照美术设定。
  - 每个资产都要写成"有文件就加载，否则程序化"的形式，避免资产缺失导致游戏崩溃。
- `public/assets/`：静态资源目录，由美术管线或 `import_asset` 写入，不要手写二进制文件。

## 自动化测试契约（非常重要）

- `getState()` 必须返回**可 JSON 序列化**的普通对象（数字保留 2 位小数即可），包含设计中约定的全部字段，且要真实反映游戏状态。
- `markReady()` 只能在所有初始化（含模型加载）完成之后调用。
- 测试会在页面加载后直接发送键盘事件（不会先点击画布）。所以：
  - 核心玩法不能依赖 Pointer Lock 才能动；鼠标视角可以做成可选（点击画布后启用）。
  - 如果有开始界面，必须支持按 Enter（或 Space）开始，并在状态里体现，例如 `gameState: 'menu' | 'playing' | 'won' | 'lost'`。
- 场景可以带测试参数（`query`，例如 `skipMenu=1&timeLimit=6`），验证器会以 `index.html?skipMenu=1&timeLimit=6` 打开页面。游戏在初始化时用 `new URLSearchParams(location.search)` 读取，**不带参数时必须是正常游戏流程**；测试参数只调整初始化（跳过菜单、缩短时限、减少目标数），不改变规则。自动化测试时 `window.__E2E === true`，只用于关闭会干扰测试的东西（例如引导弹窗），不要据此改变玩法。
- 测试场景中的初始布局必须是确定性的：需要随机时使用固定种子的伪随机数（例如 mulberry32），保证每次加载结果一致。
- 运行时不能有任何 `console.error`、未捕获异常或 404 资源。

## Three.js 版本注意（r18x）

- 导入：`import * as THREE from 'three'`；扩展用 `three/addons/...`，例如 `import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'`（带 `.js` 后缀）。
- `PCFSoftShadowMap` 已移除，使用 `PCFShadowMap`（引擎已设置好）。
- 颜色空间：贴图颜色用 `texture.colorSpace = THREE.SRGBColorSpace`；渲染器输出已经是 sRGB。
- `THREE.Clock` 已不推荐使用，时间统一用 `update(dt, elapsed)` 的参数。
- 不要使用已经移除的 `Geometry`、`THREE.Math`，应使用 `BufferGeometry`、`THREE.MathUtils`。
- 不要从 CDN 或网络加载任何东西（字体、贴图、模型、脚本），离线也必须能运行。文字用 HTML/CSS 实现，不要用 TextGeometry。

## 画面质量要点

- 光照与环境由 `buildLevel(scene, engine)` 统一处理；额外的点光/聚光只用来强调重点（宝箱、出口、霓虹）。
- 表面质感：任何大于 1 米的表面都不要用纯色材质，用 `surfaceMaterial` 或材质资产；纯色只用于小道具、特效和 UI 化的物体。
- 场景要有层次：地标（远处可见的高塔/大门/灯光）、中景道具（箱子、长椅、路灯、植物）、近景细节；空旷的场地要用道具分隔出区域。
- 相机：统一用 `CameraRig`（已内置平滑跟随、初始化时直接就位）；保证第三人称主角在画面中央且不被遮挡，相机不要贴墙（验证器会测量画面并在大面积单色/缺少细节时判为失败），第一人称不要看到自己身体的内部。
- 统一的低多边形或卡通风格比混搭写实模型更好看；同一场景的模型尺度要一致（主角大约 1.6~2 米高）。
- 给玩家反馈：拾取/受伤时缩放弹跳、闪烁、粒子（`Points` 或小网格）、屏幕震动、`ui.toast` / `ui.flash` / 计数器动画。

## 引导与可读性（评审按"第一次玩的玩家"打分）

- 开局 3 秒内玩家要能看到：当前目标（`ui.objective` + `guide.setObjective`）、操作说明（`ui.controls` 或开始界面）、自己所在区域名。
- 每个可交互物体：头顶标签（`guide.label`）+ 靠近时按键提示（`ui.prompt`）+ 交互后反馈（toast/音效/动画）。
- 目标始终可追踪：完成一个目标立即 `setObjective` 下一个；全部完成后指向出口/终点。
- 危险区域与敌人用 `kind: 'danger'` 标签或红色地面标记提示。
- `getState()` 建议包含 `guide: guide.state()` 和 `ui: ui.state()`，测试场景可以断言目标切换（如 `guide.objective` 改变）与提示出现（`ui.prompt` 非空）。

## 性能

- 复用几何体和材质（大量相同物体用 `InstancedMesh`）；不要在每帧 `new` Vector3/Mesh，在类里缓存临时向量。
- 移除物体时 `scene.remove(obj)`，长期不用的几何体/材质调用 `dispose()`。
- 碰撞优先用简单的距离/AABB 检测（`Box3`、`Sphere`）。确实需要物理时再考虑自己实现简单的重力与地面检测，不要引入新的 npm 依赖。

## 代码风格

- TypeScript 严格模式，不用 `any` 逃避类型错误；常量放在文件顶部（速度、尺寸、颜色）。
- 用状态机管理游戏流程（menu → playing → won/lost），重新开始时重置所有状态（可按 R 或 Enter 重开）。
- 音效用 WebAudio 合成简单音效（oscillator + gain 包络），在用户第一次按键后再创建 AudioContext。
