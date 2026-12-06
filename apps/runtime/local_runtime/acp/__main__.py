"""Run `python -m local_runtime.acp probe|prompt` independently of the daemon."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path

from acp import RequestError
from acp.schema import RequestPermissionRequest, RequestPermissionResponse, SessionNotification

from local_runtime.acp.client import AcpClient
from local_runtime.acp.config import NETWORK_ENVIRONMENT, AcpHarnessConfig


def _emit(event: dict, *, error: bool = False) -> None:
    print(
        json.dumps(event, ensure_ascii=False), file=sys.stderr if error else sys.stdout, flush=True
    )


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Standalone Cairnly ACP client (JSON Lines output)")
    commands = parser.add_subparsers(dest="action", required=True)
    for name in ("probe", "prompt"):
        command = commands.add_parser(name)
        command.add_argument("--command", required=True, help="The ACP agent's executable")
        command.add_argument("--arg", action="append", help="Executable argument; use --arg=--flag")
        command.add_argument("--inherit-env", action="append", default=[], metavar="NAME")
        command.add_argument("--cwd", type=Path, default=Path.cwd())
        command.add_argument("--request-timeout", type=float, default=20)
        if name == "prompt":
            command.add_argument("--text", required=True)
            command.add_argument("--session-id", help="Load an existing agent session")
            command.add_argument("--timeout", type=float, default=300)
            command.add_argument("--permissions", choices=("deny", "ask"), default="deny")
    return parser


@asynccontextmanager
async def _approval_input(enabled: bool) -> AsyncGenerator[asyncio.StreamReader | None, None]:
    """Read approvals without an input thread that can prevent Ctrl-C shutdown."""
    if not enabled:
        yield None
        return
    reader = asyncio.StreamReader()
    transport, _ = await asyncio.get_running_loop().connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(reader),
        sys.stdin,
    )
    try:
        yield reader
    finally:
        transport.close()


async def _run(args: argparse.Namespace) -> int:
    config = AcpHarnessConfig(
        name="custom",
        command=args.command,
        args=tuple(args.arg or ()),
        cwd=args.cwd,
        request_timeout=args.request_timeout,
        inherit_env=(*NETWORK_ENVIRONMENT, *args.inherit_env),
    )

    async def receive(notice: SessionNotification) -> None:
        _emit(
            {
                "type": "session_update",
                **notice.model_dump(mode="json", by_alias=True, exclude_none=True),
            }
        )

    async def permission(request: RequestPermissionRequest) -> RequestPermissionResponse:
        _emit(
            {
                "type": "permission_request",
                "request": request.model_dump(mode="json", by_alias=True, exclude_none=True),
            }
        )
        cancelled = {"outcome": {"outcome": "cancelled"}}
        if args.permissions == "deny":
            return RequestPermissionResponse.model_validate(cancelled)
        choices = [
            option for option in request.options if option.kind in {"allow_once", "reject_once"}
        ]
        print(
            f"Permission: {request.tool_call.title or request.tool_call.tool_call_id}",
            file=sys.stderr,
        )
        for index, option in enumerate(choices, 1):
            print(f"  {index}. {option.name}", file=sys.stderr)
        print("Choose a number, or Enter to cancel: ", end="", file=sys.stderr, flush=True)
        assert input_reader is not None
        answer = (await input_reader.readline()).decode().strip()
        if not answer.isdecimal() or not 1 <= int(answer) <= len(choices):
            return RequestPermissionResponse.model_validate(cancelled)
        return RequestPermissionResponse.model_validate(
            {
                "outcome": {"outcome": "selected", "optionId": choices[int(answer) - 1].option_id},
            }
        )

    async with (
        _approval_input(args.action == "prompt" and args.permissions == "ask") as input_reader,
        AcpClient(config, on_update=receive, on_permission=permission) as client,
    ):
        _emit(
            {
                "type": "initialized",
                "harness": config.name,
                "result": client.initialize_result.model_dump(
                    mode="json", by_alias=True, exclude_none=True
                ),
            }
        )
        if args.action == "probe":
            return 0
        session = (
            await client.load_session(args.session_id, args.cwd)
            if args.session_id
            else await client.new_session(args.cwd)
        )
        _emit({"type": "session_started", "session_id": session.session_id})
        for notice in session.replayed_updates:
            _emit(
                {
                    "type": "session_replay",
                    **notice.model_dump(mode="json", by_alias=True, exclude_none=True),
                }
            )
        result = await client.prompt(session.session_id, args.text, timeout=args.timeout)
        _emit(
            {
                "type": "prompt_completed",
                "session_id": session.session_id,
                "result": result.model_dump(mode="json", by_alias=True, exclude_none=True),
            }
        )
    return 0


def main() -> int:
    args = _parser().parse_args()
    try:
        return asyncio.run(_run(args))
    except KeyboardInterrupt:
        return 130
    except FileNotFoundError as error:
        _emit({"type": "error", "code": "executable_not_found", "message": str(error)}, error=True)
    except RequestError as error:
        _emit({"type": "error", "code": error.code, "message": str(error)}, error=True)
    except (OSError, RuntimeError, ValueError, TimeoutError) as error:
        _emit({"type": "error", "code": type(error).__name__, "message": str(error)}, error=True)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
