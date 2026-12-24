"""分步预览与单次提交。业务回执缺失时不再次点击。"""

import json
import secrets
import time
from pathlib import Path

from .errors import AccountRiskControlError, OutcomeUnknown, PublishError

_SCRIPT = Path(__file__).with_suffix(".js").read_text(encoding="utf-8")


def _execute(page, **options):
    return page.evaluate(f"({_SCRIPT})({json.dumps(options)})")


def preview(page, kind: str) -> str:
    preview_id = secrets.token_hex(16)
    if _execute(page, action="preview", kind=kind, id=preview_id) is not True:
        raise PublishError("未能绑定当前预览，请核对创作页面")
    return preview_id


def submit(page, action: str, preview_id: str = "", **options) -> str:
    if action != "comment" and not preview_id:
        raise PublishError("请使用填表时返回的 preview_id")
    request_id = preview_id or secrets.token_hex(16)
    unknown = "未收到本次提交的明确回执，请在浏览器核实，不要重复提交"
    try:
        state = _execute(page, action=action, id=request_id, **options)
        if state in ("stale", "busy", "wrong_target", "unavailable"):
            raise PublishError(f"未提交，预览已变更、页面不匹配或按钮不可用 ({state})")
        if state != "fired":
            raise OutcomeUnknown(unknown)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            receipt = page.evaluate("window.__xhsReceipt")
            if isinstance(receipt, dict) and receipt.get("id") == request_id:
                code = receipt.get("code")
                if receipt.get("failed"):
                    if str(code) == "-9136":
                        raise AccountRiskControlError(-9136, "平台限制发布")
                    raise PublishError(f"提交失败，平台代码 {code}")
                if receipt.get("ref"):
                    return receipt["ref"]
            time.sleep(0.3)
    except (PublishError, OutcomeUnknown):
        raise
    except Exception as exc:
        raise OutcomeUnknown(unknown) from exc
    raise OutcomeUnknown(unknown)
