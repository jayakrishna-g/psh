export function isRequestForRuntime(requestUrl: string, runtimeUrl: string | null): boolean {
  if (!runtimeUrl) return false;
  try {
    return new URL(requestUrl).origin === new URL(runtimeUrl).origin;
  } catch {
    return false;
  }
}
