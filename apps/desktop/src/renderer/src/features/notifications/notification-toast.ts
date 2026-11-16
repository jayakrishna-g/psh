import type React from 'react';
import { publishToast, type NotificationToastOptions } from './notification-store';

type NotificationOptions = NotificationToastOptions;

export const notify = {
  success(message: React.ReactNode, options?: NotificationOptions) {
    return publishToast('success', message, options);
  },
  info(message: React.ReactNode, options?: NotificationOptions) {
    return publishToast('info', message, options);
  },
  warning(message: React.ReactNode, options?: NotificationOptions) {
    return publishToast('warning', message, options);
  },
  danger(message: React.ReactNode, options?: NotificationOptions) {
    return publishToast('danger', message, options);
  },
};
