import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { DesktopMcpToolName } from '../../../../shared/desktop-mcp-types.js';
import { isRecord } from '../../../../shared/object-guards.js';

type BrowserScreenshotPayload = {
  browserId: string;
  screenshot: {
    dataUrl: string;
  };
};

export function desktopToolResult(
  toolName: DesktopMcpToolName,
  payload: unknown,
): CallToolResult {
  if (toolName === 'browser_screenshot') {
    return browserScreenshotToolResult(payload);
  }
  if (toolName === 'artifact_render') {
    return artifactRenderToolResult(payload);
  }

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: structuredPayload(payload),
  };
}

function browserScreenshotToolResult(payload: unknown): CallToolResult {
  if (!isBrowserScreenshotPayload(payload)) {
    throw new Error('Desktop browser screenshot returned an invalid payload.');
  }

  const image = parseDataUrlImage(payload.screenshot.dataUrl);
  return {
    content: [
      {
        type: 'text',
        text: `Captured screenshot for browser tab ${payload.browserId}.`,
      },
      {
        type: 'image',
        data: image.data,
        mimeType: image.mimeType,
      },
    ],
    structuredContent: {
      browserId: payload.browserId,
      mimeType: image.mimeType,
    },
  };
}

/**
 * The render report as JSON text, then the screenshot when there is one. With
 * an image part present pydantic-ai drops `structuredContent`, so the report
 * travels as text and the runtime parses it back.
 */
function artifactRenderToolResult(payload: unknown): CallToolResult {
  if (!isRecord(payload) || !isRecord(payload.report)) {
    throw new Error('Desktop artifact render returned an invalid payload.');
  }
  const content: CallToolResult['content'] = [{ type: 'text', text: JSON.stringify(payload.report) }];
  if (isRecord(payload.screenshot) && typeof payload.screenshot.dataUrl === 'string') {
    const image = parseDataUrlImage(payload.screenshot.dataUrl);
    content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
  }
  return { content };
}

function parseDataUrlImage(dataUrl: string): { data: string; mimeType: string } {
  const commaIndex = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || commaIndex < 0) {
    throw new Error('Desktop screenshot did not return an image data URL.');
  }

  const metadata = dataUrl.slice('data:'.length, commaIndex);
  const data = dataUrl.slice(commaIndex + 1).replace(/\s/g, '');
  const [rawMimeType, ...flags] = metadata.split(';');
  const mimeType = rawMimeType || 'image/png';

  if (!mimeType.startsWith('image/')) {
    throw new Error(`Desktop screenshot returned non-image content: ${mimeType}`);
  }
  if (!flags.includes('base64')) {
    throw new Error('Desktop screenshot data URL is not base64 encoded.');
  }
  if (!data) {
    throw new Error('Desktop screenshot returned empty image data.');
  }

  return { data, mimeType };
}

function structuredPayload(payload: unknown): Record<string, unknown> {
  if (isRecord(payload)) {
    return payload;
  }
  return { result: payload };
}

function isBrowserScreenshotPayload(value: unknown): value is BrowserScreenshotPayload {
  if (!isRecord(value) || typeof value.browserId !== 'string') {
    return false;
  }
  if (!isRecord(value.screenshot)) {
    return false;
  }
  return typeof value.screenshot.dataUrl === 'string';
}
