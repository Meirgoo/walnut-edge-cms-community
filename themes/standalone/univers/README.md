# Univers Standalone Theme Workspace

本目录是从 Walnut Edge CMS 预置主题 [themes/univers/](../../univers/) 完整抽离出的**独立主题源码工程**（原预置主题与数据库种子 `0003_seed_univers_theme.sql` 保持原样未改动），可直接作为构建 **Univers Pro** 的起点，并兼容 Walnut Edge CMS 后台 ZIP 分块导入与 Git 仓库导入规范。

## 目录结构

- `manifest.json`：主题主清单（元信息、组件 `ui_schema` / `default_props`、Markdown 容器 `md_components`、多语言字典 `locales`、页面蓝图索引、样式与脚本定义）。
- `tokens.json`：主题设计变量与明暗配色开关。
- `templates/layout.html`：站点全页 HTML 外壳。
- `templates/*.json`：7 套积木拼装模板蓝图（编辑后运行打包脚本会自动回写同步至 `manifest.json`）。
- `components/*.html`：全部 20 个组件拆分为独立可编辑 `.html` 文件（无 JSON 转义字符）。
- `schemas/*.json`：数据集模型定义（`projects.json`、`links.json`）。
- `assets/`：主题静态资产（CSS / JS / 预览图与 SVG）。
- `../../../scripts/pack-theme.mjs`：零依赖 ZIP 打包脚本。

## 构建 Univers Pro 的常用步骤

1. **修改主题标识与样式命名空间**（避免覆盖社区默认 `univers`）：
   - 更新 `manifest.json` 中的 `id`、`slug`（如 `univers-pro`）、`name` 与 `version`；
   - 按需扩展 `assets/css/style.css`、`assets/js/main.js`、`components/*.html`、`templates/*.json` 与 `schemas/*.json`。
2. **打包为可导入 `.zip`**：
   ```bash
   node ../../../scripts/pack-theme.mjs --theme-dir=.
   ```
   在 Walnut 主仓库内运行时，默认直接输出到根目录 `release/<slug>.zip`（整个 `release/` 已加入 `.gitignore` 不会上传 Git）；若将 `themes/standalone/univers/` 独立迁出主仓库使用，可传入 `--out=dist` 输出到 `dist/<slug>.zip`。追加 `--inline` 参数还会同步输出单文件 `<out>/<slug>.manifest.json`。
3. **支持直接作为 Git 主题仓库导入**：
   将本目录内容推送到独立 Git 仓库后，亦可直接在 Walnut 后台通过仓库地址导入与同步更新。
