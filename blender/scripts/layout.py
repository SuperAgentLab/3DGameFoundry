"""场景布置：按关卡布局（level.json）在 Blender 中摆放资产与几何体、设置灯光与观察点相机，
保存 .blend 并导出静态关卡 glb（动态物体如玩家、敌人、收集物由游戏代码根据标记生成）。"""
import math
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

import bpy  # noqa: E402
import common  # noqa: E402

args = common.load_args()
layout = args['layout']
assets = args.get('assets', {})
scene = common.reset_scene()

level_col = bpy.data.collections.new('Level')
scene.collection.children.link(level_col)
view_col = bpy.data.collections.new('Viewpoints')
scene.collection.children.link(view_col)


def link(obj, col=level_col):
    for c in obj.users_collection:
        c.objects.unlink(obj)
    col.objects.link(obj)


material_cache = {}


def surface_material(asset_id, color, size_xz):
    """贴图资产 → PBR 材质（按 repeatMeters 平铺）；否则纯色材质"""
    info = assets.get(asset_id or '')
    if info and info.get('maps'):
        r = info.get('repeatMeters') or 2.0
        key = (asset_id, round(size_xz[0] / r, 2), round(size_xz[1] / r, 2))
        if key not in material_cache:
            material_cache[key] = common.pbr_material(f'{asset_id}', info['maps'], (size_xz[0] / r, size_xz[1] / r))
        return material_cache[key]
    key = ('color', color)
    if key not in material_cache:
        material_cache[key] = common.principled(f'color_{(color or "888888").lstrip("#")}', color or '#888888')
    return material_cache[key]


def tag(obj, item):
    obj['levelId'] = item['id']
    obj['collider'] = item.get('collider', 'box')
    if item.get('tags'):
        obj['tags'] = ','.join(item['tags'])


missing = []
created = 0

# 地面
b = layout['bounds']
ground = layout.get('ground', {})
bpy.ops.mesh.primitive_plane_add(size=1)
g = bpy.context.active_object
g.name = 'ground'
g.scale = (b['width'], b['depth'], 1)
bpy.ops.object.transform_apply(scale=True)
g.data.materials.append(surface_material(ground.get('assetId'), ground.get('color', '#808080'), (b['width'], b['depth'])))
tag(g, {'id': 'ground', 'collider': 'none', 'tags': ['ground']})
link(g)

for item in layout.get('objects', []):
    pos = common.to_bl(item.get('position', [0, 0, 0]))
    rot = math.radians(item.get('rotationY', 0))
    size = item.get('size') or [1, 1, 1]
    info = assets.get(item.get('assetId') or '')
    if info and info.get('model'):
        new = common.import_glb(info['model'])
        roots = [o for o in new if o.parent is None]
        for o in new:
            link(o)
        # 先把模型底部中心移到原点，再挂到 holder 上统一缩放/旋转/定位
        lo, hi = common.world_bbox(new)
        for o in roots:
            o.location.x -= (lo[0] + hi[0]) / 2
            o.location.y -= (lo[1] + hi[1]) / 2
            o.location.z -= lo[2]
        holder = bpy.data.objects.new(item['id'], None)
        link(holder)
        for o in roots:
            o.parent = holder
        h = hi[2] - lo[2]
        s = (size[1] / h) if h > 1e-6 and size[1] else 1.0
        holder.scale = (s, s, s)
        holder.rotation_euler = (0, 0, rot)
        holder.location = pos
        tag(holder, item)
        for o in common.mesh_objects(new):
            tag(o, item)
        created += 1
        continue
    if item.get('assetId') and not (info and info.get('maps')):
        missing.append(item['assetId'])

    shape = item.get('shape', 'box')
    sx, sy, sz = common.size_to_bl(size)
    if shape == 'cylinder':
        bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.5, depth=1)
    elif shape == 'sphere':
        bpy.ops.mesh.primitive_uv_sphere_add(segments=24, ring_count=12, radius=0.5)
    elif shape == 'plane':
        bpy.ops.mesh.primitive_plane_add(size=1)
    else:
        bpy.ops.mesh.primitive_cube_add(size=1)
    o = bpy.context.active_object
    o.name = item['id']
    o.scale = (sx, sy, sz if shape != 'plane' else 1)
    bpy.ops.object.transform_apply(scale=True)
    # 原点在底部中心；平面抬高 1cm，避免与地面共面（Cycles 会把共面处算成全遮蔽的黑块）
    o.data.transform(__import__('mathutils').Matrix.Translation((0, 0, sz / 2 if shape != 'plane' else 0.01)))
    o.location = pos
    o.rotation_euler = (0, 0, rot)
    o.data.materials.append(surface_material(item.get('assetId'), item.get('color'), (max(sx, sy), sz)))
    if shape == 'cylinder' or shape == 'sphere':
        bpy.ops.object.shade_smooth()
    tag(o, item)
    link(o)
    created += 1

# 灯光与环境（用于烘焙与预览渲染；游戏内灯光由代码按 level.json 创建）
sun_cfg = layout.get('sun', {})
d = sun_cfg.get('direction', [-0.5, -1, -0.3])
sun_data = bpy.data.lights.new('sun', 'SUN')
sun_data.energy = sun_cfg.get('intensity', 3.0)
sun_data.color = common.hex_rgba(sun_cfg.get('color', '#ffffff'))[:3]
sun_data.angle = math.radians(3)
sun = bpy.data.objects.new('sun', sun_data)
scene.collection.objects.link(sun)
dir_bl = __import__('mathutils').Vector(common.to_bl(d)).normalized()
sun.rotation_euler = (-dir_bl).to_track_quat('Z', 'Y').to_euler()

amb = layout.get('ambient', {})
world = bpy.data.worlds.new('world')
world.use_nodes = True
bg = world.node_tree.nodes.get('Background')
bg.inputs['Color'].default_value = common.hex_rgba(amb.get('sky', '#8899aa'))
bg.inputs['Strength'].default_value = amb.get('intensity', 1.0)
scene.world = world

# 观察点相机（不导出到游戏）
for vp in layout.get('viewpoints', []):
    cam_data = bpy.data.cameras.new(f"VP_{vp['id']}")
    cam_data.lens = 24 if vp.get('purpose') == 'vr' else 28
    cam = bpy.data.objects.new(f"VP_{vp['id']}", cam_data)
    cam['purpose'] = vp.get('purpose', 'preview')
    cam.location = common.to_bl(vp['position'])
    target = vp.get('lookAt')
    if target:
        direction = __import__('mathutils').Vector(common.to_bl(target)) - cam.location
        cam.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
    else:
        cam.rotation_euler = (math.radians(90), 0, 0)
    view_col.objects.link(cam)

common.save_blend(args['outBlend'])
export_objs = [o for o in level_col.all_objects if o.type in ('MESH', 'EMPTY')]
common.export_glb(args['outGlb'], export_objs)
common.write_result(args, {
    'objects': created,
    'triangles': common.triangle_count(export_objs),
    'missingAssets': sorted(set(missing)),
    'viewpoints': len(layout.get('viewpoints', [])),
})
