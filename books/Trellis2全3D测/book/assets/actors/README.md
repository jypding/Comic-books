# 演员库分组规范（2.5D / 3D）

扫描目录：本目录 `assets/actors/`，下分两组子文件夹。
- `2.5D/`：无骨静态/帧序列人物，贴片或厚度网格复用；动作走预生成帧序列，不绑骨。
- `3D/`：带骨架模型（.glb/.fbx/.blend，自带 armature + 姿势库），走骨架姿势循环微动。

## 2.5D 演员包结构（每个演员一个子文件夹）

```
2.5D/<演员名>/
  meta.json        # 条目描述（必填）
  base.png         # 静态底图 / 首帧（无动画时显示）
  mesh.glb         # 可选：2.5D 厚度挤出网格（前端受光/投影用）
  anim/            # 可选：预生成 RGBA 帧序列；缺省=静态站桩
    frame_000.png
    frame_001.png
    ...
```

### meta.json 字段（对齐前端 layers.json 的 anim 条目）

```json
{
  "name": "老者",
  "group": "2.5D",
  "base": "base.png",
  "mesh": "mesh.glb",
  "anim": {
    "dir": "anim",
    "frames": 90,
    "fps": 24,
    "prefix": "frame_",
    "ext": "png"
  },
  "bbox": null,
  "shadowOpacity": 0.55
}
```

- `anim.dir` 相对本包文件夹；帧路径 = `anim.dir / prefix + 补零帧号 + ext`。
- 2.5D 动画是**提前用 H3/I2V 出片 → 抠像 RGBA 帧**打包，不是模型现场骨骼动作；
  模型本身无骨，不能现场生成肢体动作。
- `mesh` 可选；只做贴片复用可省略。

## 3D 演员包结构

直接放带骨架的模型文件（`.glb/.gltf/.fbx/.blend/.obj`），同名去重、.blend 优先；
可选 `meta.json` 标注 `has_armature: true`、`default_pose`。

## 现状（2026-12-25）

- 本目录刚建，暂无入库素材。
- 现有样板 woman/elder4 在 `pages/page0002/`：静态网格在 scene.glb，帧序列在 `anim/woman/` 等。
- 入库时把对应静态底图/网格 + 帧序列拷进 `2.5D/<演员名>/`，补 meta.json。
