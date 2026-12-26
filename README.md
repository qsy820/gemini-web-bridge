# Gemini Web Local Bridge (Edge 单站点极简桥接)

零外部依赖（纯 Python 3 标准库 + 纯原生 Edge MV3 插件），把生图（Imagen / Nano Banana）、CG 动画视频（Veo）或 Canvas / Three.js / Blender 动画代码任务，直接派发到你本地 **已经登录的 Edge 浏览器 `gemini.google.com` 标签页**，并将产物（图片 / MP4 视频 / Markdown / 代码文件）自动落盘到 `outputs/<task_id>/`，以 JSON 路径清单回传给 AI 助手或本地脚本。

## 架构特点

```
AI 助手 / bridge_cli.py
        │  HTTP + X-Bridge-Token (仅 127.0.0.1:18923)
        ▼
server/bridge_server.py  (长轮询任务队列 + 产物落盘 + 代码提取)
        │  Long-Poll (毫秒级响应，无盲轮询空转)
        ▼
extension/background.js  (MV3 Service Worker，自动带 Cookie 拉取原图/视频 + chrome.downloads 兜底)
        │  chrome.tabs.sendMessage (异步完成，支持 5 分钟级长耗时 Veo 渲染)
        ▼
extension/content.js     (仅注入 https://gemini.google.com/*，零重启、零重登、不改 Edge 启动参数)
```

- **免重启 Edge、免重登**：不依赖 `--remote-debugging-port`（规避 Edge/Chrome 136+ 默认目录禁止远程调试限制），直接复用现有已登录会话。
- **真正单站点极简权限**：`content_scripts` 仅作用于 `https://gemini.google.com/*`，本地服务仅绑定 `127.0.0.1:18923` 且强制校验 `X-Bridge-Token` 与 `Origin`。
- **多层级媒体落盘保障**：
  - **图片**：自动尝试 `=s0` 原图拉取 → 原始 URL 拉取 → `blob:`/`data:` 读取 → Canvas 兜底 → 原生下载按钮捕获。
  - **视频 / CG 动画**：支持直链 Cookie 拉取、`blob:` 分片上传，遇到 Veo MediaSource (MSE) 流时自动点击原生下载按钮并通过 `chrome.downloads` 摄取完整 MP4 到任务目录。
  - **代码 / CG 脚本**：自动从回复中抽取 Markdown 代码块，独立保存为 `.html` / `.py` / `.js` / `.svg` 等文件。
- **支持参考图上传（图生图 / 首帧生视频）**：CLI 通过 `--attach` 传入本地图片，插件自动粘贴/注入到 Gemini 输入框。

---

## 3 步快速启用

### 第 1 步：启动本地桥接服务（会自动生成并同步本地 Token）

```powershell
cd C:\Users\ZhangBo\.gemini\antigravity\scratch\gemini-web-bridge
.\start_bridge.ps1
# 如需后台静默常驻，可加 -Background
```

### 第 2 步：在 Edge 加载单站点插件（仅需一次）

1. 在你已登录 Gemini 的 Edge 浏览器中打开 `edge://extensions/`
2. 打开左下角 **开发人员模式**
3. 点击 **加载解压缩的扩展**，选择目录：
   `C:\Users\ZhangBo\.gemini\antigravity\scratch\gemini-web-bridge\extension`
4. 打开或切回你已登录的 `https://gemini.google.com/app` 标签页（右下角会出现极小悬浮胶囊 `⚡ Bridge 就绪`）

### 第 3 步：验证连接 & 派发任务

