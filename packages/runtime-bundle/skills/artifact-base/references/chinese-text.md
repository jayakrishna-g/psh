# Chinese text

For an artifact in Chinese, or one that mixes Chinese and English. Most people
who read these artifacts read Chinese first; a page set with Latin habits looks
foreign to them. A Chinese character fills its whole em square, so it reads
larger and darker than Latin at the same size, needs more line height, and has
no italics or capitals to lean on.

## Language and fonts

- Mark the language: `<html lang="zh-CN">` on a page, `lang="zh-CN"` on the
  root element of a component (`zh-TW` or `zh-HK` for traditional characters).
  The browser then picks the right glyph forms.
- List a Latin face first so letters and digits keep it, then each platform's
  Chinese face. Windows has no PingFang, and without Microsoft YaHei in the
  stack it can fall back to SimSun, a thin serif; Linux has Noto Sans CJK:
  `ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", sans-serif`.
- Serif, for a formal or literary register:
  `"Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC", "SimSun", serif`.
- Web fonts from Google Fonts load only the characters the artifact uses:
  `Noto Sans SC` and `Noto Serif SC` (variable weights) for text. Display faces,
  for a headline or a section number only, chosen for the subject:
  `ZCOOL XiaoWei` (refined, literary), `ZCOOL QingKe HuangYou` (bold,
  condensed, signboard), `Ma Shan Zheng` (brush calligraphy), `Long Cang`,
  `Zhi Mang Xing` and `Liu Jian Mao Cao` (handwriting, for a personal or
  cultural note). Never a display face for body text.
- A Latin web face beside a Chinese one: check their weights look alike side by
  side.

## Setting

- **Line height:** about 1.75 to 1.9 for paragraphs on a page, 1.5 to 1.6 for
  body text on a slide or in a table cell, about 1.25 to 1.35 for headings.
  Latin display leading (`leading-none`, 1.0) makes Chinese lines touch,
  except in a short stacked poster headline meant to read as one block.
- **Line length:** about 35 to 45 characters for reading text.
- **Size:** Chinese strokes blur sooner than Latin letters: the smallest text
  must still read with Chinese in it, at weight 400 to 500, never light. Thin
  weights (100 to 300) only at display sizes.
- **Characters per line ≈ box width ÷ font size**, since each character is
  about one em wide. Work out a headline's size from its longest line and the
  box it sits in; when it will not fit, shorten the line before shrinking it.
- **No italics:** Chinese fonts have none, so the browser slants the glyphs.
  Emphasise with weight (500 to 600) or the accent colour; for a word or two,
  `text-emphasis: filled dot` (着重号).
- **Weight:** 600 for bold in running text; 700 to 900 clogs the strokes at
  body size. A large heavy Chinese title looks darker than the same title in
  English: drop one weight step if it dominates.
- **No letter-spacing** on running text or heavy titles, and never negative
  (no `tracking-tight`). A short headline in a light weight may take open
  tracking (0.1 to 0.2em). Spaced-out capital labels have no Chinese
  equivalent: set the label at normal spacing, or drop it.
- **Paragraphs** separated by space. A two-character first-line indent
  (`text-indent: 2em`) suits only a formal, print-first document, and then
  without the space between paragraphs.

## Line breaks

- `text-wrap: balance` (`text-balance`) evens heading lines. Check that no
  line ends with one lone character; if one does, shorten the text or break it
  between phrases (`<br>`, or each phrase in an `inline-block` span), never
  inside a word.
- Never `word-break: keep-all` (`break-keep`) on Chinese body text: with no
  spaces to break at, whole sentences refuse to wrap and run off the page or
  slide.
- Names, dates and amounts that must not split go in a `white-space: nowrap`
  span.

## Punctuation, numbers and dates

- Full-width punctuation in Chinese sentences: ，。、：；！？“”（）《》.
  Half-width only inside English text or code. No closing 。 on a title or
  headline.
- A space between Chinese and Latin words ("使用 React 构建"), none next to
  full-width punctuation. Desktop's renderer does not add it for you.
- A number stays with its unit and sign (18%, ¥1,280, 3.2万).
- Format with `Intl` in `zh-CN`: `notation: 'compact'` gives 1.2万 and 3.4亿;
  `style: 'currency', currency: 'CNY'` gives ¥1,280.00 (¥18万 when compact);
  `dateStyle: 'long'` gives 2026年10月17日, `{ year: 'numeric', month: 'short' }`
  2026年10月. Date ranges read 10月25日—26日. Weeks start on Monday.
- Sort Chinese names with `new Intl.Collator('zh-CN').compare` (pinyin order:
  北京, 广州, 杭州, 上海, 深圳), not the default code-point sort.

## Words

- Product names, code and established terms stay as they are (Skills, API,
  React). Pick one name for each thing and keep it everywhere, notes and
  captions included: do not alternate between the Chinese and English names,
  or translate half a term.
- Write in the user's language. Quote a source in its own language, with a
  translation when the reader needs one.

## By kind

- **Reports and pages:** the reports skeleton already carries the font stack,
  the `html:lang(zh)` line height and a column of about 40 characters. Table
  headers short and on one line (`white-space: nowrap` on `th`).
- **Slides:** claim titles run about 16 to 24 characters (the Chinese for "at
  most about 12 words"), in one or two lines. Hero lines are a few characters
  and can take a much larger size than a sentence. Speaker notes in the deck's
  language, written to be said.
- **Posters:** the "at most 6 words" headline is about 4 to 10 characters.
  A column of characters (`writing-mode: vertical-rl`) reads as traditional,
  calm or ceremonial and frees the width for an image or a field of colour;
  columns read top to bottom, right to left. Set a two-digit number in a column
  upright with `text-combine-upright: all`, and keep longer Latin text out of
  it. In a bilingual poster the Chinese headline leads and the English line
  sits under it, clearly smaller. Judge details at the size the poster is
  seen: a social post shows at about a third of its canvas width on a phone.
- **Dashboards and tools:** labels and table cells at `text-sm` or larger,
  `text-xs` only for axis ticks of plain digits; `leading-normal` or looser.
  A category axis needs `width` ≈ characters × tick font size + 12; long names
  go on horizontal bars, never rotated ticks. Keep tick and legend labels to
  about six characters, the full name in a `title` or the table. Buttons name
  their result in two to four characters (计算, 重置筛选), and the result echoes
  the verb (已计算).
