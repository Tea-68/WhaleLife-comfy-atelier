# WhaleLife Comfy 工坊

`comfy-atelier` 是一个**自带 ComfyUI 桥**的 WhaleLife 开源插件。它不依赖任何第三方 npm 包：导入 ComfyUI 的 API 工作流后，可以为每份工作流填写用途、触发词和专属 `SKILL.md`，让 WhaleLife 的 Agent 按用户意图选择配方、写提示词、修改已授权的常用参数，并生成图片或视频。

> 版本：`0.1.12` · 协议：MIT · 运行环境：WhaleLife 自带的 Node.js 24+。

## 功能

- **独立 ComfyUI REST 桥**：`/system_stats`、`/prompt`、`/history`、`/view`、`/object_info`，不调用画室代码或数据。
- **API 格式工作流库**：持久保存原始 JSON，每个工作流独立配置名称、用途、类型、触发词、启用状态。
- **工作流专属技能包**：每份工作流可选导入 `SKILL.md` 与文本参考文件；没有技能包也可正常出图。有技能包时，Agent 必须读完当前技能并带回 `skillToken` 才能生成。
- **关键词到工作流的当轮提醒**：通过 WhaleLife `ctx.sessions.registerContextProvider` 在用户提到触发词时提示 Agent 查阅对应工作流的技能。
- **安全的常用参数改写**：提示词、负面词、步数、CFG、降噪、种子、采样器、调度器、宽高、画幅比例、百万像素、批量、视频帧数；每类参数按工作流单独开关，不支持的参数会明确拒绝而不是静默忽略。
- **独立资产库**：只归档本插件提交并成功下载的最终输出，不读取画室或 ComfyUI 手动画的图。控制台内直接预览图片、播放视频/音频、下载或删除插件副本。
- **本地自动启停**：自动模式优先用根目录 `.venv` 的 `pythonw.exe` 启动后端（Windows 不弹黑色控制台窗口）；识别 ComfyUI Desktop 布局时自动带入它生成的共享模型路径、输入输出目录和实例参数，无需手动操作 Electron 窗口。也支持显式启动程序或接管已运行的实例。只关闭经身份核验的托管进程；1–60 分钟闲置关闭，任务进行中保护。
- **可选图库 / QQ 交付**：WhaleLife 的 `gallery` 插件在运行时，生成的图片会通过公开的 `offerMedia → gallery_collect` 自动收藏进官方图库，并在工具回执中给出 `galleryIds` 与直接发送提示，让 Agent 用 `qq_send_gallery` 发到聊天；没装图库或视频输出会如实说明只在 Comfy 工坊资产库，不假装已发送。
- **给模型的最小回执**：v0.1.7 起生成/查任务成功只向 Agent 返回状态、任务号、资产数量及发图必需的图库句柄/指令；种子、尺寸、提示词、负向词、采样参数、文件名、耗时、警告等只留在本地完整记录和控制台。回执内置严格的用户回复规则：发图后最多一句极短确认，不转述任何技术明细。最终是否完全静默仍由 WhaleLife 的模型回复决定。
- **静默启动预检与非静默回退（v0.1.8）**：设置页可一键只读检测本机是否具备 `pythonw.exe` 静默后端条件，结果逐项显示平台、本机地址、根目录、main.py、python.exe、pythonw.exe、Desktop 映射，并给一句可操作的静默化提示。检测不支持时提供真实可保存的非静默启动方式：`python-console` 用 `python.exe` 显示控制台，或 `executable` 打开指定启动程序；不改配置、不启停进程。
- **Obsidian Glass 深色界面与全字段说明（v0.1.9）**：重做整个插件控制台的深色视觉、卡片层级、表单、响应式布局和交互反馈；设置页、导入区、资产筛选、编辑弹窗的每个输入控件下方都有一句说明，交代填写内容、作用和范围/推荐值。详细字段速查纳入发行手册。
- **社区发行卫生（v0.1.10）**：界面与文档路径示例改用通用占位，不嵌入构建机目录；发行副本与安装包不进入版本库；自动检查在实测的 Windows 环境运行。功能与数据格式沿用 v0.1.9。
- **节点识别与手动 ComfyUI 防误关（v0.1.11）**：分析器能安全识别标准空白提示词占位、数字原语直连的 steps/CFG/种子，以及 `SamplerCustomAdvanced → BasicGuider → MiniMaxH3Unified.prompt → CR Text` 与标准辅助节点（RandomNoise/KSamplerSelect/BasicScheduler）。闲置关闭只处理插件自己启动的进程，永不关闭手动启动或外部已有实例；到期前还会检查 ComfyUI 自身队列，有手动任务就重新计时，查询不明则跳过自动停止。
- **任务完成主动唤醒原会话（v0.1.12）**：后台轮询到任务成功/失败后，通过 WhaleLife `ctx.sessions.enqueueTransient` 只在原聊天会话排入一条临时内部完成事件，让 Agent 立即取图并交付，不再依赖她恰好在完成时轮询。持久化去重、原轮次已确认则取消排队、最多两次尝试；仅提醒交付，不重画、不直接调用 QQ，也不包含提示词正文。
- **外部 ComfyUI**：HTTP/HTTPS + 可选 Bearer API Key；远程模式永不尝试启停远端进程。
- **纯内置前端**：无 CDN、无遥测、无自动更新、无运行时依赖安装。

