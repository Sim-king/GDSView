# GDSView — 芯片版图微信小程序

> **纯本地、零后端的移动芯片版图（GDSII）查看器** — 支持 2D 大版图浏览、版本差异对比、轻量化异步 DRC 与 3D 工艺层叠交互展示。

GDSView is an offline-first WeChat Mini Program for inspecting GDSII semiconductor / photonic IC layouts on mobile devices, featuring streaming 2D rendering, A/B layout diffing, lightweight asynchronous DRC checks, and interactive Three.js 3D stackup visualization.

---

## 核心特性

### 1. 纯本地 GDSII 2D 查看器（`pages/viewer`）
- **流式分块解析**：支持 2 MB 分块流式解析 `BOUNDARY`、`PATH`、`BOX`、`SREF`、`AREF`、`TEXT` 及完整 `STRANS`（镜像/旋转/缩放/绝对尺寸），兼顾双精度坐标与移动端内存保护。
- **高性能交互渲染**：优先 Canvas 2D 高分屏渲染（支持离屏帧缓存交互预览、32×32 空间网格加速与分片绘制），按层号稳定分配高对比度配色，支持自动横屏与手动 90° 锁屏横屏。
- **层级单元与工程辅助工具**：层级 Cell 树切换、逐层显隐与高亮、带顶点/边缘吸附的两点测距尺子、动态比例尺、圈选/框选/箭头标注与带比例尺水印的截图导出。

### 2. A/B 版本差异对比（`pages/diff`）
- **几何级差异检出**：支持多边形拼合与带孔区域精准比对，支持分帧续扫并严格区分「完全一致」与「预算截断/引用缺失导致的部分核对」。
- **严谨的单元匹配策略**：区分手动选单元、自动同名匹配与缺失同名回退，换版后自动重算未手选一侧且绝不将错配/缺省结果静默报为无差异。
- **同步视图与闪视**：两版联动缩放平移、删红增绿高亮、逐处跳转定位、A/B 闪视切换及按层过滤。

### 3. 轻量化异步 DRC 检查（`utils/drc.js`）
- 内置 5 类常用规则：**最小线宽**、**最小间距**、**尖角检查**、**指定层重叠**与**波导断点检测**。
- 内置硅光（0.2 µm）、MEMS（2 µm）、封装/PCB（20 µm）参考预设，采用均匀空间哈希网格与时间片分帧执行，支持「当前视野 / 全版图」范围切换与随时取消。

### 4. 3D 工艺层叠立体示意图（独立分包 `subpackages/view3d`）
- **交互 3D 浏览**：基于 `threejs-miniprogram` WebGL 渲染，支持单指旋转、双指缩放/平移、等轴测/俯视/正视/侧视快捷视角、Z 轴高度倍率、层间爆炸展开、X/Y 实时截面剖切、深色/浅色主题与纯图导出。
- **内置可运行示例**：自带纯程序生成的 7 层硅光 SOI 微环调制器示例版图（无需任何外部文件即可体验）。
- **灵活的工艺厚度配置**：内置「自动阶梯 / 硅光 SOI / 薄膜铌酸锂 / CMOS」四套参考模板，支持逐层调整 `Z₀`、厚度、透明度与显隐，按文件持久保存；显式区分已核对参数与参考假设值（字段级 `z0Assumed` / `thickAssumed`）。
- **微信导入 JSON / CSV 工艺规则**：支持按 `Layer/Datatype` 合并导入自定义厚度规则、收藏至「我的规则」按内容指纹去重跨版图复用，以及一键复制规则 JSON 共享。

---

## 隐私与安全承诺

- **完全离线运行**：所有 `.gds` 版图文件与 `.json` / `.csv` 工艺规则均在微信客户端本机解析、渲染与本地存储，**不设后端服务器，不向任何外部地址上传版图数据**。
- **微信隐私接口清单**：当前源码仅调用以下 3 个微信隐私相关接口：
  1. `wx.chooseMessageFile` — 从微信聊天记录选择本地 GDSII 或工艺规则文件
  2. `wx.saveImageToPhotosAlbum` — 用户主动点击导出时保存 2D/3D 示意图至相册
  3. `wx.setClipboardData` — 用户主动点击「复制 JSON」时将工艺规则写入剪贴板

---

## 快速开始

### 1. 在微信开发者工具中运行

```bash
git clone https://github.com/lihengwang121-maker/GDSView.git
cd GDSView
```

