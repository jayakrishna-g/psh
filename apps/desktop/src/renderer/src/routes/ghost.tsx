import { createFileRoute } from '@tanstack/react-router';
import { PetChatPanel } from '@/features/desktop-pet/PetChatPanel';

// Retain the historical route; production opens chat inside the shared /pet host.
export const Route = createFileRoute('/ghost')({ component: PetChatPanel });
