import { BrowserPanel } from './BrowserPanel';

export type BrowserSurfaceHostProps = {
  browserId: string;
  surfaceId: string;
  paneId: string;
  workspaceId: string;
  chatId: string;
  initialUrl?: string;
  surfaceVisible?: boolean;
  layoutRevision?: number;
  onUrlChange?: (url: string) => void;
  onTitleChange?: (title: string) => void;
  onFaviconChange?: (faviconUrl: string | null) => void;
  onLoadingChange?: (loading: boolean) => void;
};

export function BrowserSurfaceHost(props: BrowserSurfaceHostProps) {
  return <BrowserPanel {...props} />;
}
