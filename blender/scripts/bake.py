"""AO 烘焙：为静态网格生成第二套 UV（AO_UV），用 Cycles 烘焙环境光遮蔽贴图，
并通过「glTF Material Output」节点组接到 glTF occlusionTexture（three.js 读作 aoMap，使用 uv1）。"""
import os
import sys
import time

sys.path.insert(0, os.path.dirname(__file__))

import bpy  # noqa: E402
import common  # noqa: E402

args = common.load_args()
bpy.ops.wm.open_mainfile(filepath=args['blend'])
scene = bpy.context.scene
device = common.use_cycles(scene, args.get('samples', 16))
out_dir = args['textureDir']
os.makedirs(out_dir, exist_ok=True)
max_res = args.get('resolution', 512)
started = time.time()


def gltf_output_group():
    name = 'glTF Material Output'
    group = bpy.data.node_groups.get(name)
    if group is None:
        group = bpy.data.node_groups.new(name, 'ShaderNodeTree')
        group.interface.new_socket(name='Occlusion', in_out='INPUT', socket_type='NodeSocketFloat')
    return group


level = bpy.data.collections.get('Level')
targets = [o for o in (level.all_objects if level else scene.objects)
           if o.type == 'MESH' and 'dynamic' not in str(o.get('tags', '')) and len(o.data.polygons) > 0]
targets = targets[: args.get('maxObjects', 80)]
group = gltf_output_group()
prepared, failed = [], []

for obj in targets:
    try:
        mesh = obj.data
        if mesh.users > 1:
            obj.data = mesh = mesh.copy()
        if not mesh.materials:
            mesh.materials.append(common.principled(f'{obj.name}_mat'))
        original_uv = mesh.uv_layers.active.name if mesh.uv_layers.active else None
        if 'AO_UV' not in mesh.uv_layers:
            mesh.uv_layers.new(name='AO_UV')
        mesh.uv_layers.active = mesh.uv_layers['AO_UV']
        common.select_only([obj])
        bpy.ops.object.mode_set(mode='EDIT')
        bpy.ops.mesh.select_all(action='SELECT')
        bpy.ops.uv.smart_project(island_margin=0.03)
        bpy.ops.object.mode_set(mode='OBJECT')

        dims = obj.dimensions
        area = max(dims.x * dims.y, dims.x * dims.z, dims.y * dims.z)
        res = int(max(64, min(max_res, 2 ** round(__import__('math').log2(max(64, area ** 0.5 * 64))))))
        img = bpy.data.images.new(f'ao_{obj.name}', res, res, alpha=False)
        img.generated_color = (1, 1, 1, 1)

        # 每个物体独占材质，烘焙结果写到各自的 AO 贴图
        for slot in obj.material_slots:
            if slot.material is None:
                continue
            mat = slot.material.copy()
            slot.material = mat
            mat.use_nodes = True
            nt = mat.node_tree
            uv = nt.nodes.new('ShaderNodeUVMap')
            uv.uv_map = 'AO_UV'
            tex = nt.nodes.new('ShaderNodeTexImage')
            tex.image = img
            tex.image.colorspace_settings.name = 'Non-Color'
            nt.links.new(uv.outputs['UV'], tex.inputs['Vector'])
            nt.nodes.active = tex
            sep = nt.nodes.new('ShaderNodeSeparateColor')
            nt.links.new(tex.outputs['Color'], sep.inputs['Color'])
            out = nt.nodes.new('ShaderNodeGroup')
            out.node_tree = group
            nt.links.new(sep.outputs['Red'], out.inputs['Occlusion'])

        prepared.append((obj, img, original_uv))
    except Exception as e:  # 单个物体失败不影响其他
        failed.append(f'{obj.name}: {e}')
        if bpy.context.object and bpy.context.object.mode != 'OBJECT':
            bpy.ops.object.mode_set(mode='OBJECT')

# 一次性烘焙所有物体（每个材质的活动贴图节点各自接收结果），比逐个烘焙快一个数量级
baked = []
if prepared:
    common.select_only([p[0] for p in prepared])
    bpy.ops.object.bake(type='AO', margin=4, use_clear=True)
    for obj, img, original_uv in prepared:
        img.filepath_raw = os.path.join(out_dir, f'ao_{obj.name}.png')
        img.file_format = 'PNG'
        img.save()
        if original_uv:
            obj.data.uv_layers.active = obj.data.uv_layers[original_uv]
        baked.append(obj.name)

common.save_blend(args['outBlend'])
export_objs = [o for o in (level.all_objects if level else scene.objects) if o.type in ('MESH', 'EMPTY')]
common.export_glb(args['outGlb'], export_objs)
common.write_result(args, {
    'baked': len(baked),
    'failed': failed[:20],
    'device': device,
    'seconds': round(time.time() - started, 1),
})
