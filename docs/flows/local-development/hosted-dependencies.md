# Hosted Dependencies

Use hosted dependencies (an already-running deployment of the gateway,
registry and Supabase; the URLs below are placeholders) when the local task
does not change the dependency.
This is the default for desktop, CLI, VS Code, web UI, runtime, and one-service
development.

## Runtime And Desktop Settings

For desktop and runtime development, use the runtime URL fields:

```bash
export RUNTIME_API_GATEWAY_URL=https://gateway.example.com
export RUNTIME_REGISTRY_URL=https://registry.example.com
# Sign-in: your deployment's Supabase project, or a local `supabase start`.
export RUNTIME_SUPABASE_URL=https://<project>.supabase.co
export RUNTIME_SUPABASE_ANON_KEY=<anon key>
export CAIRNLY_MESH_SECRET=dev-mesh-secret-CHANGE-ME
```

The `RUNTIME_*` fields above only configure the runtime's gateway, registry and
Supabase calls. The desktop "Chat mode" additionally embeds the hosted **web-client** in
a webview, read from `WEB_CLIENT_URL` (or `CAIRNLY_WEB_CLIENT_URL`) on the desktop
process. Set it too, or it falls back to `http://127.0.0.1:3000` and Chat mode
fails with "Hosted chat unavailable / ERR_CONNECTION_REFUSED":

```bash
export WEB_CLIENT_URL=https://cairnly.example.com
```

## Web-Client Settings

For web-client development, use the BFF fields:

```bash
export API_GATEWAY_URL=https://gateway.example.com
export REGISTRY_URL=https://registry.example.com
export SUPABASE_URL=https://<project>.supabase.co
export SUPABASE_ANON_KEY=<anon key>
export CAIRNLY_MESH_SECRET=dev-mesh-secret-CHANGE-ME
```

Use `dev-mesh-secret-CHANGE-ME` for the default local/hosted development
setup. Gateway calls fail with mesh errors if the local surface and target
environment use different `CAIRNLY_MESH_SECRET` values. Sign-in against a hosted
Supabase project also needs the local callback (for example
`http://127.0.0.1:5001/api/auth/callback`) in that project's redirect allow-list.

## When Not To Use Hosted Dependencies

Start the local service instead when the task changes:

- sign-in, callback, OAuth provider, sign-up gate or session behavior (run
  [local Supabase](supabase.md))
- api-gateway routes, auth validation, or mesh headers
- registry service-map behavior
- marketplace catalog writes or catalog API contracts
- agent-service or worker execution behavior
