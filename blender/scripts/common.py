"""harness 调用的 Blender 无界面脚本的公共工具。

坐标约定：游戏（three.js / glTF）为 Y 向上，Blender 为 Z 向上。
游戏坐标 (x, y, z) 对应 Blender (x, -z, y)；绕游戏 Y 轴旋转 θ 等于绕 Blender Z 轴旋转 θ。
"""
import json
import math
import os
import sys

import bpy


def load_args():
    argv = sys.argv[sys.argv.index('--') + 1:]
    with open(argv[0], encoding='utf-8') as f:
        return json.load(f)


def write_result(args, data):
    with open(args['result'], 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False)


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.unit_settings.system = 'METRIC'
    return scene


def to_bl(p):
    x, y, z = (list(p) + [0, 0, 0])[:3]
    return (x, -z, y)


def size_to_bl(s):
    x, y, z = (list(s) + [1, 1, 1])[:3]
    return (x, z, y)


def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_rgba(h, alpha=1.0):
    h = (h or '#888888').lstrip('#')
    if len(h) != 6:
        h = '888888'
    return tuple(srgb_to_linear(int(h[i:i + 2], 16) / 255) for i in (0, 2, 4)) + (alpha,)


def import_glb(path):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=path)
    return [o for o in bpy.data.objects if o not in before]


def mesh_objects(objs=None):
    return [o for o in (objs if objs is not None else bpy.context.scene.objects) if o.type == 'MESH']


def world_bbox(objs):
    """返回 Blender 世界坐标下的 (min, max)"""
    import mathutils
    lo = [math.inf] * 3
    hi = [-math.inf] * 3
    bpy.context.view_layer.update()
    for o in mesh_objects(objs):
        for corner in o.bound_box:
            w = o.matrix_world @ mathutils.Vector(corner)
            for i in range(3):
                lo[i] = min(lo[i], w[i])
                hi[i] = max(hi[i], w[i])
    if lo[0] == math.inf:
        return (0, 0, 0), (0, 0, 0)
    return tuple(lo), tuple(hi)


def triangle_count(objs=None):
    n = 0
    for o in mesh_objects(objs):
        for p in o.data.polygons:
            n += len(p.vertices) - 2
    return n


def select_only(objs, active=None):
    bpy.ops.object.select_all(action='DESELECT')
    for o in objs:
        o.select_set(True)
    if active is not None or objs:
        bpy.context.view_layer.objects.active = active or objs[0]


def save_blend(path):
    """另存 .blend，并删除覆盖保存时 Blender 生成的 .blend1 备份"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=path)
    if os.path.exists(path + '1'):
        os.remove(path + '1')


def export_glb(path, objs):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    select_only(objs)
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format='GLB',
        use_selection=True,
        export_apply=True,
        export_yup=True,
        export_extras=True,
        export_cameras=False,
        export_lights=False,
    )


def eevee_engine():
    items = [e.identifier for e in bpy.types.RenderSettings.bl_rna.properties['engine'].enum_items]
    for name in ('BLENDER_EEVEE_NEXT', 'BLENDER_EEVEE'):
        if name in items:
            return name
    return 'CYCLES'


def use_cycles(scene, samples):
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = samples
    scene.cycles.device = 'CPU'
    try:
        prefs = bpy.context.preferences.addons['cycles'].preferences
        for backend in ('METAL', 'OPTIX', 'CUDA', 'HIP', 'ONEAPI'):
            try:
                prefs.compute_device_type = backend
                prefs.get_devices()
                if any(d.type != 'CPU' for d in prefs.devices):
                    for d in prefs.devices:
                        d.use = True
                    scene.cycles.device = 'GPU'
                    break
            except TypeError:
                continue
    except Exception:
        pass
    return scene.cycles.device


def principled(name, color='#888888', roughness=0.8, metallic=0.0, emissive=None):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = hex_rgba(color)
    bsdf.inputs['Roughness'].default_value = roughness
    bsdf.inputs['Metallic'].default_value = metallic
    if emissive:
        bsdf.inputs['Emission Color'].default_value = hex_rgba(emissive)
        bsdf.inputs['Emission Strength'].default_value = 1.5
    return mat


def pbr_material(name, maps, repeat=(1.0, 1.0)):
    """PBR 贴图组材质；repeat 为 UV 平铺次数"""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes.get('Principled BSDF')
    coord = nt.nodes.new('ShaderNodeTexCoord')
    mapping = nt.nodes.new('ShaderNodeMapping')
    mapping.inputs['Scale'].default_value = (repeat[0], repeat[1], 1)
    nt.links.new(coord.outputs['UV'], mapping.inputs['Vector'])

    def tex(path, non_color=False):
        node = nt.nodes.new('ShaderNodeTexImage')
        node.image = bpy.data.images.load(path, check_existing=True)
        if non_color:
            node.image.colorspace_settings.name = 'Non-Color'
        nt.links.new(mapping.outputs['Vector'], node.inputs['Vector'])
        return node

    nt.links.new(tex(maps['color']).outputs['Color'], bsdf.inputs['Base Color'])
    if maps.get('roughness'):
        nt.links.new(tex(maps['roughness'], True).outputs['Color'], bsdf.inputs['Roughness'])
    if maps.get('normal'):
        nm = nt.nodes.new('ShaderNodeNormalMap')
        nt.links.new(tex(maps['normal'], True).outputs['Color'], nm.inputs['Color'])
        nt.links.new(nm.outputs['Normal'], bsdf.inputs['Normal'])
    return mat
