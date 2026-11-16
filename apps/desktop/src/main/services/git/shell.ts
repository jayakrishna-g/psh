export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function toRemoteCommand(command: string, args: string[]): string {
  return [command, ...args].map(shellQuote).join(' ');
}

