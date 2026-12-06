// The app's earlier names, newest first: briefly Cairnly, before that Zod.
const EARLIER_BRANDS = ['Cairnly', 'Zod'] as const;

/** What this app was called before: "psh Dev" was "Cairnly Dev", then "Zod Dev". */
export function earlierAppNames(appName: string): string[] {
  return EARLIER_BRANDS.map((brand) => appName.replace(/psh/g, brand));
}
