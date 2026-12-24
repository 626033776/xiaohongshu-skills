"""评论操作，对应 Go xiaohongshu/comment_feed.go。"""

from __future__ import annotations

import json
import logging
import re

from .cdp import Page
from .feed_detail import _check_end_container, _check_page_accessible, _get_comment_count
from .human import sleep_random
from .selectors import (
    COMMENT_INPUT_FIELD,
    COMMENT_INPUT_TRIGGER,
    COMMENT_SUBMIT_BUTTON,
    PARENT_COMMENT,
    REPLY_BUTTON,
)
from .submit import submit
from .urls import make_feed_detail_url

logger = logging.getLogger(__name__)


def post_comment(page: Page, feed_id: str, xsec_token: str, content: str) -> str:
    """发表评论到 Feed。

    Args:
        page: CDP 页面对象。
        feed_id: Feed ID。
        xsec_token: xsec_token。
        content: 评论内容。

    Raises:
        RuntimeError: 评论失败。
    """
    url = make_feed_detail_url(feed_id, xsec_token)
    logger.info("打开 feed 详情页: %s", feed_id)

    page.navigate(url)
    page.wait_for_load()
    page.wait_dom_stable()
    sleep_random(800, 1500)

    _check_page_accessible(page)

    # 点击评论输入触发区域
    if not page.has_element(COMMENT_INPUT_TRIGGER):
        raise RuntimeError("未找到评论输入框，该帖子可能不支持评论或网页端不可访问")

    page.click_element(COMMENT_INPUT_TRIGGER)
    sleep_random(400, 800)

    # 输入评论内容（CDP 逐字输入）
    page.wait_for_element(COMMENT_INPUT_FIELD, timeout=5)
    page.input_content_editable(COMMENT_INPUT_FIELD, content)
    sleep_random(600, 1200)

    return submit(page, "comment", selector=COMMENT_SUBMIT_BUTTON, feed=feed_id)


def reply_comment(
    page: Page,
    feed_id: str,
    xsec_token: str,
    content: str,
    comment_id: str = "",
    user_id: str = "",
) -> str:
    """回复指定评论。

    通过 comment_id 或 user_id 定位评论，然后回复。

    Args:
        page: CDP 页面对象。
        feed_id: Feed ID。
        xsec_token: xsec_token。
        content: 回复内容。
        comment_id: 评论 ID（优先使用）。
        user_id: 用户 ID（备选）。

    Raises:
        RuntimeError: 回复失败。
    """
    if not comment_id and not user_id:
        raise ValueError("comment_id 和 user_id 至少提供一个")

    url = make_feed_detail_url(feed_id, xsec_token)
    logger.info("打开 feed 详情页进行回复: %s", feed_id)

    page.navigate(url)
    page.wait_for_load()
    page.wait_dom_stable()
    sleep_random(800, 1500)

    _check_page_accessible(page)
    sleep_random(1500, 2500)

    target = _find_and_scroll_to_comment(page, comment_id, user_id)
    selector = f"#comment-{target} {REPLY_BUTTON}"
    if page.get_elements_count(selector) != 1:
        raise RuntimeError("无法唯一确定回复按钮，请提供明确评论 ID")
    page.click_element(selector)
    sleep_random(800, 1500)

    # 输入回复内容（CDP 逐字输入）
    page.wait_for_element(COMMENT_INPUT_FIELD, timeout=5)
    page.input_content_editable(COMMENT_INPUT_FIELD, content)
    sleep_random(600, 1200)

    return submit(page, "comment", selector=COMMENT_SUBMIT_BUTTON, feed=feed_id)


def _find_and_scroll_to_comment(
    page: Page, comment_id: str, user_id: str, max_attempts: int = 30
) -> str:
    """使用明确 ID。仅在已加载列表可唯一定位用户时允许按用户回复。"""
    if not re.fullmatch(r"[A-Za-z0-9_-]+", comment_id or user_id):
        raise ValueError("无效评论或用户 ID")
    page.scroll_element_into_view(".comments-container")
    for _ in range(max_attempts):
        if comment_id and page.has_element(f"#comment-{comment_id}"):
            page.scroll_element_into_view(f"#comment-{comment_id}")
            return comment_id
        if not comment_id:
            ids = page.evaluate(
                "Array.from(new Set(Array.from(document.querySelectorAll('[data-user-id]'))"
                ".filter(el => el.dataset.userId === " + json.dumps(user_id) + ")"
                ".map(el => el.closest('[id^=comment-]')?.id.slice(8)).filter(Boolean)))"
            )
            if not isinstance(ids, list) or len(ids) > 1:
                raise RuntimeError("用户评论无法唯一定位，请指定 --comment-id")
            if len(ids) == 1 and re.fullmatch(r"[A-Za-z0-9_-]+", ids[0]):
                page.scroll_element_into_view(f"#comment-{ids[0]}")
                return ids[0]
        if _check_end_container(page):
            break
        count = _get_comment_count(page)
        if count:
            page.scroll_nth_element_into_view(PARENT_COMMENT, count - 1)
        page.evaluate("window.scrollBy(0, window.innerHeight * 0.8)")
        sleep_random(400, 800)
    raise RuntimeError("未找到目标评论，未提交")
