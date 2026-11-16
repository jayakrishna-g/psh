import { Subject, type Observable } from 'rxjs';

import type { NotificationEvent } from '@shared/notification-events';

export interface NotificationBus {
  readonly events$: Observable<NotificationEvent>;
  publish(event: NotificationEvent): void;
}

export function createNotificationBus(): NotificationBus {
  const subject = new Subject<NotificationEvent>();
  return {
    events$: subject.asObservable(),
    publish: (event) => subject.next(event),
  };
}

export const notificationBus = createNotificationBus();
