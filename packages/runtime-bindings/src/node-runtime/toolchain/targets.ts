export const SUPPORTED_TOOLCHAIN_TARGETS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'linux-arm64',
  'win32-x64',
  'win32-arm64',
] as const;

export type ToolchainTarget = typeof SUPPORTED_TOOLCHAIN_TARGETS[number];

export type ToolchainTargetParts = {
  platform: string;
  arch: string;
};

const SUPPORTED = new Set<string>(SUPPORTED_TOOLCHAIN_TARGETS);

export function parseToolchainTarget(value: string | null | undefined): ToolchainTargetParts | null {
  if (!value || !SUPPORTED.has(value)) return null;
  const dashAt = value.indexOf('-');
  return {
    platform: value.slice(0, dashAt),
    arch: value.slice(dashAt + 1),
  };
}

export function isToolchainTarget(value: string | null | undefined): value is ToolchainTarget {
  return parseToolchainTarget(value) !== null;
}

export function formatToolchainTarget(platform: string, arch: string): string {
  return `${platform}-${arch}`;
}

export function currentToolchainTarget(
  platform: NodeJS.Platform | string = process.platform,
  arch: NodeJS.Architecture | string = process.arch,
): ToolchainTarget | null {
  const target = formatToolchainTarget(platform, arch);
  return isToolchainTarget(target) ? target : null;
}

export function currentToolchainTargetString(
  platform: NodeJS.Platform | string = process.platform,
  arch: NodeJS.Architecture | string = process.arch,
): ToolchainTarget {
  const target = currentToolchainTarget(platform, arch);
  if (!target) throw new Error(`Unsupported toolchain target: ${formatToolchainTarget(platform, arch)}`);
  return target;
}

export function splitToolchainTarget(target: string): ToolchainTargetParts {
  const parts = parseToolchainTarget(target);
  if (!parts) throw new Error(`Unsupported toolchain target: ${target}`);
  return parts;
}
