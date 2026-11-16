import { createFileRoute } from '@tanstack/react-router';
import { FloatingDesktopPet } from '@/features/desktop-pet/FloatingDesktopPet';

export const Route = createFileRoute('/pet')({ component: FloatingDesktopPet });
