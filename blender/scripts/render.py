"""关卡预览渲染：俯视平面图、各预览观察点透视图（EEVEE），出生点等距柱状全景图（Cycles）。"""
import math
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

import bpy  # noqa: E402
import common  # noqa: E402

args = common.load_args()
bpy.ops.wm.open_mainfile(filepath=args['blend'])
scene = bpy.context.scene
out_dir = args['outDir']
os.makedirs(out_dir, exist_ok=True)
w, h = args.get('resolution', [1280, 720])
files = []


def render_to(path, camera, engine, res):
    scene.camera = camera
    scene.render.engine = engine
    scene.render.resolution_x, scene.render.resolution_y = res
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.filepath = path
    bpy.ops.render.render(write_still=True)
    files.append(path)


eevee = common.eevee_engine()
scene.view_settings.view_transform = 'AgX' if 'AgX' in [i.identifier for i in scene.view_settings.bl_rna.properties['view_transform'].enum_items] else 'Filmic'

# 俯视平面图
bounds = args['bounds']
cam_data = bpy.data.cameras.new('plan')
cam_data.type = 'ORTHO'
cam_data.ortho_scale = max(bounds['width'], bounds['depth']) * 1.05
plan = bpy.data.objects.new('plan', cam_data)
plan.location = (0, 0, 100)
scene.collection.objects.link(plan)
cam_data.clip_end = 300
render_to(os.path.join(out_dir, 'plan.png'), plan, eevee, (1024, 1024))

cams = [o for o in scene.objects if o.type == 'CAMERA' and o.name.startswith('VP_')]
previews = [c for c in cams if c.get('purpose') != 'vr'] or cams[:1]
for c in previews[:4]:
    render_to(os.path.join(out_dir, f'{c.name}.png'), c, eevee, (w, h))

# 全景：第一个 VR 观察点（没有则用第一个观察点）
vr = [c for c in cams if c.get('purpose') == 'vr'] or cams[:1]
if vr and args.get('panorama', True):
    src = vr[0]
    pano_data = bpy.data.cameras.new('pano')
    pano_data.type = 'PANO'
    try:
        pano_data.panorama_type = 'EQUIRECTANGULAR'
    except AttributeError:
        pano_data.cycles.panorama_type = 'EQUIRECTANGULAR'
    pano = bpy.data.objects.new('pano', pano_data)
    pano.location = src.location
    pano.rotation_euler = (math.radians(90), 0, src.rotation_euler.z)
    scene.collection.objects.link(pano)
    common.use_cycles(scene, args.get('samples', 24))
    scene.cycles.use_denoising = True
    render_to(os.path.join(out_dir, 'panorama.png'), pano, 'CYCLES', (2048, 1024))

common.write_result(args, {'files': files, 'engine': eevee})
