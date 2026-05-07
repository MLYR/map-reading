# Image Prompt Extractor

一个基于 **Tauri + React + TypeScript** 的桌面工具，用于从图片中提取并生成可直接使用的 AI 绘图提示词（中英双语）。

## 功能特性

- 图片输入方式：
  - 本地上传
  - 拖拽上传
  - 剪贴板粘贴（`Ctrl + V`）
- 自动生成提示词结果：
  - 中文结构化字段
  - 英文结构化字段
  - 英文自然语言 Prompt
  - 中文说明
- 一键复制结果
- 本地保存 API 配置（Base URL / API Key / Model）
- 兼容 OpenAI 风格网关：
  - 自动尝试 `responses` 与 `chat/completions`
  - 自动尝试 `baseUrl` 与 `baseUrl/v1`

---

## 技术栈

- 前端：React 19 + TypeScript + Vite
- 桌面容器：Tauri v2（Rust）
- HTTP：`reqwest`（Rust 侧）

---

## 开发环境要求

- Node.js 18+
- Rust（stable）
- Windows 打包需要：
  - Visual Studio Build Tools（含 C++ 工具链）
  - （可选）WiX Toolset（用于 MSI 打包）

---

## 本地运行

### 1) 安装依赖

```bash
npm install
```

### 2) 启动前端开发服务（浏览器模式）

```bash
npm run dev
```

### 3) 启动 Tauri 桌面开发模式

```bash
npm run tauri dev
```

---

## 配置说明

应用内需配置三项：

- `Base URL`
- `API Key`
- `Model`

### 常见配置示例

#### OpenAI 官方

- Base URL: `https://api.openai.com/v1`
- Model: `gpt-4.1-mini`（或你账号可用模型）

#### 第三方 OpenAI 兼容网关（示例）

- Base URL: `https://code.hahacode.top` 或 `https://code.hahacode.top/v1`
- Model: 以网关实际支持为准（建议先通过网关模型列表确认）

> 注意：不同网关支持的接口与模型可能不同。若某网关只支持 `chat/completions`，请确保模型和请求格式与网关文档一致。

---

## 构建与打包

### 前端构建

```bash
npm run build
```

### Tauri 打包

```bash
npm run tauri build
```

产物默认位于：

`src-tauri/target/release/bundle/`

常见包括：

- `.exe`
- `.msi`（若 MSI 依赖环境完整）
- `nsis` 安装包（按配置环境生成）

---

## GitHub Release 发布流程（推荐）

1. 更新版本号：
   - `src-tauri/tauri.conf.json` -> `version`
   - `src-tauri/Cargo.toml` -> `version`
2. 构建产物：
   - `npm run tauri build`
3. 提交并打 Tag：

```bash
git add .
git commit -m "release: v0.1.0"
git tag v0.1.0
git push origin main
git push origin v0.1.0
```

4. 在 GitHub 仓库 `Releases` 页面创建新 Release，上传 `bundle` 目录产物。

---

## 常见问题排查

### 1) 连接测试失败，返回 HTML 页面

通常是 Base URL 指向了网关首页而不是 API 路由。  
请检查 Base URL，通常需要包含 `/v1`，例如：

- `https://xxx.com/v1`

### 2) 某网关在 A 客户端可用，在本项目不可用

常见原因：

- 客户端使用了不同接口（`responses` vs `chat/completions`）
- 模型名不一致（网关未开放该模型）
- 请求字段不一致（`input` vs `messages`）

### 3) `git push` 连不上 GitHub

如果浏览器能访问而终端不行，通常是终端未走代理。  
请检查 Git 代理配置与本机代理端口是否一致。

---

## 安全建议

- 不要在 README、代码、截图中提交真实 `API Key`
- 一旦泄露，立即在网关后台撤销并重建新 Key

---

## License

可按你的需要补充（MIT / Apache-2.0 / Proprietary）。