```powershell
# 1. 检查连接状态（看到 worker.online = true 即就绪）
python .\server\bridge_cli.py status

# 2. DOM 体检（查看当前 Gemini 网页版输入框/按钮/工具栏识别情况）
python .\server\bridge_cli.py diagnose

# 3. 派发生图任务（实测最稳路径：停留在 /u/1/app 直接自然语言触发 Nano Banana 3，100% 零手点自动落盘 .webp）
python .\server\bridge_cli.py submit -m chat -p "Generate an image of a minimalist glowing golden origami star, crisp 3D render, no text" --wait

# 3b. 如需打开 /u/1/image 独立生图页（含比例/格式/HD 选择器），可改用 -m image
python .\server\bridge_cli.py submit -m image -p "电影级光影，雨夜霓虹机械黑猫蹲在潮湿石阶上，16:9，无文字" --wait

# 4. 派发图生视频 / CG 动画任务（附带本地首帧参考图）
python .\server\bridge_cli.py submit -m video -a "D:\frames\keyframe01.png" -p "缓慢推进镜头，雨滴与霓虹倒影随风流动，电影级 CG 动画" --timeout 360 --wait

# 5. 生成交互式 HTML5 / Three.js CG 动画（自动抽取代码落盘为 code_01.html）
python .\server\bridge_cli.py submit -m canvas -p "用单文件 HTML + Three.js 写一个赛博星环粒子穿梭 CG 动画" --wait

# 6. 直接抓取当前 Edge Gemini 页面最新回复里已生成好的图片/视频/文本（零额外额度消耗）
python .\server\bridge_cli.py capture

# 7. 展开 + 菜单与“更多工具”子菜单进行 DOM 体检
python .\server\bridge_cli.py diagnose --open-menu
```

### 已实测锁死的中文 Pro 网页版（`/u/1/app`）兼容特性

- **多账号路径保护**：自动记忆并保留 `/u/<n>` 前缀，不会误切回 `/u/0/app`。
- **第三方扩展隔离**：自动跳过 `chatgpt-sidebar`（Sider）等扩展注入的 Shadow DOM，避免误点他人按钮。
- **防 Edge 后台节流**：默认在 `generate` 任务期间自动将 Gemini 标签页设为 Edge 当前激活标签页（不抢其他软件窗口焦点）并禁用休眠，配合后台 `SW_SLEEP` 保活；可在插件弹窗取消勾选。
- **实测工具文案**：`上传和工具` 一级 `<gem-menu>` 含 `制作图片` / `制作视频` / `制作音乐` / `Canvas` / `在 Google 上搜索`；二级 `更多工具` 含 `Deep Research` / `学习辅导` / `个性化智能服务` / `Labs`。
- **图片/视频参考图上传**：自动区分 `accept="image/*,video/*"` 与文档类隐藏 `input[type="file"]`。

---

## 落盘结果目录结构

每次任务完成后，所有产物自动保存在 `outputs/<task_id>/`，CLI 标准输出打印完整 JSON：

```text
outputs/task_20261220_004500_a1b2c3/
├── result.json      # 结构化清单（status、response_text、artifacts[].path、code_files[].path）
├── response.md      # Gemini 完整文本回复
├── image_01.png     # 生成的图片（或 video_01.mp4 视频）
├── code_01.html     # 自动抽取的动画/脚本代码文件（若有）
└── inputs/          # 本次附带的本地参考图副本（若有）
```

AI 助手可直接解析 CLI 输出的 `artifacts[].path` 或 `result.json`，用 `read_file` 读取生成的图片、动画脚本或报告。

---

## 常用参数与排错

- `--continue-chat`：在当前 Gemini 对话中继续追问/微调（默认每次任务开启新对话，避免串上下文）。
- `--tool-label "生成视频"`：手动指定要点击的 Gemini 工具按钮文案。
- `--download-strategy native`：强制通过点击 Gemini 原生下载按钮 + `chrome.downloads` 捕获原件（适合视频或需要官方原图时）。
- **遇到登录过期或人机验证**：插件会立即中止并返回 `AUTH_OR_VERIFICATION_REQUIRED`，不会尝试绕过；请在 Edge 中手动完成登录/验证后重新提交任务。
- **Gemini 网页版改版导致选择器失效**：运行 `python .\server\bridge_cli.py diagnose` 把输出交给 AI 助手，即可秒级更新 `extension/content.js` 选择器。
