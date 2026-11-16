# Test Layout

Tests are grouped by the package boundary they protect:

- `auth/`: shared authentication flow helpers.
- `catalog/`: catalog discovery, workspace config lookup, and tool inventory.
- `chat/`: chat history and chat operation contracts.
- `composer/`: modes, model selection, context indicator, slash suggestions, and utility commands.
- `controllers/`: runtime/auth controllers over the shared wire bus.
- `contracts/`: cross-client runtime parity contracts.
- `http/`: runtime HTTP transport and normalized API responses.
- `node-runtime/`: Node-only runtime bootstrap, binary lookup, CLI adapter, supervision, managed toolchain, and compatibility checks.
- `state/`: query keys, lifecycle helpers, view state, wire bus, mutations, and workspace session identity.
- `streaming/`: approval/question helpers, Socket.IO stream state, structured transcript building, sub-agent state, and tool labels.
