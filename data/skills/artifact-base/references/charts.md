# Charts

The rules every chart follows, in a report, on a slide or on a dashboard. The
kind's skill says how to draw it there (inline SVG or Chart.js on a page,
Recharts on a slide or in a dashboard) and how big.

## Compared to what?

A chart compares: over time, against a target, across items, against a peer
group. When the answer is "nothing", there is no chart: show the number with
its label, unit and period ("Returns were 4.1% in September"). A one-bar chart
or a two-slice pie is a number in disguise.

## The right chart for the question

| Question | Chart |
|---|---|
| How does it change over time? | Line (area only for one series) |
| How do items compare? | Horizontal bars, sorted by value unless the categories have their own order |
| What is it made of? | Stacked bar; a pie or donut only for two to four clearly different parts |
| How is it spread? | Histogram or box plot |
| Are two measures related? | Scatter |
| Is it on target? | Bullet chart, or bars with a target line |
| Exact values matter | A table, with sparklines or colour scales in its cells |

## Honest

- **The title states the finding** ("North has trailed target every month
  since July"), or the question the chart answers; never just the measure's
  name. The caption or footer gives the source and the period.
- **Bars start at zero.** A line may zoom in on a narrow band; say so.
- **No dual y-axes:** two charts, or both series indexed to 100.
- **Never average averages:** medians, percentiles, rates and ratios are not
  averaged across periods; recompute from the raw rows, or show the latest
  period, the range, or how many periods met the target.
- **No 3D, no gradients or shadows on marks**: they distort the proportions.

## Readable

- **One accent** for the series or bar that carries the point; the rest in a
  muted grey.
- **Label directly:** values on the bars, the series name at the end of each
  line. A legend only when direct labels cannot fit; every series is named one
  way or the other.
- **Mark the moment the chart is about** on the chart itself (a launch, an
  outage, the target), in short muted words beside it; only the one to three
  moments the argument rests on.
- **Colour has a job:** categories get distinct hues with labels; ordered
  values (low to high: a heatmap, a severity scale) get one hue from light to
  dark, never a rainbow; good and bad only for good and bad, never red against
  green alone, and never colour as the only cue (add a sign, an arrow or a
  label). A series keeps its colour when filters remove others.
- **Erase what carries nothing:** if covering a gridline, a border, a legend or
  an axis with your thumb loses nothing, take it out. Gridlines, when kept, are
  faint solid hairlines (dashes read as targets).
- **Shape:** a time series wider than tall (about 2:1, a volatile one wider
  still), a scatter square. Do not squeeze a time series into a square card.
- **Sparklines** are word-sized: about the height of the text beside them, no
  axes, a dot on the current value. Blown up to fill a panel, a sparkline is a
  line chart and needs its axes.
- **Numbers formatted** with `Intl.NumberFormat` in the reader's language
  (Chinese reads 1.2万 and 3.4亿), with units and the period; thousands
  separators; the same decimals down a column; rounded to what the decision
  needs.
- **No entrance animation** on chart marks: they are checked, printed and
  presented in their final state.
- **Readable without the chart:** no value lives only in a tooltip; give the
  numbers in a caption, a table or an `aria-label`.
