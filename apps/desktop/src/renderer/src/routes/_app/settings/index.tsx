import { createFileRoute } from '@tanstack/react-router';
// `validateSearch` stays in the startup bundle when the route's component is
// split out, and so does every module it imports. Take the section check from
// its own small module: importing it from SettingsPage brought the whole
// Settings page (Markdown, Mermaid, the SSH terminal) into startup.
import { isSettingsSection, type SettingsSection } from '@shared/settings-sections';
import { SettingsPage } from '@/features/settings/components/SettingsPage';

type SettingsSearch = {
  section?: SettingsSection;
};

export const Route = createFileRoute('/_app/settings/')({
  validateSearch: (search: Record<string, unknown>): SettingsSearch => ({
    section: isSettingsSection(search.section) ? search.section : undefined,
  }),
  component: function SettingsRoute() {
    const search = Route.useSearch();
    return <SettingsPage initialSection={search.section} />;
  },
});
