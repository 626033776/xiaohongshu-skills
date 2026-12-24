---
name: xhs-auth
description: |
  小红书认证管理技能。检查登录状态、登录（二维码或手机号）、退出登录。
  当用户要求登录小红书、检查登录状态、退出登录时触发。
metadata:
  version: "2.1.0"
  openclaw:
    requires:
      bins:
        - python3
        - uv
    emoji: "\U0001F510"
    os:
      - darwin
      - linux
      - windows
---

# 认证

在项目根目录运行 `uv run python scripts/cli.py check-login`。仅检查状态，返回 `logged_in`。未知状态请检查页面，不能当作未登录。首次连接按 [安装说明](../../README.md) 在本机配对。

- 用户要求登录时，优先由其在小红书页面扫码。运行 `login` 等待最多 120 秒，或执行 `get-qrcode` 在浏览器显示后使用 `wait-login`。二维码留在原网页。
- 短信登录请用户在浏览器或本机交互终端操作，不向聊天索取短信验证码。发送前确认手机和登录目的，受限时停止。
- 仅明确退出时运行 `delete-cookies`，该命令通过页面菜单退出。切换账号后核对目标，原发布预览失效。
