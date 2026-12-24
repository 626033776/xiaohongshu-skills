---
name: xhs-publish
description: |
  小红书内容发布技能。支持图文发布、视频发布、长文发布、定时发布、标签、可见性设置。
  当用户要求发布内容到小红书、上传图文、上传视频、发长文时触发。
metadata:
  version: "1.1.0"
  openclaw:
    requires:
      bins:
        - python3
        - uv
    emoji: "\U0001F4DD"
    os:
      - darwin
      - linux
---

# 小红书发布

用户只要文案、标题或本地草稿时不调用发布命令。下面的子命令都在仓库根目录用 `uv run python scripts/cli.py` 运行。按 [入口约定](../../SKILL.md) 确认授权。

1. 展示标题、正文、素材顺序、账号、可见性、原创声明与定时时间。确认允许上传后再填表。图文或视频标题使用 `scripts/title_utils.py` 的计数规则，上限 20，无需凑满。如“你好hello”计 5。改动用户确认的内容后重新展示。
2. 标题和正文分别写入本次任务独有的 UTF-8 文件。使用绝对路径。图文和视频二选一。缺失素材时停止，不要替换、删减或猜测链接。远程图片仅使用用户信任的公开链接。
3. 填写表单会将素材上传到平台。按类型选择一条命令。

```bash
uv run python scripts/cli.py fill-publish --title-file /abs/title.txt --content-file /abs/body.txt --images /abs/one.jpg /abs/two.jpg
uv run python scripts/cli.py fill-publish-video --title-file /abs/title.txt --content-file /abs/body.txt --video /abs/clip.mp4
```

可选参数有 `--tags`、`--visibility`、`--schedule-at`。图文支持 `--original`。定时使用浏览器所在地的墙上时间，提交前核对日期时间。长文使用 `long-article --title-file ... --content-file ...`，由用户选模板后运行 `select-template --name ...`，再执行 `next-step --content-file ...` 填写描述。

4. 保留填表或 next-step 返回的 `preview_id`，在原标签页让用户确认实际预览。不要穿插搜索或登录检查。确认发布后才执行 `click-publish --preview-id PREVIEW_ID`。明确要求保存到平台时改用 `save-draft --preview-id PREVIEW_ID`。取消时停止，不自动保存、关闭或删除。
5. 预览在 15 分钟后失效。改稿、换账号、刷新页面或失效后，请重新生成预览并核对。回执中有本次 `note_id` 或 `draft_id` 才报告相应成功。退出码 3 时说明结果待核实，禁止重发。
