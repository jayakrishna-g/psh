import { Subscription } from 'rxjs';

import { registerActivityStoreConsumer } from './consumers/activity-store-consumer';
import { registerElectronNotificationConsumer } from './consumers/electron-notification-consumer';
import { notificationBus, type NotificationBus } from './notification-bus';

export function initializeNotificationConsumers(
  bus: NotificationBus = notificationBus,
  { native = true }: { native?: boolean } = {},
): () => void {
  const subscriptions = new Subscription();
  subscriptions.add(registerActivityStoreConsumer(bus));
  if (native) subscriptions.add(registerElectronNotificationConsumer(bus));
  return () => subscriptions.unsubscribe();
}
