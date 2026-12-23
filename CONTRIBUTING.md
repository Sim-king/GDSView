# 参与贡献（Contributing）

感谢对 **GDSView** 的关注与贡献！欢迎提交 Issue 报告问题、提出工程/科研需求，或通过 Pull Request 参与改进。

## 开发环境

- **Node.js**：>= 18（用于运行本地自动化回归测试，无需安装额外 npm 依赖）
- **微信开发者工具**：用于真机预览、WebGL 3D 渲染与手势交互调试

## 本地开发与验证

1. Fork 本仓库并从 `main` 创建功能或修复分支（如 `feat/xxx`、`fix/xxx`）。
2. 在微信开发者工具中导入项目根目录；默认 `project.config.json` 使用 `touristappid`，如需真机预览，可在开发者工具右侧详情面板临时切换为你自己的 AppID，**提交 PR 时请勿将私人 AppID 或 `project.private.config.json` 提交进仓库**。
3. 提交前务必运行全部三套自动化测试并确保全部通过：

```bash
node tests/view3d.cjs
node tests/diff-cell-selection.cjs
node tests/diff-regression.cjs
```

## 编码与提交规范

- **零后端、纯本地**：GDSView 承诺所有 GDSII 版图与工艺规则文件仅在用户设备本地解析与存储，严禁引入静默上传版图数据的网络请求。
- **微信接口约束**：
  - `wx.showModal` 的 `confirmText` 与 `cancelText` 必须严格不超过 4 个汉字。
  - 若改动涉及新增或删除微信隐私接口（当前仅使用 `wx.chooseMessageFile`、`wx.saveImageToPhotosAlbum`、`wx.setClipboardData`），请在 PR 说明中显式标出。
- **打包体积保护**：如在根目录新增非运行期目录或文档，请同步加入 `project.config.json` 的 `packOptions.ignore`，避免增大主包/分包体积。
- **测试覆盖**：涉及 GDS 解析、差异对比、DRC 或 3D 工艺层叠逻辑的修改，请补充对应的自动化回归用例。

## 许可证

向本项目提交贡献即表示你同意你的代码在 [MIT License](LICENSE) 下发布。
