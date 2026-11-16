type Disposable = {
  dispose(): void;
};

type ActivePanelSource<Panel> = {
  readonly activePanel: Panel | undefined;
  onDidActivePanelChange(listener: (panel: Panel | undefined) => void): Disposable;
};

export function registerActivePanelSync<Panel>(
  source: ActivePanelSource<Panel>,
  sync: (panel: Panel | undefined) => void,
): () => void {
  const disposable = source.onDidActivePanelChange(sync);
  sync(source.activePanel);
  return () => disposable.dispose();
}
