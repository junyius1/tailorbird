"""防止"截断空响应"被 agent 误判为任务完成(提前结束根治)。

背景(线程 01a24418 复现):上下文逼近 ``max_model_len`` 时,本地 vLLM 的输出
预算(``max_tokens = max_model_len - input_length``)只剩几千 token;
``enable_thinking=true`` 的模型把整个剩余预算耗在 reasoning 上,在思考中途
被砍 → 最后一条 AIMessage 内容为空且无 tool_calls → 工厂退出检查
(``len(tool_calls) == 0 → END``)把它当成"最终答案",run 提前结束
(任务没做,status 却 success)。

本中间件位于 LLM gate **内层**(重试复用同一槽位,不得二次 acquire)、
Summarization **内层**(收到的已是事件重放后的有效消息列表)、PrepareRun
**外层**(重试时恢复原始 system_message,避免系统提示被二次前缀)。
检测到退化响应(或首次调用因上下文超长直接报错)时**降级重试**:
1. 换 thinking-off 的同模型克隆(``extra_body.enable_thinking=False``,
   ``model_copy`` 出新实例,不污染进程内缓存的原模型),让模型直接产
   tool_call/回答,而不是先耗预算思考;
2. 必要时收缩上下文(保留最近消息,从最旧端截断并对齐消息边界),给输出留余量。
全部重试仍退化 → 返回一条**非空**的明确说明作为最终答案;全部重试仍抛错
且无任何退化响应可判 → 重抛最后异常(真实故障不吞)。
"""

import logging
import os
from collections.abc import Awaitable, Callable
from typing import Any

from langchain.agents.middleware import AgentMiddleware
from langchain_core.messages import AIMessage

logger = logging.getLogger(__name__)

# 重试次数上限(env 可覆盖)
DEFAULT_MAX_RETRIES = 3
# 每次重试的"尾部字符预算":保留最近消息,超过则从最旧端截断;
# None = 不截断(仅关思考)。字符 ≈ tokens×3~4,故预算按字符给,保守留输出余量。
_TAIL_CHAR_BUDGETS: tuple[int | None, ...] = (None, 300_000, 120_000)
# 收缩时至少保留的消息条数
_MIN_TAIL_MESSAGES = 6


def _max_retries() -> int:
    raw = os.environ.get("OPEN_SWE_TRUNCATION_RECOVERY_MAX")
    if not raw:
        return DEFAULT_MAX_RETRIES
    try:
        return max(1, int(raw))
    except ValueError:
        return DEFAULT_MAX_RETRIES


def _is_tool_message(message: Any) -> bool:
    return getattr(message, "type", None) == "tool" or getattr(
        message, "tool_call_id", None
    ) is not None


def _msg_chars(message: Any) -> int:
    return len(str(getattr(message, "content", "")))


def _visible_text(message: Any) -> str:
    """消息里的可见正文(排除 reasoning/thinking 块)。"""
    content = getattr(message, "content", "")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict) and block.get("type") == "text":
                parts.append(str(block.get("text", "")))
        return " ".join(parts).strip()
    return str(content).strip()


def _result_messages(response: Any) -> list[Any] | None:
    """从 ModelResponse / ExtendedModelResponse 里取消息列表。"""
    inner = getattr(response, "model_response", None)
    if inner is not None:
        response = inner
    result = getattr(response, "result", None)
    return result if isinstance(result, list) else None


def _is_degenerate(response: Any) -> bool:
    """空正文 + finish_reason=length + 无 tool_calls = 被截断的退化响应。"""
    messages = _result_messages(response)
    if not messages:
        return False
    last = messages[-1]
    if not isinstance(last, AIMessage):
        return False
    if (last.response_metadata or {}).get("finish_reason") != "length":
        return False
    if last.tool_calls:
        return False
    return not _visible_text(last)


