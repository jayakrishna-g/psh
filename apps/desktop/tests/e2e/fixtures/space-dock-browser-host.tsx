import React from 'react';
import { NativeSurfaceAnchor } from '../../../src/renderer/src/features/browser/components/NativeSurfaceAnchor';

// Replace Electron browser IPC/chrome, not the production browser panel's
// visibility or the production native-surface geometry/lifecycle.
export function BrowserSurfaceHost({ paneId, surfaceId, surfaceVisible }: any) {
  return <div style={{ height: 100, position: 'relative' }}>
    <NativeSurfaceAnchor surfaceId={surfaceId} rendererInstanceId={surfaceId} kind="browser" visible={surfaceVisible}
      onBounds={bounds => { (window as any).dockTest.bounds[paneId] = bounds; }}
      onDetach={() => { (window as any).dockTest.detached.push(paneId); }} />
  </div>;
}
