type HtmlViewerProps = {
  fileUrl: string;
  path: string;
  sandbox?: string;
};

const WORKSPACE_HTML_SANDBOX = 'allow-downloads allow-forms allow-modals allow-popups allow-same-origin allow-scripts';

/**
 * Render a workspace HTML document inside the Files pane. The iframe is
 * sandboxed from the desktop renderer while still allowing normal page
 * behavior and same-workspace relative assets through cairnly-file://.
 */
export function HtmlViewer({ fileUrl, path, sandbox = WORKSPACE_HTML_SANDBOX }: HtmlViewerProps) {
  return (
    <iframe
      src={fileUrl}
      title={path}
      className="min-h-0 w-full flex-1 border-0 bg-white"
      sandbox={sandbox}
      referrerPolicy="no-referrer"
    />
  );
}
