# Weather agent demo — Cairnly agent SDK

A minimal agent loop that answers "上海天气怎么样？" by calling two custom tools
that the SDK itself defines. No weather knowledge lives in the prompt: the
model has to invoke `get_weather` and `get_forecast`, which fetch live data
from [Open-Meteo](https://open-meteo.com) (free, no API key).

| File | Role |
|---|---|
| `weather_tools.py` | The two tool functions (top-level, importable — required by the SDK) |
| `run_weather_agent.py` | Builds the agent, wraps the tools as an SDK MCP server, streams the answer |

## 1. Get a Python environment with the SDK

The agent SDK has no separate package: it ships inside the `cairnly-local-runtime`
wheel, which already exists at `artifacts/`. The venv goes at the
repo root so its absolute path is stable:

```bash
cd <repo>                                    # repo root, the ai_tools checkout
uv venv --python 3.12 .venv-weather
uv pip install --python .venv-weather/bin/python \
  artifacts/cairnly_local_runtime-*-py3-none-any.whl
```

`<repo>/.venv-weather/bin/python` is the interpreter to use everywhere below.
Rebuild the wheel first only if it is missing:

```bash
cd apps/runtime && uv build --wheel --out-dir ../artifacts
```

`uv venv` on an existing path **recreates it empty**, so re-run the two commands
above only when starting over — never to inspect. To query an existing venv use
`uv pip list --python …`; to spill a venv back up use `--clear` only when that is
what you mean.

Do **not** also install the `cairnly-sdk` wheel into the same environment — see
"Install notes" below.

## 2. Provide credentials

```bash
export CAIRNLY_API_KEY="cairnly_sk_..."        # or: set -a; . <repo>/infra.env; set +a
export CAIRNLY_LLM_ID="<model-id>"   # the model this key may use
```

Check which models your key actually has:

```bash
curl -s -H "Authorization: Bearer $CAIRNLY_API_KEY" \
  https://cairnly-gateway.example.com/v1/models
```

A model missing from that list fails with `model_not_found`; a listed model can
still return "Access to this model has been revoked".

## 3. Run

```bash
cd <repo>/apps/runtime/examples/weather-agent
<repo>/.venv-weather/bin/python run_weather_agent.py 上海
```

Any city name works, Chinese or English: `北京`, `Tokyo`, `San Francisco`.

Expected output (abridged):

```
提问：上海的天气怎么样？

[tool] mcp__weather-tools__get_weather
[tool] mcp__weather-tools__get_forecast
**上海当前（20:00 观测）**
气温 15.8°C，体感 15.0°C，湿度 74% ... 

--- 本次运行 ---
chat_id: chat_8ab76ff93634
工具调用: ['mcp__weather-tools__get_weather', 'mcp__weather-tools__get_forecast']
```

`[tool]` lines go to stderr and come from the `PreToolUse` hook, so you can see
the agent really called the tools instead of inventing an answer. The exit code
is 1 if no weather tool was called.

## How the custom tools are wired

```python
from cairnly_runtime import create_sdk_mcp_server, tool, cairnly
from weather_tools import get_forecast, get_weather

server = create_sdk_mcp_server(
    name="weather-tools",
    tools=[tool("get_weather", "查询实时天气 …", {...schema...})(get_weather)],
)

with cairnly(workspace=".", mode="read", sdk_mcp_servers=[server]) as agent:
    for message in agent.stream_prompt("上海的天气怎么样？"):
        ...
```

Each tool runs in a **separate stdio MCP child process** started as
`python -m cairnly_runtime.sdk_mcp_server <manifest.json>`, importing your module by
name. Three consequences:

- Tool functions must be top-level and importable — no lambdas, closures or
  bound methods, or `tool()` raises `CairnlyConfigurationError`.
- The child process gets `PYTHONPATH` = agent `cwd` + workspace, which is why
  `weather_tools.py` sits next to the driver script.
- The tool's type hints drive the schema FastMCP exposes; the `input_schema`
  you pass to `tool()` is documentation kept in the manifest.

## Notes

- `mode="read"` gives a read-only agent; the demo writes `hello.txt` nowhere,
  but runtime state (SQLite DB, auth, generated MCP config) goes to
  `.cairnly-data/`, which is gitignored.
- Open-Meteo is a public internet service. On a network without egress the
  tools raise and the agent reports it cannot get the data.
- **Install notes:** `cairnly-local-runtime` already vendors `cairnly_sdk/`. Installing
  the standalone `cairnly-sdk` wheel into the same venv puts two distributions on
  the same file paths, so uninstalling either one deletes the shared
  `cairnly_sdk/` directory and breaks the survivor. Use one wheel per venv.
