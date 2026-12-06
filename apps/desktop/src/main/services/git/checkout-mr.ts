import type { GitMrCheckoutRequest } from 'cairnly-runtime-bindings/git';
import type { RuntimeHostGitTransport } from './runtime.js';
import type { SpaceRuntimeOwner } from '../../../shared/space-types.js';

export type CheckoutMrRequest = Omit<GitMrCheckoutRequest, 'legacyRoot'> & { owner: SpaceRuntimeOwner };

/** Runtime owns cache discovery, Git execution, registration and safe removal. */
export class MrCheckoutService {
  constructor(private readonly runtime: RuntimeHostGitTransport, private readonly legacyLocalRoot: string) {}

  async start(request: CheckoutMrRequest, hostId?: string) {
    const { owner, ...checkout } = request;
    const { client, isCurrent } = await this.runtime.ownedClient(owner, hostId);
    if (!isCurrent()) throw new Error('Checkout target was superseded. Refresh this Space and try again.');
    const result = await client.startCheckout({ ...checkout, legacyRoot: hostId ? undefined : this.legacyLocalRoot });
    if (!isCurrent()) throw new Error('Checkout completed on the original runtime. Refresh that Space to find it.');
    return result;
  }
  async list(hostId?: string, cloneUrl?: string) {
    const client = await this.runtime.client(hostId);
    return client.checkouts({ cloneUrl, legacyRoot: hostId ? undefined : this.legacyLocalRoot });
  }
  async cleanup(checkoutId: string, hostId: string | undefined, owner: SpaceRuntimeOwner) {
    const { client, isCurrent } = await this.runtime.ownedClient(owner, hostId);
    if (!isCurrent()) throw new Error('Checkout removal target was superseded. Refresh this Space and try again.');
    await client.removeCheckout({ checkoutId, legacyRoot: hostId ? undefined : this.legacyLocalRoot });
    if (!isCurrent()) throw new Error('Checkout removal completed on the original runtime. Refresh that Space to see its current state.');
  }
}