def _shrink(messages: list[Any], char_budget: int | None) -> list[Any]:
    """保留最近消息;超过字符预算时从最旧端截断,并对齐消息边界。

    截断后的首条不得是 ToolMessage(孤立 tool 消息会让 provider 报 400)。
    传入的通常是 summarization 事件重放后的有效列表(摘要头 + 尾部);
    取"最近 N 字符"总包含当前用户消息与最近的工具往返。
    """
    if not messages or char_budget is None:
        return list(messages)
    total = sum(_msg_chars(m) for m in messages)
    if total <= char_budget:
        return list(messages)
    kept: list[Any] = []
    running = 0
    for m in reversed(messages):
        n = _msg_chars(m)
        if running + n > char_budget and len(kept) >= _MIN_TAIL_MESSAGES:
            break
        kept.append(m)
        running += n
    kept.reverse()
    while kept and _is_tool_message(kept[0]):
        kept.pop(0)
    return kept


def _thinking_off_model(model: Any) -> Any:
    """同模型 thinking-off 克隆(仅带 ``enable_thinking`` 的 local: 模型有效)。"""
    extra = getattr(model, "extra_body", None)
    if not isinstance(extra, dict) or "enable_thinking" not in extra:
        return model
    new_extra = dict(extra)
    new_extra["enable_thinking"] = False
    try:
        clone = model.model_copy(update={"extra_body": new_extra})
    except Exception:
        logger.warning("thinking-off 克隆失败,回退原模型重试", exc_info=True)
        return model
    # 推理捕获标记是 setattr 属性(非 pydantic 字段),克隆后显式关闭,
    # 避免重试调用(已无思考)仍触发推理流事件
    if getattr(model, "_tailorbird_local_reasoning", None):
        try:
            setattr(clone, "_tailorbird_local_reasoning", False)
        except Exception:
            pass
    return clone


class TruncationRecoveryMiddleware(AgentMiddleware):
    """截断空响应 → 关思考(必要时收缩上下文)重试;仍失败给非空收尾说明。"""

    name: str = "TruncationRecoveryMiddleware"

    async def awrap_model_call(
        self,
        request: Any,
        handler: Callable[[Any], Awaitable[Any]],
    ) -> Any:
        # 恢复用:本层在 PrepareRun 外层,其 awrap_model_call 每次都会把
        # rendered 前缀进系统提示(非幂等前缀),重试时还原原始系统提示,
        # 避免系统提示被二次前缀
        original_system = request.system_message
        response: Any = None
        last_error: Exception | None = None
        degenerate: Any = None
        try:
            response = await handler(request)
        except Exception as exc:
            last_error = exc
            logger.warning("首次模型调用失败,启动降级重试", exc_info=True)
        else:
            if _is_degenerate(response):
                degenerate = response
                logger.warning(
                    "检测到截断空响应(finish_reason=length 且无 tool_calls),启动降级重试"
                )
            else:
                return response

        messages = list(request.messages or [])
        max_retries = min(_max_retries(), len(_TAIL_CHAR_BUDGETS))
        for attempt in range(1, max_retries + 1):
            window = _shrink(messages, _TAIL_CHAR_BUDGETS[attempt - 1])
            retry_request = request.override(
                model=_thinking_off_model(request.model),
                messages=window,
                system_message=original_system,
            )
            try:
                retry_response = await handler(retry_request)
            except Exception as exc:
                last_error = exc
                logger.warning("降级重试 #%d 调用失败:%s", attempt, exc)
                continue
            if _is_degenerate(retry_response):
                degenerate = degenerate or retry_response
                logger.warning("降级重试 #%d 仍被截断,继续", attempt)
                continue
            logger.info(
                "降级重试 #%d 成功(关思考%s)",
                attempt,
                " + 收缩上下文" if attempt > 1 else "",
            )
            return retry_response

        if degenerate is not None:
            logger.error("降级重试 %d 次仍截断,返回明确说明收尾", max_retries)
            return AIMessage(
                content=(
                    "[系统] 模型响应连续被截断:上下文已接近模型上限,"
                    "剩余输出预算不足以生成工具调用或回答。"
                    "请对当前会话做一次总结压缩(或开新线程)后再继续任务。"
                )
            )
        if last_error is not None:
            raise last_error
        return response
