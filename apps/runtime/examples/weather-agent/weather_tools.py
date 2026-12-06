"""Weather tools for the Cairnly agent SDK demo.

These functions are plain, top-level, importable Python functions. The Cairnly SDK
hands each one to a stdio MCP server child process that imports this module by
name, so keep every tool at module level (no closures, no bound methods).

Data source: Open-Meteo (https://open-meteo.com), a free weather API that needs
no key. Only the standard library is used.
"""

from __future__ import annotations

import json
import urllib.parse
import urllib.request
from typing import Any

_GEOCODE_URL = "https://geocoding-api.open-meteo.com/v1/search"
_FORECAST_URL = "https://api.open-meteo.com/v1/forecast"
_TIMEOUT_SECONDS = 15

# WMO weather interpretation codes used by Open-Meteo.
_WMO_CODES: dict[int, str] = {
    0: "晴",
    1: "大部晴朗",
    2: "局部多云",
    3: "阴",
    45: "雾",
    48: "雾凇",
    51: "小毛毛雨",
    53: "毛毛雨",
    55: "强毛毛雨",
    56: "轻微冻毛毛雨",
    57: "强冻毛毛雨",
    61: "小雨",
    63: "中雨",
    65: "大雨",
    66: "轻微冻雨",
    67: "强冻雨",
    71: "小雪",
    73: "中雪",
    75: "大雪",
    77: "雪粒",
    80: "小阵雨",
    81: "阵雨",
    82: "强阵雨",
    85: "小阵雪",
    86: "强阵雪",
    95: "雷暴",
    96: "雷暴伴小冰雹",
    99: "雷暴伴大冰雹",
}


def _get_json(url: str, params: dict[str, Any]) -> dict[str, Any]:
    query = urllib.parse.urlencode(params)
    request = urllib.request.Request(
        f"{url}?{query}",
        headers={"User-Agent": "cairnly-sdk-weather-demo/1.0"},
    )
    with urllib.request.urlopen(request, timeout=_TIMEOUT_SECONDS) as response:
        payload = json.loads(response.read().decode("utf-8"))
    if not isinstance(payload, dict):
        raise ValueError(f"Unexpected response from {url}")
    return payload


def _resolve_city(city: str) -> dict[str, Any]:
    """Look up a city name and return its best-matching coordinates."""

    payload = _get_json(
        _GEOCODE_URL,
        {"name": city, "count": 1, "language": "zh", "format": "json"},
    )
    results = payload.get("results") or []
    if not results:
        raise ValueError(f"未找到城市：{city}")
    top = results[0]
    if not isinstance(top, dict):
        raise ValueError(f"城市信息格式异常：{city}")
    return {
        "name": top.get("name") or city,
        "country": top.get("country") or "",
        "admin1": top.get("admin1") or "",
        "latitude": float(top["latitude"]),
        "longitude": float(top["longitude"]),
        "timezone": top.get("timezone") or "auto",
    }


def get_weather(city: str) -> dict[str, Any]:
    """查询某个城市当前的实时天气（温度、体感、湿度、风速、天气状况）。

    Args:
        city: 城市名，中文或英文均可，例如 "上海"、"Beijing"。
    """

    place = _resolve_city(city)
    payload = _get_json(
        _FORECAST_URL,
        {
            "latitude": place["latitude"],
            "longitude": place["longitude"],
            "current": "temperature_2m,apparent_temperature,relative_humidity_2m,"
            "wind_speed_10m,weather_code",
            "timezone": place["timezone"],
        },
    )
    current = payload.get("current") or {}
    code = current.get("weather_code")
    return {
        "city": place["name"],
        "region": f"{place['country']}{place['admin1']}",
        "observed_at": current.get("time"),
        "temperature_c": current.get("temperature_2m"),
        "apparent_temperature_c": current.get("apparent_temperature"),
        "humidity_percent": current.get("relative_humidity_2m"),
        "wind_speed_kmh": current.get("wind_speed_10m"),
        "condition": _WMO_CODES.get(int(code), f"未知天气代码 {code}") if code is not None else "未知",
    }


def get_forecast(city: str, days: int = 3) -> dict[str, Any]:
    """查询某个城市未来几天的天气预报（最高/最低气温、降水概率）。

    Args:
        city: 城市名，中文或英文均可。
        days: 预报天数，1 到 7。
    """

    days = max(1, min(int(days), 7))
    place = _resolve_city(city)
    payload = _get_json(
        _FORECAST_URL,
        {
            "latitude": place["latitude"],
            "longitude": place["longitude"],
            "daily": "weather_code,temperature_2m_max,temperature_2m_min,"
            "precipitation_probability_max",
            "forecast_days": days,
            "timezone": place["timezone"],
        },
    )
    daily = payload.get("daily") or {}
    dates = daily.get("time") or []
    codes = daily.get("weather_code") or []
    highs = daily.get("temperature_2m_max") or []
    lows = daily.get("temperature_2m_min") or []
    rains = daily.get("precipitation_probability_max") or []

    forecast = []
    for index, date in enumerate(dates):
        code = codes[index] if index < len(codes) else None
        forecast.append(
            {
                "date": date,
                "condition": _WMO_CODES.get(int(code), f"未知天气代码 {code}")
                if code is not None
                else "未知",
                "high_c": highs[index] if index < len(highs) else None,
                "low_c": lows[index] if index < len(lows) else None,
                "precipitation_probability_percent": rains[index] if index < len(rains) else None,
            }
        )
    return {"city": place["name"], "region": f"{place['country']}{place['admin1']}", "forecast": forecast}
