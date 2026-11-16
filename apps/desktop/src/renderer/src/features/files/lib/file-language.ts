/** Filename presented to Pierre for syntax-language inference. */
export function fileNameForSyntaxHighlighting(path: string): string {
  const segments = path.replace(/\\/g, '/').split('/');
  return segments[segments.length - 1] || path;
}
