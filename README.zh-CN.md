<div align="center">

# walnut-edge-cms-community

**专为 Cloudflare Workers、D1 与 R2 打造的轻量级边缘原生 CMS。**

[English](./README.md) · [简体中文](./README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-v0.9.0--beta.4-orange.svg)](https://github.com/Meirgoo/walnut-edge-cms-community/releases)
[![Runtime](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1%20%2B%20R2-F38020.svg)](https://workers.cloudflare.com/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](#开源协议)

[项目官网](https://walnut.meirgoo.com) · [在线演示](https://walnut-demo.meirgoo.com) · [反馈问题](https://github.com/Meirgoo/walnut-edge-cms-community/issues)

</div>

> **Beta 提示 (`v0.9.0-beta.4`)**：Walnut Edge CMS 社区版当前处于公测阶段。核心引擎、多站点架构与官方 `Univers` 主题已在线上稳定运行，部分文档与交互细节仍在持续打磨中，欢迎试用并提交 Issue 反馈。
>
> **升级提示（`beta.3` / `beta.4` → 当前 `0.9.4`）**：`beta.3` 及早期 `beta.4` 存量实例可通过 `node deploy.mjs` 选择**增量升级**模式原地迁移（由 `deploy.mjs` 自动对表结构与索引执行幂等补齐，如 `articles.maturity -> progress`，并同步种子数据；仓库同时提供 `scripts/upgrade-beta4-to-current.sql` 作为手动 SQL 备用方案）；`beta.2` 及更早版本仍需先导出数据，纯净重装后再导入。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./repo_static/preview_dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./repo_static/preview.png">
  <img alt="Walnut Edge CMS 预览" src="./repo_static/preview.png">
</picture>

---

## 什么是 Walnut Edge CMS

`walnut-edge-cms-community` 是一个部署在 Cloudflare Workers 上的边缘建站工具，深度贴合 Cloudflare 边缘生态，具备以下特点：

- **边缘原生、零 VPS 维护**：直接跑在 Cloudflare Workers + D1 + R2，低内存与毫秒级响应，免费额度即可轻松托管。
- **多形态内容管理**：原生支持长文（Markdown / 双链 / 多语种）、轻量化微内容流，以及自定义结构化数据集（项目、书单、导航等）。
- **主题与数据解耦**：支持 ZIP / Git 一键导入换皮，切换主题不丢内容；内置 AI 契约，可直接配合外部 AI 生成主题与页面。
- **多站点与零信任安全**：单实例无限制托管多站点，支持按需启用 Cloudflare Access 零信任守卫。

---

## 快速开始

### 前置条件

- 拥有一个 [Cloudflare](https://dash.cloudflare.com/) 账号（已开通 Workers、D1 与 R2）
- 本地安装 Node.js `>= 20`
- Cloudflare Zero Trust Access *（可选；仅 `cfa` 安全强化版需要，免费档自带 50 个活跃用户席位）*
- Analytics Engine *（可选；部署时可直接跳过）*

### 第一步：配置 Cloudflare Access *（仅 `cfa` 安全强化版需要；标准版可直接跳过）*

> 默认社区标准发行包 `walnut-edge-cms-community-v0.9.0.beta.4.tar.gz` 已内置开箱即用的一次性初始化密码流程，可直接跳至第二步部署；如需额外开启 Cloudflare Zero Trust 守卫（保护 `/admin/setup`、`/admin/auth/cf-access` 与 `/admin/root/*`），请在 [Releases](https://github.com/Meirgoo/walnut-edge-cms-community/releases) 下载 **`cfa`** 版本（`walnut-edge-cms-community-cfa-v0.9.0.beta.4.tar.gz`）并先完成以下配置。

1. 进入 **Cloudflare Zero Trust → 访问控制（Access controls）→ 应用程序（Applications）→ 添加应用程序（Add an application）→ 自托管（Self-hosted）**。
2. 填写应用名称，在 **Public Hostname** 填入你的站点域名，并**仅保护**以下 3 个精确 **Path（路径）**（严禁直接封锁 `/admin/*`，否则会锁死 `/admin/login` 密码登录与触发后台 AJAX 跨域异常）：
   - `/admin/setup`
   - `/admin/auth/cf-access`
   - `/admin/root/*`
3. 在 **Policies（策略）** 中新建一条策略，将 **Action** 设为 **Allow** *（不要选 Bypass）*，在 Include 规则中填入你的邮箱，完成并**保存应用**。
4. 获取 **AUD（`CF_ACCESS_AUD`）**：应用保存后会自动生成 AUD。进入该应用的 **配置（Configure）→ 其他设置（Additional settings）**，在页面底部复制完整的 **Application Audience (AUD) Tag**。
5. 记录你的 **Team Name（`CF_ACCESS_TEAM_NAME`）**：在 Zero Trust 左侧 **设置（Settings）→ 自定义页面（Custom Pages）** 查看团队域名（`<前缀>.cloudflareaccess.com`），只填前缀即可（如 `myteam`）。

### 第二步：使用发行包部署或源码本地启动

#### 方式一：使用发行包一键部署（推荐）

前往 [Releases](https://github.com/Meirgoo/walnut-edge-cms-community/releases) 下载并解压 `walnut-edge-cms-community-v0.9.0.beta.4.tar.gz`（如需 Cloudflare Zero Trust Access 则下载 `walnut-edge-cms-community-cfa-v0.9.0.beta.4.tar.gz`），在根目录运行零依赖交互式部署向导：

```bash
node deploy.mjs          # 自动识别系统语言 (zh / en)
node deploy.mjs --lang=zh
```

向导支持**纯净安装**与**增量升级**两种模式（`beta.3` / 早期 `beta.4` 升级会自动对齐至 `0.9.4` 结构），会自动完成登录检查、D1/R2 资源创建或复用、已有密钥保留、增量数据库迁移与主题静态资产同步。*（注：`beta.2` 及更早版本仍需导出数据后执行纯净安装并重新导入。）*

#### 方式二：从源码启动本地开发

```bash
git clone [https://github.com/Meirgoo/walnut-edge-cms-community.git](https://github.com/Meirgoo/walnut-edge-cms-community.git)
cd walnut-edge-cms-community
npm install

# 将官方 Univers 主题静态资产同步至本地 R2
node scripts/sync-theme-assets.mjs --local

# 启动本地开发服务
npm run dev
```

> 暂未验证从源码直接部署至远程 Cloudflare 的流程，生产环境请优先使用方式一中的发行包完成部署。

### 第三步：完成初始化并开始定制

访问 `https://你的域名/admin/setup`（标准版输入部署向导打印的一次性初始化密码；`cfa` 安全强化版需先通过 Cloudflare Access 验证）完成管理员创建与默认域名认领。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
