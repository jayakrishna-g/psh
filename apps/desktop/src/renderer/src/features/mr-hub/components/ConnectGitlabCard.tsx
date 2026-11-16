import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { useActiveSpace } from '@/providers/space-provider';
import { Button } from '@/ui/button';
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from '@/ui/card';

export function ConnectGitlabCard() {
  const { activeSpace } = useActiveSpace();
  const navigate = useNavigate();
  const { t } = useTranslation('settings');
  return <div className="flex flex-1 items-center justify-center px-6">
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle>{t('integration_gitlab_setup', { name: activeSpace.name })}</CardTitle>
        <CardDescription>{t('integration_gitlab_setup_description', { name: activeSpace.name })}</CardDescription>
      </CardHeader>
      <CardFooter>
        <Button aria-label={t('integration_gitlab_setup', { name: activeSpace.name })}
          onClick={() => void navigate({ to: '/settings', search: { section: 'integrations' } })}>
          {t('integration_open_settings')}
        </Button>
      </CardFooter>
    </Card>
  </div>;
}