1. 打开 **微信开发者工具**，选择「导入项目」，项目目录指向仓库根目录。
2. 仓库默认 `project.config.json` 中 `appid` 为 `touristappid`（游客模式，可直接打开体验与本地调试）。
3. 如需真机预览或自行发布，请在微信开发者工具详情面板中替换为你自己的小程序 AppID（本地覆盖配置会被 `project.private.config.json` 隔离，不建议提交个人 AppID）。

### 2. 运行自动化回归测试

无需安装任何 `npm` 依赖，使用 Node.js（>= 18）即可在根目录直接运行全套测试：

```bash
node tests/view3d.cjs
node tests/diff-cell-selection.cjs
node tests/diff-regression.cjs
```

当前内置 **52 组自动化回归用例**：
- `tests/view3d.cjs`（39 组）：Earcut 剖分、3D 网格构建与三角面硬上限、轨道相机、Three.js 场景集成、工艺模板/跨 Cell 持久化、JSON/CSV 规则导入导出、存储读写故障保护与重试状态机。
- `tests/diff-cell-selection.cjs`（8 组）：A/B 对比入口替换、手选/自动单元匹配隔离、缺失同名降级标记与跨名主动对比。
- `tests/diff-regression.cjs`（5 组）：4899 块网格孔洞复现、等价版图零误报、重叠预算截断提示、1/2/3 nm 边界容差对照与 `STRANS`/引用完整性校验。

---

## 3D 工艺规则文件格式示例

在 3D 视图「层叠」抽屉中，可通过微信聊天导入 `.json` 或 `.csv` 工艺规则（单文件上限 512 KB，单位均为 `µm`）：

### JSON 示例

```json
{
  "name": "SOI_220nm_PDK",
  "substrate": {
    "name": "SiO2 BOX",
    "thicknessUm": 2.0,
    "color": "#60a5fa",
    "opacity": 0.28
  },
  "layers": [
    { "key": "1/0", "name": "Si Slab", "z0Um": 0.0, "thicknessUm": 0.09, "opacity": 0.86 },
    { "key": "2/0", "name": "Si Waveguide", "z0Um": 0.0, "thicknessUm": 0.22, "opacity": 0.96 },
    { "key": "10/0", "name": "TiN Heater", "z0Um": 1.0, "thicknessUm": 0.14, "opacity": 0.95 },
    { "key": "20/0", "name": "Metal M1", "z0Um": 1.5, "thicknessUm": 0.45, "opacity": 0.96 }
  ]
}
```

### CSV 示例

```csv
key,name,z0_um,thickness_um,opacity
1/0,Si Slab,0.0,0.09,0.86
2/0,Si Waveguide,0.0,0.22,0.96
10/0,TiN Heater,1.0,0.14,0.95
20/0,Metal M1,1.5,0.45,0.96
```

---

## 项目结构

```text
.
├── app.js / app.json / app.wxss         # 小程序入口与分包配置
├── pages/
│   ├── index/                           # 首页：最近文件、聊天导入、进入对比/3D
│   ├── viewer/                          # 2D 版图查看、测距、标注、DRC、横屏与截图
│   └── diff/                            # A/B 版本差异对比页
├── utils/
│   ├── gds.js                           # 流式 GDSII 解析器与层次展平
│   ├── renderer.js / svg.js             # Canvas 2D / SVG 渲染与空间网格索引
│   ├── diff.js / diff-renderer.js       # 几何差异比对引擎与对比渲染
│   ├── drc.js                           # 轻量化异步 DRC 引擎
│   ├── layers.js / store.js             # 层配色与本地文件管理
│   ├── annot-draw.js / orientation.js   # 标注绘制与横竖屏适配
│   └── version.js / changelog.js        # 版本号与更新日志展示
├── subpackages/view3d/                  # 独立 3D 视图分包（按需加载）
│   ├── lib/                             # threejs-miniprogram 与 MIT 许可
│   ├── pages/view3d/                    # 3D 交互页面与工艺层叠抽屉
│   └── utils/                           # earcut、网格挤出、轨道相机、工艺层叠与规则解析
├── tests/                               # Node.js 零依赖自动化回归套件
├── LICENSE                              # MIT 开源许可证
├── THIRD_PARTY_NOTICES.md               # 第三方开源组件与算法致谢
└── CONTRIBUTING.md                      # 贡献指南
```

---

## 开源协议与致谢

- 本项目基于 [MIT License](LICENSE) 开源。
- 第三方开源组件与算法许可归属详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
