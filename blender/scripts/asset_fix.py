"""资产标准化：合并网格、应用变换、原点置于底部中心、缩放到游戏内高度、合并重复材质、
生成 LOD（Decimate）与包围盒碰撞体。骨骼模型不处理（避免破坏蒙皮）。"""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

import bpy  # noqa: E402
import common  # noqa: E402

args = common.load_args()
common.reset_scene()
objs = common.import_glb(args['src'])

if any(o.type == 'ARMATURE' for o in objs):
    common.write_result(args, {'skipped': '骨骼模型，跳过标准化'})
    sys.exit(0)

meshes = common.mesh_objects(objs)
if not meshes:
    raise RuntimeError('模型中没有网格')

# 解除父子关系并应用变换，合并为单个网格（join 之后被合并的对象引用失效，先记下非网格对象）
others = [o for o in objs if o.type != 'MESH']
common.select_only(meshes)
bpy.ops.object.parent_clear(type='CLEAR_KEEP_TRANSFORM')
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
if len(meshes) > 1:
    bpy.ops.object.join()
obj = bpy.context.view_layer.objects.active
obj.name = args.get('name', 'asset')
for o in others:
    bpy.data.objects.remove(o, do_unlink=True)

# 合并重复材质（按基础色贴图 / 颜色 / 粗糙度 / 金属度）
def material_key(m):
    if not m or not m.use_nodes:
        return None
    bsdf = next((n for n in m.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
    if not bsdf:
        return None
    base = bsdf.inputs['Base Color']
    img = None
    if base.is_linked and base.links[0].from_node.type == 'TEX_IMAGE':
        img = base.links[0].from_node.image.name if base.links[0].from_node.image else None
    color = None if img else tuple(round(c, 3) for c in base.default_value)
    return (img, color, round(bsdf.inputs['Roughness'].default_value, 2), round(bsdf.inputs['Metallic'].default_value, 2))

seen = {}
merged = 0
for slot in obj.material_slots:
    k = material_key(slot.material)
    if k is None:
        continue
    if k in seen and seen[k] != slot.material:
        slot.material = seen[k]
        merged += 1
    else:
        seen[k] = slot.material

# 清理：合并重复顶点
bpy.ops.object.mode_set(mode='EDIT')
bpy.ops.mesh.select_all(action='SELECT')
bpy.ops.mesh.remove_doubles(threshold=0.0001)
bpy.ops.object.mode_set(mode='OBJECT')

# 缩放到目标高度，原点放到底部中心
lo, hi = common.world_bbox([obj])
height = hi[2] - lo[2]
scale = 1.0
target = args.get('targetHeight')
if target and height > 1e-6:
    scale = target / height
obj.scale = (scale, scale, scale)
bpy.ops.object.transform_apply(scale=True)
lo, hi = common.world_bbox([obj])
offset = ((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2])
obj.data.transform(__import__('mathutils').Matrix.Translation((-offset[0], -offset[1], -offset[2])))
obj.location = (0, 0, 0)
lo, hi = common.world_bbox([obj])

common.export_glb(args['dest'], [obj])
result = {
    'triangles': common.triangle_count([obj]),
    'materialsMerged': merged,
    'scale': round(scale, 5),
    # 游戏坐标（Y 向上）：尺寸 [宽, 高, 深]，中心相对模型原点（底部中心）
    'collider': {
        'type': 'box',
        'size': [round(hi[0] - lo[0], 3), round(hi[2] - lo[2], 3), round(hi[1] - lo[1], 3)],
        'center': [0, round((hi[2] - lo[2]) / 2, 3), 0],
    },
    'lods': [],
}

# LOD：复制并 Decimate
base_tris = result['triangles']
for i, ratio in enumerate(args.get('lods', []), start=1):
    if base_tris * ratio < 50:
        break
    common.select_only([obj])
    bpy.ops.object.duplicate()
    lod = bpy.context.view_layer.objects.active
    mod = lod.modifiers.new('decimate', 'DECIMATE')
    mod.ratio = ratio
    bpy.ops.object.modifier_apply(modifier=mod.name)
    path = args['dest'].replace('.glb', f'.lod{i}.glb')
    common.export_glb(path, [lod])
    result['lods'].append({'file': path, 'ratio': ratio, 'triangles': common.triangle_count([lod])})
    bpy.data.objects.remove(lod, do_unlink=True)

common.write_result(args, result)
