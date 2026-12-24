import json
from unittest.mock import Mock, patch

import cli
import pytest
from image_downloader import process_images
from title_utils import calc_title_length
from xhs import comment, feed_detail, like_favorite, login, submit
from xhs.errors import NoFeedDetailError, OutcomeUnknown, PageNotAccessibleError, PublishError
from xhs.types import ActionResult, FeedDetailResponse


def call(monkeypatch, capsys, *args):
    page = Mock()
    monkeypatch.setattr(cli, "_connect", lambda _: (Mock(), page))
    monkeypatch.setattr(cli, "_connect_existing", lambda _: (Mock(), page))
    monkeypatch.setattr("sys.argv", ["cli", *args])
    with pytest.raises(SystemExit) as ex:
        cli.main()
    return ex.value.code, json.loads(capsys.readouterr().out)


def test_read_only_login(monkeypatch, capsys):
    monkeypatch.setattr(login, "check_login_status", lambda _: False)
    with patch.object(login, "show_login") as qr, patch("socket.socket.connect") as connect:
        status, data = call(monkeypatch, capsys, "check-login")
        assert status == 1 and set(data) == {"logged_in", "hint"}
        qr.assert_not_called()
        connect.assert_not_called()


def test_show_login_in_browser_only():
    page = Mock()
    page.evaluate.return_value = "https://www.xiaohongshu.com/explore"
    page.has_element.side_effect = [False, True]
    assert not login.show_login(page)
    page.evaluate.assert_called_once_with("location.href")
    page.wait_for_element.assert_called_once()


def test_unknown_not_success(monkeypatch, capsys):
    with patch.object(cli, "submit", side_effect=OutcomeUnknown("核实")):
        status, data = call(monkeypatch, capsys, "click-publish", "--preview-id", "fake")
    assert status == 3 and data["status"] == "unknown" and data["retryable"] is False


@pytest.mark.parametrize("action", ["publish", "draft", "comment"])
def test_missing_receipt(action):
    page = Mock()
    page.evaluate.side_effect = ["fired", None]
    with patch.object(submit, "time") as clock, pytest.raises(OutcomeUnknown):
        clock.monotonic.side_effect = [0, 1, 16]
        submit.submit(page, action, "abc")
    assert page.evaluate.call_count == 2


def test_matching_receipt():
    page = Mock()
    page.evaluate.side_effect = [
        "fired",
        {"id": "old", "ref": "other"},
        {"id": "abc", "ref": "note"},
    ]
    with patch.object(submit.time, "sleep"):
        assert submit.submit(page, "publish", "abc") == "note"


def test_rejected_receipt():
    page = Mock()
    page.evaluate.side_effect = ["fired", {"id": "abc", "failed": True, "code": 400}]
    with pytest.raises(PublishError):
        submit.submit(page, "publish", "abc")


@pytest.mark.parametrize("idx", [0, 1])
def test_toggle_once(idx):
    page = Mock()
    states = [(False, False), NoFeedDetailError(), (True, True)]
    with (
        patch.object(like_favorite, "_get_interact_state", side_effect=states),
        patch.object(like_favorite.time, "sleep"),
    ):
        result = like_favorite._toggle(page, "id", True, idx, "button", "test")
    assert result.success
    page.click_element.assert_called_once()


def test_missing_target_never_clicks():
    page = Mock()
    page.evaluate.return_value = '{"other":{"note":{"interactInfo":{"liked":true}}}}'
    assert not like_favorite._toggle_like(page, "expected", True).success
    page.click_element.assert_not_called()


def test_favorite_failure(monkeypatch, capsys):
    monkeypatch.setattr(
        like_favorite, "favorite_feed", lambda *_: ActionResult("f", False, "未找到")
    )
    status, data = call(monkeypatch, capsys, "favorite-feed", "--feed-id", "f", "--xsec-token", "t")
    assert status == 2 and not data["success"]


def test_scoped_reply(monkeypatch):
    page = Mock()
    page.evaluate.return_value = ["matched"]
    page.get_elements_count.return_value = 1
    monkeypatch.setattr(comment, "sleep_random", lambda *_: None)
    monkeypatch.setattr(comment, "_check_page_accessible", lambda *_: None)
    monkeypatch.setattr(comment, "submit", lambda *a, **k: "receipt")
    assert comment.reply_comment(page, "feed", "fake", "text", user_id="user") == "receipt"
    page.click_element.assert_called_once_with("#comment-matched " + comment.REPLY_BUTTON)


def test_ambiguous_reply():
    page = Mock()
    page.evaluate.return_value = ["one", "two"]
    with pytest.raises(RuntimeError):
        comment._find_and_scroll_to_comment(page, "", "user")
    page.click_element.assert_not_called()


def test_missing_media(tmp_path):
    first = tmp_path / "ok.png"
    first.write_bytes(b"fixture")
    with pytest.raises(ValueError):
        process_images([str(first), str(tmp_path / "missing.png")], str(tmp_path))


def test_title():
    assert calc_title_length("你好hello") == 5


def test_verification_stops():
    page = Mock()
    page.get_element_text.return_value = "请使用小红书App扫码"
    with patch.object(feed_detail.time, "sleep"), pytest.raises(PageNotAccessibleError):
        feed_detail._check_page_accessible(page)
    page.navigate.assert_not_called()


def test_partial_comments():
    result = FeedDetailResponse(stop_reason="interrupted").to_dict()
    assert result["comment_coverage"]["complete"] is False
