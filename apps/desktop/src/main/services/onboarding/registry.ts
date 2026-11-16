import type { OnboardingItemId } from '../../../shared/onboarding-types.js';
import type {
  OnboardingCapabilityService,
  OnboardingServiceContext,
  RegisteredOnboardingItem,
} from './types.js';
import { ONBOARDING_ITEMS, ONBOARDING_STEPS } from './definitions.js';
import { createAccountLoginService } from './services/account-login.js';
import { createRuntimeService } from './services/runtime.js';

export { ONBOARDING_ITEMS, ONBOARDING_STEPS } from './definitions.js';

export function createOnboardingServiceRegistry(
  context: OnboardingServiceContext,
): Map<OnboardingItemId, OnboardingCapabilityService> {
  const services: OnboardingCapabilityService[] = [
    createRuntimeService(context),
    createAccountLoginService(context),
  ];
  return new Map(services.map((service) => [service.itemId, service]));
}

export function createRegisteredOnboardingItems(
  context: OnboardingServiceContext,
): RegisteredOnboardingItem[] {
  const services = createOnboardingServiceRegistry(context);
  return ONBOARDING_ITEMS.map((definition) => {
    const service = services.get(definition.id);
    if (!service) {
      throw new Error(`Missing onboarding service for item "${definition.id}".`);
    }
    return { ...definition, service };
  });
}
