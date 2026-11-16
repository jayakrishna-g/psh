import { Briefcase, Code2, FlaskConical, Globe, Monitor, Rocket, Server, Terminal } from 'lucide-react';
import type { SpaceIcon as SpaceIconName } from '@shared/space-types';

const icons = { monitor: Monitor, server: Server, terminal: Terminal, code: Code2, globe: Globe, rocket: Rocket, flask: FlaskConical, briefcase: Briefcase };

export function SpaceIcon({ name, className, strokeWidth }: { name: SpaceIconName; className?: string; strokeWidth?: number }) {
  const Icon = icons[name] ?? Monitor;
  return <Icon className={className} strokeWidth={strokeWidth} aria-hidden />;
}
