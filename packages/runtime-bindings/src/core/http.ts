import ky from 'ky';
import { runtimeProcessContext } from './runtime-context.js';

/** Configure the host transport once per JS realm; renderers/CLI use native fetch. */
export function configureRuntimeFetch(fetchImpl: typeof fetch | undefined): void {
  runtimeProcessContext().fetchImpl = fetchImpl;
}

/** Resolve per call so already-created clients observe the host transport. */
export const runtimeFetch: typeof fetch = (input, init) =>
  (runtimeProcessContext().fetchImpl ?? globalThis.fetch)(input, init);

/** Raw HTTP policy: callers retain status handling, deadlines and retry ownership. */
export const httpResponse = ky.create({
  fetch: runtimeFetch,
  retry: 0,
  timeout: false,
  throwHttpErrors: false,
});

export const httpFetch: typeof fetch = (input, init) => httpResponse(input, init);
