/**
 * The desktop MCP process's HTTP app: what the SDK's `createMcpExpressApp`
 * sets up (JSON bodies, DNS-rebinding protection for a loopback server), with
 * a body limit that fits the largest request it serves. `artifact_render`
 * carries an artifact (up to 2 MB) and its assets as `data:` URLs (up to
 * 25 MB, a third more in base64); Express's default of 100 KB turned away any
 * artifact with a real photo, and the runtime only saw the call time out.
 */

import express from 'express';
import { localhostHostValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';

export const DESKTOP_MCP_BODY_LIMIT = '40mb';

export function createDesktopMcpApp(): express.Express {
  const app = express();
  app.use(express.json({ limit: DESKTOP_MCP_BODY_LIMIT }));
  app.use(localhostHostValidation());
  return app;
}
