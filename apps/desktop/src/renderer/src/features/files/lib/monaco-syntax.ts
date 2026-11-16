/**
 * Monaco syntax colours from a TextMate (VS Code / Shiki) theme, so the file
 * editor highlights code as chat code blocks and diffs do (Pierre). Monaco's
 * Monarch tokenizers name tokens their own way (`type.identifier`,
 * `string.key.json`), so each is looked up by the TextMate scopes it stands
 * for, most specific first.
 */

type TokenSettings = { foreground?: string; fontStyle?: string };
type TextMateTheme = {
  tokenColors?: ReadonlyArray<{ scope?: string | readonly string[]; settings?: TokenSettings }>;
};

export type MonacoTokenRule = { token: string; foreground?: string; fontStyle?: string };

// Monarch token → the TextMate scopes it stands for, in order of preference.
const MONARCH_SCOPES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['comment', ['comment']],
  ['comment.doc', ['comment.block.documentation', 'comment']],
  ['keyword', ['keyword.control', 'keyword', 'storage.type']],
  ['string', ['string']],
  ['string.escape', ['constant.character.escape']],
  ['string.key.json', ['support.type.property-name.json', 'support.type.property-name']],
  ['string.value.json', ['string']],
  ['string.link', ['markup.underline.link']],
  ['number', ['constant.numeric']],
  ['regexp', ['string.regexp']],
  ['type', ['entity.name.type', 'support.type']],
  ['type.identifier', ['entity.name.type', 'support.type']],
  ['identifier', ['variable.other.readwrite', 'variable']],
  ['variable', ['variable']],
  ['variable.predefined', ['variable.language']],
  ['constant', ['constant.language']],
  ['predefined', ['support.function']],
  ['annotation', ['meta.decorator', 'entity.name.function.decorator']],
  ['delimiter', ['punctuation']],
  ['operator', ['keyword.operator']],
  ['tag', ['entity.name.tag']],
  ['metatag', ['punctuation.definition.tag', 'entity.name.tag']],
  ['attribute.name', ['entity.other.attribute-name']],
  ['attribute.value', ['string']],
  ['key', ['support.type.property-name', 'variable.other.property']],
  ['emphasis', ['markup.italic']],
  ['strong', ['markup.bold']],
];

/**
 * The theme's settings for a TextMate scope: the entry whose selector is the
 * longest prefix of the scope, the later entry on a tie, as VS Code ranks
 * them. Descendant selectors (`a b`) need a scope stack and are skipped.
 */
function settingsForScope(theme: TextMateTheme, scope: string): TokenSettings | undefined {
  let best: TokenSettings | undefined;
  let bestLength = -1;
  for (const entry of theme.tokenColors ?? []) {
    if (!entry.settings?.foreground && !entry.settings?.fontStyle) continue;
    const scopes = typeof entry.scope === 'string' ? entry.scope.split(',') : (entry.scope ?? []);
    for (const raw of scopes) {
      const selector = raw.trim();
      if (!selector || selector.includes(' ')) continue;
      const matches = scope === selector || scope.startsWith(`${selector}.`);
      if (matches && selector.length >= bestLength) {
        best = entry.settings;
        bestLength = selector.length;
      }
    }
  }
  return best;
}

/** Monaco `rules` for a TextMate theme; tokens it does not colour are left out. */
export function monacoRulesFromTextMate(theme: TextMateTheme): MonacoTokenRule[] {
  const rules: MonacoTokenRule[] = [];
  for (const [token, scopes] of MONARCH_SCOPES) {
    let settings: TokenSettings | undefined;
    for (const scope of scopes) {
      settings = settingsForScope(theme, scope);
      if (settings) break;
    }
    if (!settings) continue;
    const rule: MonacoTokenRule = { token };
    // Monaco takes colours without the leading `#`.
    if (settings.foreground) rule.foreground = settings.foreground.replace(/^#/, '');
    if (settings.fontStyle) rule.fontStyle = settings.fontStyle;
    rules.push(rule);
  }
  return rules;
}
