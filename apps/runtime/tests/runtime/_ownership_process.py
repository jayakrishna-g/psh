"""Run the real CLI against isolated storage, without external service access."""

import asyncio
import json
import os
from pathlib import Path

from local_runtime.auth.facade import stage_scoped_auth_payload
from local_runtime.cli.serving import serve
from local_runtime.settings import RuntimeSettings

root = Path(os.environ["OWNERSHIP_TEST_ROOT"])
name = os.environ["OWNERSHIP_TEST_CLIENT"]
settings = RuntimeSettings(
    _env_file=None,
    dev_mode=True,
    scope_user_id="user1",
    default_cwd=root,
    db_path=root / "data/user1/cairnly.db",
    auth_path=root / "data/user1/auth.json",
    api_gateway_url="http://127.0.0.1:1",
    registry_url="http://127.0.0.1:1",
    supabase_url="http://127.0.0.1:1",
    supabase_anon_key="ownership-test-anon-key",
    internet_probe_url="http://127.0.0.1:1",
)
assert settings.resolved_data_dir.resolve().is_relative_to(root.resolve())
assert settings.lock_path.resolve().is_relative_to(root.resolve())
(root / f"{name}-paths.json").write_text(
    json.dumps(
        {
            "lock": str(settings.lock_path),
            "data": str(settings.resolved_data_dir),
            "database": str(settings.db_path),
        }
    )
)
if os.environ.get("OWNERSHIP_TEST_STAGE"):
    asyncio.run(
        stage_scoped_auth_payload(
            "user1",
            {
                "session_token": "isolated-test-session",
                "user": {"id": "user1"},
            },
        )
    )
else:
    serve(settings, port=0, require_auth=True)
