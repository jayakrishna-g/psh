# Connecting to psh Cloud

psh works without psh Cloud. Connect it only when you are working on a feature
that uses it: sign-in, models served through the psh Gateway, the marketplace
catalog, or shared chats. The URLs below are placeholders for your own
deployment.

## Runtime settings

Set these in `.env.local` or in your environment before starting the runtime:

```bash
RUNTIME_API_GATEWAY_URL=https://gateway.example.com
RUNTIME_REGISTRY_URL=https://registry.example.com
# Sign-in: a Supabase project, or a local `supabase start`.
RUNTIME_SUPABASE_URL=https://<project>.supabase.co
RUNTIME_SUPABASE_ANON_KEY=<anon key>
PSH_MESH_SECRET=dev-mesh-secret-CHANGE-ME
```

`PSH_MESH_SECRET` must match the deployment the runtime calls; a mismatch
shows up as mesh errors on gateway calls. Sign-in also needs the runtime's
local callback, for example `http://127.0.0.1:5001/api/auth/callback`, in the
Supabase project's redirect allow-list.

## Desktop settings

The desktop's Chat mode shows the psh Cloud web client in a webview. Set its
URL on the desktop process with `WEB_CLIENT_URL` (or `PSH_WEB_CLIENT_URL`).
Without it, the URL falls back to `http://127.0.0.1:3000`. If nothing is
running there, Chat mode shows "Hosted chat unavailable".

```bash
WEB_CLIENT_URL=https://psh.example.com
```

The CLI and the VS Code extension never call psh Cloud directly; they go
through the runtime.
