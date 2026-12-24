# xiaohongshu-skills

基于 [autoclaw-cc/xiaohongshu-skills](https://github.com/autoclaw-cc/xiaohongshu-skills) 的独立改进版，沿用 MIT 许可。支持兼容 SKILL.md 的助手和本机 CLI。仅拟稿无需登录。

本版增加本机双向配对、专用标签页、一次性发布预览和提交回执检查。**旧扩展、旧 Bridge 和新版 CLI 不能混用。** 升级前停止旧服务，重新加载本版扩展并关闭旧小红书标签。不要并发运行多个浏览器任务。

## 功能概览

| 技能 | 说明 | 核心能力 |
|------|------|----------|
| **xhs-auth** | 认证管理 | 登录检查、扫码登录、手机验证码登录 |
| **xhs-publish** | 内容发布 | 图文 / 视频 / 长文发布、定时发布、分步预览 |
| **xhs-explore** | 内容发现 | 关键词搜索、笔记详情、用户主页、首页推荐 |
| **xhs-interact** | 社交互动 | 评论、回复、点赞、收藏 |
| **xhs-content-ops** | 复合运营 | 竞品分析、热点追踪、批量互动、内容创作 |

支持**连贯操作** — 你可以用自然语言下达复合指令，Agent 会自动串联多个技能完成任务。例如：

> "搜索刺客信条最火的图文帖子，收藏它，然后告诉我讲了什么"

Agent 会自动执行：搜索 → 筛选图文 → 按点赞排序 → 收藏 → 获取详情 → 总结内容。

## 安装

### 前置条件

- Python >= 3.11
- [uv](https://docs.astral.sh/uv/) 包管理器
- Google Chrome 浏览器

### 第一步：安装项目

**方法一：下载 ZIP（推荐）**

1. 在 GitHub 仓库页面点击 **Code → Download ZIP**，下载并解压到你的 Agent skills 目录：

```
# OpenClaw 示例
<openclaw-project>/skills/xiaohongshu-skills/

# Claude Code 示例
<your-project>/.claude/skills/xiaohongshu-skills/
```

也可以通过本仓库的 Code 菜单复制地址后克隆。在项目根目录执行 `uv sync --locked` 安装依赖。

### 第二步：安装浏览器扩展

扩展让 AI 能够在你的浏览器中以你的身份操作小红书，使用的是你真实的登录状态和账号信息。

1. 打开 Chrome，地址栏输入 `chrome://extensions/`
2. 右上角开启**开发者模式**
3. 点击**加载已解压的扩展程序**，选择本项目的 `extension/` 目录
4. 确认扩展 **XHS Bridge** 已启用

### 第三步 · 本机配对

1. 打开扩展弹窗的「本机配对」，复制扩展 ID。在自己的交互式终端里运行以下命令，将 EXTENSION_ID 替换为该 ID。

```bash
uv run python scripts/cli.py pair --extension-id EXTENSION_ID
```

2. 将终端输出的 64 位密钥粘贴到扩展弹窗，点击「保存配对」。不要把密钥发到聊天、日志或仓库。配对信息保存在本机用户目录的 `.xhs/bridge.json` 和 Chrome 扩展本地存储。重新配对会使旧密钥失效。
3. 运行 `uv run python scripts/cli.py check-login`。CLI 会自动启动本机服务，扩展连接 localhost 的 9333 端口。未登录时在浏览器页面扫码。二维码不会被导出或交给解码网站。
4. 扩展可在小红书页面执行脚本、上传选定文件并调用调试接口。只给可信的本机软件开放配对配置，建议使用独立浏览器配置。NetLog 默认关闭，启用后保存脱敏统计，关闭会清空。

### 升级注意

分步发布和保存草稿要求携带填表时返回的 `preview_id`。预览只在同一文档内有效，15 分钟后失效。核对账号、可见性、素材、定时和正文后再提交。不要在填表和提交之间执行登录检查或搜索。

仅在平台回执匹配并带有记录 ID 时报告提交成功。无回执、页面跳转过快或接口变化可能导致退出码 3，先在网页核实，切勿自动重试。此版本使用模拟页面及本地通信测试，尚未在真实账号上发帖。

明确同意发布最终稿后才可调用一步发布命令。取消时不主动存草稿。填表已上传媒体，平台可能自动保存编辑进度。

## 使用方式

### 作为 AI Agent 技能使用（推荐）

安装到 skills 目录后，直接用自然语言与 Agent 对话即可。Agent 会根据你的意图自动路由到对应技能。

**认证登录：**
> "登录小红书" / "检查登录状态"

**搜索浏览：**
> "搜索关于露营的笔记" / "查看这条笔记的详情"

**发布内容：**
> "帮我发一条图文笔记，标题是…，配图是…"

**社交互动：**
> "给这条笔记点赞" / "收藏这条帖子" / "评论：写得太好了"

**复合操作：**
> "搜索竞品账号最近的爆款笔记，分析他们的选题方向"

### 作为 CLI 工具使用

除交互式配对外，业务命令输出 JSON。下列命令为独立示例，请按需选择，不要整段执行。

```bash
# 检查登录状态
uv run python scripts/cli.py check-login

# 扫码登录
uv run python scripts/cli.py login

# 搜索笔记
uv run python scripts/cli.py search-feeds --keyword "关键词"

# 带筛选条件
uv run python scripts/cli.py search-feeds \
  --keyword "关键词" \
  --sort-by "最多点赞" \
  --note-type "图文"

# 查看笔记详情
uv run python scripts/cli.py get-feed-detail \
  --feed-id FEED_ID --xsec-token XSEC_TOKEN

# 图文发布（分步：填写 → 预览 → 确认）
uv run python scripts/cli.py fill-publish \
  --title-file /abs/title.txt \
  --content-file /abs/content.txt \
  --images "/abs/path/pic1.jpg" "/abs/path/pic2.jpg"
uv run python scripts/cli.py click-publish --preview-id PREVIEW_ID

# 一步发布图文
uv run python scripts/cli.py publish \
  --title-file /abs/title.txt \
  --content-file /abs/content.txt \
  --images "/abs/path/pic1.jpg" \
  --tags "标签1" "标签2"

# 视频发布
uv run python scripts/cli.py publish-video \
  --title-file /abs/title.txt \
  --content-file /abs/content.txt \
  --video "/abs/path/video.mp4"

# 点赞 / 收藏 / 评论
uv run python scripts/cli.py like-feed --feed-id FEED_ID --xsec-token XSEC_TOKEN
uv run python scripts/cli.py favorite-feed --feed-id FEED_ID --xsec-token XSEC_TOKEN
uv run python scripts/cli.py post-comment --feed-id FEED_ID --xsec-token XSEC_TOKEN --content "评论内容"
```

> 第一次运行时，若 Chrome 未打开，CLI 会自动启动它。

## CLI 命令参考

| 子命令 | 说明 |
|--------|------|
| `check-login` | 仅检查是否已登录 |
| `login` | 在浏览器中扫码并等待登录 |
| `delete-cookies` | 通过网页退出登录 |
| `list-feeds` | 获取首页推荐 Feed |
| `search-feeds` | 关键词搜索笔记（支持排序/类型/时间/范围/位置筛选） |
| `get-feed-detail` | 获取笔记完整内容和评论 |
| `user-profile` | 获取用户主页信息和帖子列表 |
| `post-comment` | 对笔记发表评论 |
| `reply-comment` | 回复指定评论 |
| `like-feed` | 点赞 / 取消点赞 |
| `favorite-feed` | 收藏 / 取消收藏 |
| `publish` | 一步发布图文 |
| `publish-video` | 一步发布视频 |
| `fill-publish` | 填写图文表单（不发布，供预览） |
| `fill-publish-video` | 填写视频表单（不发布，供预览） |
| `click-publish` | 确认发布（点击发布按钮） |
| `save-draft` | 保存为草稿 |
| `long-article` | 长文模式：填写 + 一键排版 |
| `select-template` | 选择长文排版模板 |
| `next-step` | 长文下一步 + 填写描述 |

退出码：`0` 成功 · `1` 未登录 · `2` 错误 · `3` 结果未知

## 开发验证

```bash
uv sync --locked
uv run pytest -q
node --test tests/extension.test.cjs
```

测试使用本机随机端口、临时配对数据及模拟页面，无需小红书账号。Node.js 需 20 以上，仅用于测试。

## License

MIT
