import type { ComposerScratchReference } from '../composer/nodes/ComposerScratchRefNode';

export type ScratchReferencePresenceTransition = {
  reference: ComposerScratchReference;
  present: boolean;
};

type PresenceEntry = {
  count: number;
  reference: ComposerScratchReference;
};

export function scratchReferenceIdentity(reference: ComposerScratchReference): string {
  return JSON.stringify([
    reference.draftId,
    reference.ref.scratchType,
    reference.ref.refId,
  ]);
}

/**
 * Tracks identity presence independently from Lexical node keys.
 *
 * A reference can temporarily have multiple nodes because of paste, undo, or
 * editor transforms. Runtime state changes only when the document crosses
 * between zero and one-or-more occurrences for an identity.
 */
export class ScratchReferencePresenceTracker {
  private entries = new Map<string, PresenceEntry>();

  reconcile(
    references: readonly ComposerScratchReference[],
  ): ScratchReferencePresenceTransition[] {
    const next = new Map<string, PresenceEntry>();
    for (const reference of references) {
      const identity = scratchReferenceIdentity(reference);
      const existing = next.get(identity);
      if (existing) {
        existing.count += 1;
      } else {
        next.set(identity, { count: 1, reference });
      }
    }

    const transitions: ScratchReferencePresenceTransition[] = [];
    for (const [identity, entry] of this.entries) {
      if (!next.has(identity)) {
        transitions.push({ reference: entry.reference, present: false });
      }
    }
    for (const [identity, entry] of next) {
      if (!this.entries.has(identity)) {
        transitions.push({ reference: entry.reference, present: true });
      }
    }
    this.entries = next;
    return transitions;
  }

  presentIdentities(): Set<string> {
    return new Set(this.entries.keys());
  }
}

/** Serialize metadata transitions so a fast remove→undo cannot restore first. */
export class ScratchReferenceTransitionQueue {
  private tails = new Map<string, Promise<void>>();

  enqueue(
    transition: ScratchReferencePresenceTransition,
    run: (transition: ScratchReferencePresenceTransition) => Promise<void>,
  ): Promise<void> {
    const identity = scratchReferenceIdentity(transition.reference);
    const previous = this.tails.get(identity) ?? Promise.resolve();
    const operation = previous.then(() => run(transition));
    const tail = operation.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(identity, tail);
    void tail.then(() => {
      if (this.tails.get(identity) === tail) this.tails.delete(identity);
    });
    return operation;
  }

  async waitForIdle(): Promise<void> {
    while (this.tails.size > 0) {
      await Promise.all(this.tails.values());
    }
  }
}
