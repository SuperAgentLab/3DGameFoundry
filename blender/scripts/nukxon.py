"""Nukxon VR Exporter 衔接：
1. 检测插件（未安装且提供了安装包时自动安装并启用）；
2. 在关卡的 VR 观察点放置人眼高度的热点相机（Hotspot_*），保存为 Nukxon 就绪的 .blend；
3. 列出插件提供的算子与场景属性；开启自动导出时尝试调用导出算子。
插件的相机放置是交互式操作，无界面调用不一定成功；失败时打开生成的 .blend，在 Nukxon 面板中点 Export 即可。
本脚本不加 --factory-startup 运行，以便加载用户已安装的扩展。"""
import glob
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

import addon_utils  # noqa: E402
import bpy  # noqa: E402
import common  # noqa: E402

args = common.load_args()
result = {'installed': False, 'module': None, 'operators': [], 'sceneProps': [], 'hotspots': 0, 'exported': None, 'notes': []}


def find_module():
    for m in addon_utils.modules(refresh=True):
        if 'nukxon' in m.__name__.lower():
            return m.__name__
    return None


module = find_module()
zip_path = args.get('addonZip')
if not module and zip_path and os.path.exists(zip_path):
    try:
        bpy.ops.extensions.package_install_files(filepath=zip_path, repo='user_default', enable_on_install=True)
        result['notes'].append(f'已安装插件包 {os.path.basename(zip_path)}')
    except Exception as e:
        try:
            bpy.ops.preferences.addon_install(filepath=zip_path, overwrite=True)
            result['notes'].append(f'扩展安装失败（{e}），改用传统插件安装')
        except Exception as e2:
            result['notes'].append(f'安装失败：{e2}')
    module = find_module()

if module:
    try:
        addon_utils.enable(module, default_set=True, persistent=True)
        bpy.ops.wm.save_userpref()
        result['installed'] = True
        result['module'] = module
    except Exception as e:
        result['notes'].append(f'启用插件失败：{e}')

bpy.ops.wm.open_mainfile(filepath=args['blend'])
scene = bpy.context.scene

col = bpy.data.collections.get('Nukxon_Hotspots') or bpy.data.collections.new('Nukxon_Hotspots')
if col.name not in scene.collection.children:
    scene.collection.children.link(col)
for vp in args.get('viewpoints', []):
    pos = list(vp['position'])
    pos[1] = vp.get('eyeHeight', 1.6) if vp.get('purpose') == 'vr' else pos[1]
    data = bpy.data.cameras.new(f"Hotspot_{vp['id']}")
    data.lens = 18
    cam = bpy.data.objects.new(f"Hotspot_{vp['id']}", data)
    cam.location = common.to_bl(pos)
    cam.rotation_euler = (1.5708, 0, 0)
    col.objects.link(cam)
    result['hotspots'] += 1
if col.objects:
    scene.camera = col.objects[0]

for mod_name in dir(bpy.ops):
    if mod_name.startswith('_'):
        continue
    mod = getattr(bpy.ops, mod_name)
    for op_name in dir(mod):
        if 'nukxon' in f'{mod_name}.{op_name}'.lower():
            result['operators'].append(f'{mod_name}.{op_name}')
result['sceneProps'] = [p for p in dir(scene) if 'nukxon' in p.lower()]

common.save_blend(args['outBlend'])

if result['installed'] and args.get('autoExport'):
    export_ops = [o for o in result['operators'] if 'export' in o.lower()]
    for op_id in export_ops:
        mod_name, op_name = op_id.split('.', 1)
        op = getattr(getattr(bpy.ops, mod_name), op_name)
        props = {p.identifier for p in op.get_rna_type().properties}
        kwargs = {}
        target = os.path.join(args['outDir'], f"{args.get('name', 'level')}.nukxon")
        for key in ('filepath', 'output_path', 'export_path', 'path'):
            if key in props:
                kwargs[key] = target
                break
        try:
            op(**kwargs)
            result['notes'].append(f'已调用 {op_id}')
            break
        except Exception as e:
            result['notes'].append(f'{op_id} 调用失败：{str(e)[:200]}')

found = sorted(glob.glob(os.path.join(args['outDir'], '*.nukxon')), key=os.path.getmtime)
if found:
    result['exported'] = found[-1]
common.write_result(args, result)
