"""Ask the Cairnly agent about the weather, using two SDK-defined tools.

The agent has no built-in weather knowledge — it must call ``get_weather`` and
``get_forecast`` from :mod:`weather_tools` to answer.

Setup and run:

    export CAIRNLY_API_KEY="cairnly_sk_..."      # or read it from the repo's infra.env
    export CAIRNLY_LLM_ID="<model-id>"   # any model your key can use
    python run_weather_agent.py 上海

See README.md in this folder for the wheel / venv steps.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from weather_tools import get_forecast, get_weather
from cairnly_runtime import (
    AssistantMessage,
    HookInput,
    ResultMessage,
    SdkMcpServerConfig,
    create_sdk_mcp_server,
    tool,
    cairnly,
)
from cairnly_runtime.types import CairnlyRuntimeError

PROMPT_TEMPLATE = (
    "{city}的天气怎么样？请先用工具查询当前实时天气，再查未来 3 天预报，"
    "然后用中文简洁总结：现在感觉如何、出门要不要带伞、温差和穿衣提示。"
)


def build_weather_server() -> SdkMcpServerConfig:
    """Wrap the weather functions as an SDK MCP server."""

    return create_sdk_mcp_server(
        name="weather-tools",
        tools=[
            tool(
                "get_weather",
                "查询城市当前实时天气：温度、体感温度、湿度、风速、天气状况。",
                {
                    "type": "object",
                    "properties": {
                        "city": {"type": "string", "description": "城市名，如 上海"},
                    },
                    "required": ["city"],
                },
            )(get_weather),
            tool(
                "get_forecast",
                "查询城市未来几天的天气预报：日期、最高/最低气温、天气状况、降水概率。",
                {
                    "type": "object",
                    "properties": {
                        "city": {"type": "string", "description": "城市名，如 上海"},
                        "days": {
                            "type": "integer",
                            "description": "预报天数 1-7，默认 3",
                            "minimum": 1,
                            "maximum": 7,
                        },
                    },
                    "required": ["city"],
                },
            )(get_forecast),
        ],
    )


def main() -> int:
    city = sys.argv[1] if len(sys.argv) > 1 else "上海"
    api_key = os.getenv("CAIRNLY_API_KEY")
    model = os.getenv("CAIRNLY_LLM_ID")
    if not api_key or not model:
        print("Set CAIRNLY_API_KEY and CAIRNLY_LLM_ID first.", file=sys.stderr)
        return 2

    tool_calls: list[str] = []

    def on_pre_tool_use(payload: HookInput) -> None:
        if payload.tool_name:
            tool_calls.append(payload.tool_name)
            print(f"[tool] {payload.tool_name}", file=sys.stderr)

    workspace = Path(__file__).resolve().parent
    # Keep runtime state (DB, auth, MCP config) beside the demo instead of a
    # throwaway temp dir, so a second run reuses the same instance.
    data_dir = workspace / ".cairnly-data"

    result = None
    try:
        with cairnly(
            workspace=workspace,
            cwd=workspace,
            mode="read",
            model=model,
            api_key=api_key,
            data_dir=data_dir,
            title=f"天气查询 · {city}",
            instructions="只依据工具返回的数据回答，不要编造天气。",
            sdk_mcp_servers=[build_weather_server()],
            hooks={"PreToolUse": on_pre_tool_use},
        ) as agent:
            print(f"提问：{city}的天气怎么样？\n", flush=True)
            for message in agent.stream_prompt(PROMPT_TEMPLATE.format(city=city)):
                if isinstance(message, AssistantMessage):
                    print("".join(block.text for block in message.content), end="", flush=True)
                elif isinstance(message, ResultMessage):
                    result = message
    except CairnlyRuntimeError as exc:
        print(f"\nSDK 调用失败：{exc}", file=sys.stderr)
        return 1

    print("\n")
    used = [name for name in tool_calls if "weather" in name or "forecast" in name]
    print("--- 本次运行 ---")
    print("chat_id:", result.chat_id if result else None)
    print("usage:", json.dumps(result.usage, ensure_ascii=False) if result and result.usage else None)
    print("工具调用:", tool_calls or "无")
    return 0 if used else 1


if __name__ == "__main__":
    sys.exit(main())
