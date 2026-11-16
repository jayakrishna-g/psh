export type AppLifecycleNotificationKind = 'app-updated';

export type AppLifecycleNotification = {
  id: string;
  kind: AppLifecycleNotificationKind;
  version: string;
  createdAt: string;
};
