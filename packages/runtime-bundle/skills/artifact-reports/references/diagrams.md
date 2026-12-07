# Diagrams in a report

Draw a diagram when the point is a relationship that prose cannot carry: a
flow through stages, messages between parties, the layers a request passes
through, a structure that changed, parts inside parts, events in order. Not
for a list, for repeated fields (a table), for measured numbers (a chart:
[charts](charts.md)), or to decorate a section.

## Rules

- **One figure, one claim.** The caption states what the reader should see
  ("Every order now passes one validation step instead of four"), not what the
  figure is ("Order flow").
- **If it needs a paragraph to be understood, redraw it.** The labels, the
  grouping and the one highlighted part should carry the point.
- **At most about nine nodes.** More means two figures, or group the minor
  parts into one box.
- **The text's names.** Every label is the same word the text uses for that
  thing, and nothing appears that the text does not mention.
- **One reading direction.** Left to right for flows, top to bottom for time
  and for sequences between parties.
- **Encodings said once.** When shapes, line styles or colours mean
  something (solid: a call; dashed: async; red: the failure path), say so in a
  one-line legend under the title, and keep the same meaning in every figure of
  the report.
- **Colour for meaning only.** Neutral boxes and lines; the accent on the part
  the claim is about; red or amber only for failure or risk, never as the only
  cue.
- **Phone width.** At 390px a left-to-right flow of more than about four
  boxes becomes unreadable: draw it top to bottom, or split it.

## Patterns

| The point | Pattern | How |
|---|---|---|
| Steps or data moving through stages | Flow | Mermaid `flowchart LR` (or `TB` for long ones) |
| Messages between parties over time | Sequence | Mermaid `sequenceDiagram`; "before: six round trips, after: one" as two small ones |
| States and what moves between them | State | Mermaid `stateDiagram-v2` |
| A structure that changed | Before and after | Two figures side by side at the same scale and positions, so the change is the only difference; the changed parts in the accent, the before muted (not crossed out); stacked, before on top, on a phone |
| The layers a call crosses | Cross-section | Stacked horizontal bands in inline SVG or HTML: thin bands for layers that only pass the call on, a thick one for the layer that does the work |
| An interface as wide as what it hides | Mass diagram | Two rectangles per module: the interface's area and the implementation's; shallow when they are nearly equal |
| Parts within parts, ownership | Nested boxes | HTML or inline SVG boxes inside boxes, the owner's label on its edge |
| Dated events | Timeline | An HTML list on a line, dates aligned; Mermaid `gantt` for a schedule with durations |

Mix them: a report whose every figure looks the same reads as a template.

## Mermaid

Mermaid lays out graphs, sequences, states and schedules for you. Load it
from the allowed CDN once, at the end of the body, with colours and the font
taken from the page so it matches in light and dark:

```html
<!-- in the page's <style> -->
.mermaid { margin: 0; }
.mermaid .focus rect, .mermaid .focus polygon, .mermaid .focus path { stroke: var(--accent) !important; stroke-width: 2px !important; }

<!-- each diagram -->
<figure>
  <pre class="mermaid">
flowchart LR
  order[Order intake] --> validate[One validation step] --> price[Pricing] --> save[(Orders DB)]
  class validate focus
  </pre>
  <figcaption>Every order now passes one validation step instead of four.</figcaption>
</figure>

<!-- once, just before </body> -->
<script src="https://cdnjs.cloudflare.com/ajax/libs/mermaid/11.12.0/mermaid.min.js"></script>
<script>
  // A block of its own, so these names cannot clash with another figure's script.
  {
    const css = getComputedStyle(document.documentElement);
    const v = (name) => css.getPropertyValue(name).trim();
    mermaid.initialize({
      startOnLoad: true,
      securityLevel: 'strict',
      theme: 'base',
      fontFamily: getComputedStyle(document.body).fontFamily,
      themeVariables: {
        background: v('--paper'), primaryColor: v('--soft'), primaryTextColor: v('--ink'),
        primaryBorderColor: v('--line'), lineColor: v('--muted'),
        fontSize: `${Math.round(parseFloat(getComputedStyle(document.body).fontSize) * 0.9)}px`,
      },
    });
  }
</script>
```

- `class <node> focus` marks the part the claim is about; the page's CSS
  colours it.
- Node text in quotes when it has punctuation: `A["Retry (3×)"]`.
- A diagram that fails to parse draws an error box instead: look at the page
  with `view_artifact` after adding one.
- Keep the Mermaid source readable: it is what a comment on the figure points
  at.

## Inline SVG

Draw it yourself when Mermaid's layout fights the point: a cross-section, a
before and after that must keep positions, nested boxes, a figure with
annotations.

- `<svg viewBox="0 0 640 280" role="img" aria-labelledby="…">` with
  `width: 100%; height: auto`, the title and caption outside it in HTML.
- Text as `<text>` in the page font, coloured with `fill="currentColor"` or
  the page's CSS variables (`style="fill: var(--muted)"`), so dark mode works.
  At the size it is shown, no label is smaller than the page's caption text
  (the shown width divided by the viewBox width scales it), on a phone too.
- Strokes 1 to 1.5px, small corner radii (4 to 6), no shadows or gradients.
  Arrows with one `<marker>` reused.
- Boxes that mean the same kind of thing look the same; a different kind of
  thing gets a different shape, not just a different colour.
