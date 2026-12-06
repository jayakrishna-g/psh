export const DESKTOP_MCP_SERVER_ID = 'desktop_mcp';
export const DESKTOP_MCP_SERVER_NAME = 'cairnly-desktop-mcp';
export const DESKTOP_MCP_PATH = '/mcp';
export const DESKTOP_MCP_CANCEL_PATH = '/mcp/cancel';
export const CAIRNLY_DESKTOP_MCP_URL_ENV = 'CAIRNLY_DESKTOP_MCP_URL';
export const CAIRNLY_DESKTOP_MCP_TOKEN_ENV = 'CAIRNLY_DESKTOP_MCP_TOKEN';
export const CAIRNLY_DESKTOP_MCP_PORT_ENV = 'CAIRNLY_DESKTOP_MCP_PORT';
export const CAIRNLY_DESKTOP_MCP_HOST_ENV = 'CAIRNLY_DESKTOP_MCP_HOST';

export type DesktopMcpContext = {
  workspaceId?: string;
  chatId?: string;
};

export type DesktopMcpToolName =
  | 'desktop_ping'
  | 'desktop_echo'
  | 'desktop_sleep'
  | 'browser_list_tabs'
  | 'browser_open_tab'
  | 'browser_select_tab'
  | 'browser_close_tab'
  | 'browser_navigate'
  | 'browser_navigate_back'
  | 'browser_navigate_forward'
  | 'browser_handle_dialog'
  | 'browser_select_option'
  | 'browser_fill_form'
  | 'browser_resize'
  | 'browser_console_messages'
  | 'browser_network_requests'
  | 'browser_inspect_element'
  | 'browser_screenshot'
  | 'browser_snapshot'
  | 'browser_find'
  | 'browser_query'
  | 'browser_click'
  | 'browser_type'
  | 'browser_scroll'
  | 'browser_press_key'
  | 'browser_wait_for'
  | 'artifact_render';

export type DesktopMcpToolRequest = {
  type: 'tool-request';
  requestId: string;
  toolName: DesktopMcpToolName;
  input: unknown;
  context: DesktopMcpContext;
};

export type DesktopMcpCancelRequest = {
  type: 'cancel-request';
  requestId: string;
  context: DesktopMcpContext;
};

export type DesktopMcpToolResponse =
  | {
      type: 'tool-response';
      requestId: string;
      ok: true;
      result: unknown;
    }
  | {
      type: 'tool-response';
      requestId: string;
      ok: false;
      error: string;
    };

export type DesktopMcpCancelResponse = {
  type: 'cancel-response';
  requestId: string;
  ok: true;
  abortedCount: number;
} | {
  type: 'cancel-response';
  requestId: string;
  ok: false;
  error: string;
};

export type DesktopMcpReadyMessage = {
  type: 'ready';
  url: string;
};

export type DesktopMcpChildMessage =
  | DesktopMcpToolRequest
  | DesktopMcpCancelRequest
  | DesktopMcpReadyMessage;
export type DesktopMcpParentMessage = DesktopMcpToolResponse | DesktopMcpCancelResponse;
