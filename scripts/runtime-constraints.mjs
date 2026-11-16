function exactConstraintVersion(source, packageName) {
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return source.match(new RegExp(`^${escaped}==([^\\s;]+)`, 'im'))?.[1] ?? null;
}

export function assertFastMcpPackageAlignment(source, label = 'runtime constraints') {
  const fastmcpVersion = exactConstraintVersion(source, 'fastmcp');
  const slimVersion = exactConstraintVersion(source, 'fastmcp-slim');
  if (!fastmcpVersion || !slimVersion) {
    throw new Error(`${label} must pin both fastmcp and fastmcp-slim`);
  }

  const versionParts = fastmcpVersion.match(/^(\d+)\.(\d+)(?:\.|$)/);
  const postSplit = versionParts
    && (Number(versionParts[1]) > 3 || (Number(versionParts[1]) === 3 && Number(versionParts[2]) >= 3));
  if (!postSplit) {
    throw new Error(`${label} pins pre-split fastmcp==${fastmcpVersion}; require fastmcp>=3.3`);
  }
  if (fastmcpVersion !== slimVersion) {
    throw new Error(
      `${label} mixes fastmcp==${fastmcpVersion} with fastmcp-slim==${slimVersion}; versions must match`,
    );
  }
}
