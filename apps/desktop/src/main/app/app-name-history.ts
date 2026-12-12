// The app's earlier names, newest first.
const EARLIER_BRANDS = ['Cairnly'] as const;

/** What this app was called before: "psh Dev" was "Cairnly Dev". */
export function earlierAppNames(appName: string): string[] {
  return EARLIER_BRANDS.map((brand) => appName.replace(/psh/g, brand));
}
