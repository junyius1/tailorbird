"""OpenAI 兼容端点上下文溢出 400 → ``ContextOverflowError`` 重分类。

背景:vLLM / SGLang 等 OpenAI 兼容端点的超限报错措辞(如
``Input length (262275) exceeds model's maximum context length (262144)``)
不在 ``langchain_openai._handle_openai_bad_request`` 的识别集里
(只认 ``context_length_exceeded`` / ``prompt is too long`` 等),会被归为
普通 ``OpenAIInvalidRequestError``。deepagents 摘要中间件的溢出兜底
(自动摘要 + 重试)只捕 ``ContextOverflowError`` → 这类 400 穿透成 run 失败。

本中间件包在**最内层**(紧邻模型):重分类后的 ``ContextOverflowError``
沿调用栈回到摘要中间件的 ``except ContextOverflowError`` 分支,触发
自动摘要并带压缩上下文重试,run 不再因此 400 终止。

本文件必须可独立 import(供单测):仅标准库 + 可选 openai SDK 探测 +
顶层 ``langchain_core``(项目已声明)。
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import Any

from langchain.agents.middleware import AgentMiddleware
from langchain_core.exceptions import ContextOverflowError

logger = logging.getLogger(__name__)

# 溢出识别:措辞必须**明确**指向上下文/输入长度超限;
# 裸 "context length" / "too long" 等模糊措辞不算(避免误伤其它 400)
_OVERFLOW_PATTERNS: tuple[str, ...] = (
    "maximum context length",
    "maximum context window",
    "maximum context tokens",
    "context length is exceeded",
    "context length exceeded",
    "context_length_exceeded",
    "context window is exceeded",
    "exceeds the context window",
    "exceed the context window",
    "prompt is too long",
    "input is too long",
    "input tokens exceed",
    "input exceeds the maximum",
    "too many tokens",
    "reduce the length",
)


def _openai_bad_request_cls() -> Any:
    """openai SDK 的 BadRequestError;SDK 缺失 → None(走鸭子类型兜底)。"""
    try:
        from openai import BadRequestError

        return BadRequestError
    except Exception:  # noqa: BLE001
        return None


def is_context_overflow_error(exc: BaseException) -> bool:
    """判断异常是否为"上下文超限 400"。

    - 已是 ``ContextOverflowError``(各 provider 已正确分类)→ True;
    - openai SDK ``BadRequestError``(或 ``OpenAIInvalidRequestError`` 等
      同名/同 MRO 包装,鸭子类型)且措辞命中溢出模式 → True;
    - 其它(限流/鉴权/schema 等)→ False。
    """
    if isinstance(exc, ContextOverflowError):
        return True
    cls = _openai_bad_request_cls()
    matches_cls = (
        isinstance(exc, cls) if cls is not None else type(exc).__name__ == "BadRequestError"
    )
    if not matches_cls:
        return False
    text = f"{exc} {getattr(exc, 'message', '') or ''}"
    lowered = text.lower()
    return any(p in lowered for p in _OVERFLOW_PATTERNS)


class ContextOverflowRewriteMiddleware(AgentMiddleware):
    """把未识别的上下文超限 400 重分类为 ``ContextOverflowError``。

    声明在用户中间件列表最前 → 组合后位于**最内层**(紧邻模型),
    摘要中间件(外层)才能捕获重分类后的异常走溢出兜底。
    """

    name: str = "ContextOverflowRewriteMiddleware"

    async def awrap_model_call(self, request: Any, handler: Callable[[Any], Awaitable[Any]]) -> Any:
        try:
            return await handler(request)
        except Exception as exc:  # noqa: BLE001 —— 只拦截,不吞
            if is_context_overflow_error(exc):
                logger.warning("上下文超限 400 重分类为 ContextOverflowError: %s", exc)
                raise ContextOverflowError(str(exc)) from exc
            raise
