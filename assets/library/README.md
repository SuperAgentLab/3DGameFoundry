# 本地资源库

把下载的免费 3D 资源包解压到这里（每个资源包一个子目录），然后运行：

```bash
npm run assets -- index
```

agent 就能通过 `search_assets` 搜到这些模型，并用 `import_asset` 导入游戏（`.gltf` 引用的外部贴图、`.bin` 会一并复制）。

推荐的 CC0 资源（下载 GLB/glTF 格式）：

- [Kenney](https://kenney.nl/assets?q=3d)：平台跳跃、赛车、城市、太空、地牢等成套低多边形资源
- [Quaternius](https://quaternius.com/)：带动画的角色、动物、武器、自然场景
- [Poly Pizza](https://poly.pizza/)：大量单个低多边形模型（注意逐个核对许可证）

建议：同一个游戏尽量使用同一套资源包，风格才统一。
