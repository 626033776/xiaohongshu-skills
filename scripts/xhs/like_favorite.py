"""点赞/收藏操作，对应 Go xiaohongshu/like_favorite.go。"""

from __future__ import annotations

import json
import logging
import time

from .cdp import Page
from .errors import NoFeedDetailError
from .selectors import COLLECT_BUTTON, LIKE_BUTTON
from .types import ActionResult
from .urls import make_feed_detail_url

logger = logging.getLogger(__name__)

# 从 __INITIAL_STATE__ 读取互动状态的 JS
_GET_INTERACT_STATE_JS = """
(() => {
    if (window.__INITIAL_STATE__ &&
        window.__INITIAL_STATE__.note &&
        window.__INITIAL_STATE__.note.noteDetailMap) {
        return JSON.stringify(window.__INITIAL_STATE__.note.noteDetailMap);
    }
    return "";
})()
"""


def _get_interact_state(page: Page, feed_id: str) -> tuple[bool | None, bool | None]:
    """读取笔记的点赞/收藏状态。

    Returns:
        (liked, collected)

    Raises:
        NoFeedDetailError: 无法获取状态。
    """
    result = page.evaluate(_GET_INTERACT_STATE_JS)
    if not result:
        raise NoFeedDetailError()

    note_detail_map = json.loads(result)
    detail = note_detail_map.get(feed_id)
    if not detail:
        raise NoFeedDetailError()

    interact = detail.get("note", {}).get("interactInfo", {})
    return interact.get("liked"), interact.get("collected")


def _prepare_page(page: Page, feed_id: str, xsec_token: str) -> None:
    """导航到 feed 详情页。"""
    url = make_feed_detail_url(feed_id, xsec_token)
    page.navigate(url)
    page.wait_for_load()
    page.wait_dom_stable()
    time.sleep(1)


# ========== 点赞 ==========


def like_feed(page: Page, feed_id: str, xsec_token: str) -> ActionResult:
    """点赞笔记（幂等：已点赞则跳过）。"""
    _prepare_page(page, feed_id, xsec_token)
    return _toggle_like(page, feed_id, target_liked=True)


def unlike_feed(page: Page, feed_id: str, xsec_token: str) -> ActionResult:
    """取消点赞（幂等：未点赞则跳过）。"""
    _prepare_page(page, feed_id, xsec_token)
    return _toggle_like(page, feed_id, target_liked=False)


def _toggle_like(page: Page, feed_id: str, target_liked: bool) -> ActionResult:
    """执行点赞/取消点赞操作。"""
    return _toggle(page, feed_id, target_liked, 0, LIKE_BUTTON, "点赞")


# ========== 收藏 ==========


def favorite_feed(page: Page, feed_id: str, xsec_token: str) -> ActionResult:
    """收藏笔记（幂等：已收藏则跳过）。"""
    _prepare_page(page, feed_id, xsec_token)
    return _toggle_favorite(page, feed_id, target_collected=True)


def unfavorite_feed(page: Page, feed_id: str, xsec_token: str) -> ActionResult:
    """取消收藏（幂等：未收藏则跳过）。"""
    _prepare_page(page, feed_id, xsec_token)
    return _toggle_favorite(page, feed_id, target_collected=False)


def _toggle_favorite(page: Page, feed_id: str, target_collected: bool) -> ActionResult:
    return _toggle(page, feed_id, target_collected, 1, COLLECT_BUTTON, "收藏")


def _toggle(
    page: Page, feed_id: str, target: bool, index: int, selector: str, label: str
) -> ActionResult:
    from .errors import OutcomeUnknown

    action = label if target else "取消" + label

    def read() -> bool | None:
        try:
            value = _get_interact_state(page, feed_id)[index]
            return value if isinstance(value, bool) else None
        except NoFeedDetailError:
            return None

    current = read()
    if current is None:
        return ActionResult(feed_id, False, "无法确定原始状态，未点击")
    if current == target:
        return ActionResult(feed_id, True, f"已{action}，无需操作")
    page.wait_for_element(selector, timeout=5)
    try:
        page.click_element(selector)
        for _ in range(12):
            time.sleep(0.4)
            if read() == target:
                return ActionResult(feed_id, True, f"{action}成功")
    except Exception as exc:
        raise OutcomeUnknown(f"{action}结果未知，请核对笔记") from exc
    raise OutcomeUnknown(f"{action}未收到确认，请核对笔记")