## 文档

- [详细使用手册](docs/使用手册.md)
- [安全自查与残余风险](docs/安全自查.md)
- [贡献与开发](CONTRIBUTING.md)
- [变更记录](CHANGELOG.md) · [安全策略](SECURITY.md)

## 快速安装（不会自动执行）

把本仓库目录放到 WhaleLife 的插件目录，并命名为 `comfy-atelier`：

```text
<WhaleLife>/plugins/comfy-atelier/
  plugin.yaml
  index.ts
  src/
  web/
  ...
```

重启 WhaleLife，在控制台插件列表启用「Comfy 工坊」。**不要**把 `data/`、`tests/`、`scripts/`、`docs/` 当作运行必需；运行时只需要 `plugin.yaml`、`index.ts`、`src/`、`web/`。详细步骤与 ComfyUI Desktop 配置见使用手册。

## 给 Agent 的工具

| 工具 | 作用 | 危险级别 |
|---|---|---|
| `atelier_catalog` | 列出工作流、触发词、技能包和参数开关 | safe |
| `atelier_read_workflow_skill` | 读取用途、内置参数指南、专属技能；返回 `skillToken` | safe |
| `atelier_generate` | 应用提示词/已开启参数，提交生成并等待/返回资产 | ask |
| `atelier_task_status` | 查询任务、继续等待、自动归档输出 | safe |
| `atelier_runtime_status` | 查看连接、归属、倒计时、活动任务 | safe |
| `atelier_assets` | 浏览本插件资产记录 | safe |

工具的 `danger: "ask"` 走 WhaleLife 的权限体系；实际渠道/人格需要 `full` 或能完成审批才能生成。插件自身不会绕过宿主审批。

## 开发与验证

只需要 Node.js 24+，无第三方依赖：

```sh
npm run check    # 对全部 TS/JS/MJS 做语法检查
npm test         # node --test：单元测试 + 本地 mock ComfyUI 集成测试
npm run verify   # 两者合并
npm run package  # 在 dist/ 生成干净的插件目录
```

测试覆盖：API 工作流验证、真实风格的多阶段工作流参数分析、链接文本原语、画幅选择器自然语言映射、参数开关与范围、技能令牌/路径穿越/大小限制、ComfyUI HTTP 与鉴权/mock 输出下载、资产幂等归档、后台完成、关键词边界、进程托管与 PID 身份核验、模拟 WhaleLife 契约加载。

## 当前边界

- 只导入 **API 格式**，不转换画布格式；不下载/安装模型或自定义节点。
- 不提供参考图上传、img2img、蒙版、ControlNet 编辑界面；工作流若依赖 ComfyUI 本机 `input/` 文件，需要用户自己在 ComfyUI 准备。
- 只修改分析器确认的标准通用节点输入；任意自定义节点内部参数不自动乱改。
- 当前版本 **不向 QQ/图库自动推送资产**，图片/视频保存在插件资产库并通过 WhaleLife 控制台查看/下载。
- 不运行云端专有任务 API（如只提供自有 SDK/异步任务协议的托管平台）；远端须暴露 ComfyUI 兼容 HTTP 接口。
- 托管 Python 后端的真实启动/停止已在 ComfyUI Desktop `v1.3.0`（ComfyUI `0.49.3`）上验证，共享模型可见、停止后进程清零；v0.1.5 实测 `pythonw.exe` 无可见控制台窗口，并已用真实生成的 4 张图跑通可选图库收藏与 `qq_send_gallery` 工具调用。v0.1.6 进一步修复了后台闲置计时器与新启动之间的排队竞态。其它 Desktop 版本的目录/启动参数可能不同；接管已运行的 Desktop 并关闭窗口的策略主要由策略测试覆盖，详见[安全自查](docs/安全自查.md)。

## 许可

[MIT](LICENSE)。本仓库为独立原创实现，不包含画室或 DSH 的源代码。
