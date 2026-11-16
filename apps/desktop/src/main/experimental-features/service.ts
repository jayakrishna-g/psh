import type Store from 'electron-store';
import {
  isExperimentalFeatureId,
  normalizeExperimentalFeatures,
  type ExperimentalFeatureId,
  type ExperimentalFeaturesSnapshot,
} from '../../shared/experimental-features.js';
import type { DesktopStoreSchema } from '../config/store.js';

export class ExperimentalFeaturesService {
  private readonly store: Store<DesktopStoreSchema>;

  constructor(store: Store<DesktopStoreSchema>) {
    this.store = store;
    this.store.set(
      'experimentalFeatures',
      normalizeExperimentalFeatures(this.store.get('experimentalFeatures')),
    );
  }

  getSnapshot(): ExperimentalFeaturesSnapshot {
    return normalizeExperimentalFeatures(this.store.get('experimentalFeatures'));
  }

  isEnabled(id: ExperimentalFeatureId): boolean {
    return this.getSnapshot()[id];
  }

  setEnabled(id: ExperimentalFeatureId, enabled: boolean): ExperimentalFeaturesSnapshot {
    if (!isExperimentalFeatureId(id)) {
      throw new Error(`Unknown experimental feature: ${String(id)}`);
    }
    const current = this.getSnapshot();
    if (current[id] === enabled) return current;
    const next = { ...current, [id]: enabled };
    this.store.set('experimentalFeatures', next);
    return next;
  }

  assertEnabled(id: ExperimentalFeatureId): void {
    if (!this.isEnabled(id)) {
      throw new Error(`Experimental feature is disabled: ${id}`);
    }
  }
}
