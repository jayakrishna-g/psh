---
name: artifact-dashboards
description: Build dashboards, data explorers, interactive tools and web pages as `react` (or `html`) artifacts with charts, filters and tables, from data in the workspace or the conversation. Use when the user asks for a dashboard, an interactive visualisation, a data app, a calculator, an interactive page or a landing page. Not for a report that happens to contain charts (use artifact-reports), a deck (use artifact-slides) or a static graphic (use artifact-posters).
metadata:
  requires:
    skills: ["artifact-base"]
---

# Dashboards and web pages as artifacts

Interactive work is one `react` artifact: a single JSX (or TSX) file in the
user's Cairnly artifacts folder that default-exports a component. It runs
sandboxed with React 18, Tailwind and the packages the artifact instructions
list (`recharts`, `lucide-react`, `d3`, `lodash`, `date-fns`, ...). Use `html`
instead for a static page or one built on a non-React library.

**Built on `artifact-base`.** Its shared rules (the brief, planning, facts,
checking with `view_artifact`, the neutral review, revising, the look to
avoid, and the references for Chinese text, charts and images) come with this
skill when it is loaded. If they are not in front of you, load `artifact-base`
first. This skill adds what is specific to dashboards, tools and pages.
Changing one that already exists? Go to Revising and change only what was
asked.

## Workflow

1. **Brief.** Who looks at it, how often, and the 3 to 5 questions it must
   answer ("Are we on target this month?", "Which region is slipping?"). Every
   view on the page answers one of them; a chart that answers none goes.
2. **Pick the genre** (below): it decides the layout, the density and how much
   interaction there is.
3. **Data first** (below): find it, shape it, embed it.
4. **Plan the page** as a short list in chat or in your head: the KPIs with
   their comparisons, then each view with the question it answers and its
   chart type, then the filters. Then the look: four to six named colours
   (page, ink, muted, one or two accents, status) chosen for the subject and
   the brand (when the workspace holds the product's frontend, take its
   colours, font and radius from its Tailwind config or CSS variables), the
   density, and one detail that makes this page its own. If
   the plan could belong to any dashboard (a slate page, white rounded cards,
   one teal or indigo accent, identical KPI tiles), change it. Defaults to
   skip (artifact-base's plan), for a dashboard: four equal KPI tiles, a donut
   for any breakdown, a chart per card in a 2x2 grid. For a page in Chinese,
   read artifact-base's Chinese text reference for the font stack, number
   formats and label lengths.
5. **Build** it.
6. **Look at it** (artifact-base's Look at it) with `view_artifact` on the
   artifact's path, then again with `width: 390` for the phone layout; it also
   reports crashes, console errors and a page wider than the window.
7. **Self-review** with the checklist, fixing what fails.
8. **Neutral review** (artifact-base) for a dashboard or tool of any substance.
9. **Report** in a sentence or two what it shows and where the data came from.

## Genres

| Genre | For | Shape |
|---|---|---|
| Monitoring | Checking status at a glance, often daily | Fits one screen (about 1440x900) with no scrolling; KPIs with targets and thresholds; few, small charts; minimal interaction |
| Analytic | Exploring and comparing | Filters for date range and segments, linked charts, tooltips for detail, a sortable table; may scroll |
| Narrative | Explaining a result to others | Reads top to bottom like an article: a headline finding, charts with annotations and short commentary between them |
| Tool or page | Calculators, forms, landing pages | See Pages and tools |

## Data first

The sandbox blocks network requests, so **the data must be inside the
artifact** (images and fonts too: a logo or product shots go in its `assets/`
folder with `add_artifact_asset`, used as `<img src="assets/logo.svg" />`):

1. Find it: workspace files (CSV, Excel, JSON, logs), query results, or numbers
   the user gave you.
2. Shape it outside the artifact when it is large: read it with your tools,
   aggregate (a script with the workspace's Python or Node is fine), and embed
   only what the page shows. Keep the module well under 2 MB; a few hundred to
   a few thousand rows is plenty.
3. Embed it as a typed constant at the top of the module.
4. Aggregate correctly. Sum counts; never average medians, percentiles,
   rates or ratios (an average of weekly medians is not a monthly median):
   show the latest period, the range, or how many periods met the target
   ("2 of 4 weeks under 3 h"), or recompute from raw rows.
5. Say where it came from in a footer: the source file or system, the date
   range, when it was extracted, and any assumption that changes how to read
   it (excluded rows, currency, estimates).

Never invent data. If it is missing, ask, or build the layout with clearly
labelled sample data and say so in the page and in your reply.

## Layout

Stratified: general at the top, detail below.

1. **Header:** a title that says what this is about, one line of context
   (scope, date range, last updated), and the filters on the right.
2. **KPI row:** 3 to 5 numbers, each with context: the comparison (vs previous
   period, vs target), its direction, and ideally a small sparkline. A number
   without a comparison is a fact, not an insight. The value is a number and a
   unit (`3.2 h`, `518`, `−18%`) on one line; what it measures goes in the
   label above, the comparison in the line below.
3. **Main views:** charts in a responsive grid (`grid-cols-1 xl:grid-cols-2`,
   or a 12-column grid with one wide chart and two narrow ones), grouped into
   titled sections when there are more than four.
4. **Detail:** the rows behind the charts in a sortable table.
5. **Footer:** source and notes.

Spacing does the grouping: consistent gaps inside a group, larger gaps between
groups. Do not wrap every element in its own heavy card.

## Charts

Read artifact-base's charts reference before the first chart: it has the chart
for each question and the rules every chart follows (compared to what, honest
scales, direct labels, colour with a job, annotations, sparklines). On a
dashboard, also:

- **Gauges** only when thresholds are the point; otherwise a bullet chart or a
  bar with a target line.
- **Recharts:** give charts `isAnimationActive={false}`; `ResponsiveContainer`
  needs a parent with a fixed height (`h-72`); add `accessibilityLayer`.
  Recharts colours are props: if you add `dark:` variants, give the charts
  dark colours too. Set the page's own background and text colour on the root.
- **Numbers:** `Intl.NumberFormat` and `Intl.DateTimeFormat` in the reader's
  language, never hand-built strings. `tabular-nums` belongs in tables and
  axes, not on a big KPI value.
- **Accessible tables and controls:** sortable column headers are `<button>`s
  inside `<th aria-sort>`, icon-only buttons have an `aria-label`, and the row
  count is announced with `aria-live="polite"`.
- Pick the palette for the subject and brand (a calm blue for support, the
  brand colour for a product page); the example's colours are only a
  placeholder.

## Interaction

- Filters (date range, segment, region) sit in the header and apply to the
  whole page; show what is filtered and offer a reset.
- Detail on demand: tooltips with exact values; clicking a bar may filter the
  table.
- Tables sort by column and show a count of rows. Numbers align right with
  `tabular-nums` and the same decimals down a column; text aligns left.
  Tooltips are not clipped by a scrolling or `overflow-hidden` parent.
- Every filter combination has a state: when nothing matches, say so and offer
  to clear the filters.
- **Try the extremes before you finish:** no rows and one row ("1 row"),
  missing values (show "—", never 0), the longest label (`truncate` with a
  `title`, `min-w-0` on flex and grid children, a wider category axis), the
  largest number, Chinese labels.
- All filtering, grouping and sorting happens client-side with `useMemo`.
  Tables over about 100 rows paginate; downsample lines past about 500 points
  a series.
- **No entrance animation:** `isAnimationActive={false}` on chart series, and
  `framer-motion` only to answer the user's action, honouring
  `prefers-reduced-motion`.

## Format

This example shows the mechanics: typed data at the top, derived values in
`useMemo`, formatters, a chart with direct labels, the source in the footer.
Its look belongs to its own brief; do not reuse its colours or layout.

```tsx
import { useMemo, useState } from 'react';
import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid } from 'recharts';
import { ArrowDownRight, ArrowUpRight } from 'lucide-react';

type Row = { month: string; region: 'North' | 'South'; revenue: number; target: number };
const DATA: Row[] = [
  { month: 'Jul', region: 'North', revenue: 182000, target: 190000 },
  { month: 'Aug', region: 'North', revenue: 176000, target: 195000 },
  { month: 'Sep', region: 'North', revenue: 170000, target: 200000 },
  { month: 'Jul', region: 'South', revenue: 151000, target: 150000 },
  { month: 'Aug', region: 'South', revenue: 160000, target: 155000 },
  { month: 'Sep', region: 'South', revenue: 166000, target: 160000 },
];

type Month = { month: string; revenue: number; target: number };

// Chosen for this example's brief (a sales team with a plum brand); choose yours for the subject and the brand.
const COLORS = { page: '#faf8f5', ink: '#231b20', muted: '#7d7177', accent: '#7a2f5c', grid: '#e7e1dc' };

// The reader's language: Chinese gives ¥18万, English ¥180K.
const LOCALE = navigator.language;
const money = new Intl.NumberFormat(LOCALE, { style: 'currency', currency: 'CNY', notation: 'compact', maximumSignificantDigits: 3 });
const percent = new Intl.NumberFormat(LOCALE, { style: 'percent', maximumFractionDigits: 1, signDisplay: 'always' });

// The KPI that answers the page's main question leads, larger; the others follow smaller. Not identical cards.
function Kpi({ label, value, change, lead = false }: { label: string; value: string; change: number; lead?: boolean }) {
  const Arrow = change >= 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <div className="min-w-0 border-t-2 pt-3" style={{ borderColor: lead ? COLORS.accent : COLORS.grid }}>
      <p className="text-sm" style={{ color: COLORS.muted }}>{label}</p>
      <p className={`mt-1 font-semibold ${lead ? 'text-5xl' : 'text-2xl'}`}>{value}</p>
      <p className="mt-1 flex items-center gap-1 text-sm" style={{ color: change >= 0 ? '#2f6b3f' : '#a3312b' }}>
        <Arrow size={16} aria-hidden /> {percent.format(change)} vs target
      </p>
    </div>
  );
}

export default function Dashboard() {
  const [region, setRegion] = useState<'All' | Row['region']>('All');
  const rows = useMemo(() => DATA.filter((r) => region === 'All' || r.region === region), [region]);
  const byMonth = useMemo(() => {
    const months = new Map<string, Month>();
    for (const r of rows) {
      const m = months.get(r.month) ?? { month: r.month, revenue: 0, target: 0 };
      months.set(r.month, { ...m, revenue: m.revenue + r.revenue, target: m.target + r.target });
    }
    return [...months.values()];
  }, [rows]);
  const revenue = rows.reduce((sum, r) => sum + r.revenue, 0);
  const target = rows.reduce((sum, r) => sum + r.target, 0);

  return (
    <div className="min-h-screen p-6" style={{ background: COLORS.page, color: COLORS.ink }}>
      <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">Revenue is 4% behind target this quarter</h1>
          <p className="text-sm" style={{ color: COLORS.muted }}>July to September 2026, updated 9 October</p>
        </div>
        <label className="text-sm">
          Region{' '}
          <select value={region} onChange={(e) => setRegion(e.target.value as typeof region)}
            className="ml-1 rounded-md border bg-white px-3 py-1.5" style={{ borderColor: COLORS.grid }}>
            <option>All</option><option>North</option><option>South</option>
          </select>
        </label>
      </header>

      <section className="mb-10 grid grid-cols-1 gap-6 sm:grid-cols-[2fr_1fr_1fr]">
        <Kpi lead label="Revenue" value={money.format(revenue)} change={revenue / target - 1} />
        {/* ... the supporting KPIs, smaller */}
      </section>

      <figure>
        <figcaption className="mb-3 font-medium">Revenue has trailed target every month this quarter</figcaption>
        <div className="h-72">
          <ResponsiveContainer>
            <LineChart data={byMonth} margin={{ top: 16, right: 72 }} accessibilityLayer>
              <CartesianGrid vertical={false} stroke={COLORS.grid} />
              <XAxis dataKey="month" tickLine={false} axisLine={false} padding={{ left: 16, right: 16 }} />
              {/* Lines need not start at zero; let the axis fit the data so the gap is visible. */}
              <YAxis domain={['auto', 'auto']} tickFormatter={(v) => money.format(v)} tickLine={false} axisLine={false} width={80} />
              <Tooltip formatter={(v: number) => money.format(v)} />
              <Line dataKey="target" name="Target" stroke={COLORS.muted} strokeDasharray="4 4" dot={false} isAnimationActive={false}
                label={({ index, x, y }) => index === byMonth.length - 1 ? <text x={x + 8} y={y} fill={COLORS.muted} dominantBaseline="middle">Target</text> : null} />
              <Line dataKey="revenue" name="Revenue" stroke={COLORS.accent} strokeWidth={2.5} dot={false} isAnimationActive={false}
                label={({ index, x, y }) => index === byMonth.length - 1 ? <text x={x + 8} y={y} fill={COLORS.accent} dominantBaseline="middle">Revenue</text> : null} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </figure>

      <footer className="mt-10 text-xs" style={{ color: COLORS.muted }}>Source: sales_q3.csv (billing export), excludes refunds.</footer>
    </div>
  );
}
```

Define small helpers such as `Kpi` in the same file; there is nothing to import
them from.

React gotchas:

- Define helper components at module scope. One defined inside another
  remounts on every render and loses its state (an input loses focus).
- Render conditionally with `cond ? x : null`, not `count && x`, which prints
  `0`.
- Derive filtered and grouped data with `useMemo`, not `useEffect` and state.
- Search over a large table: `useDeferredValue` keeps typing smooth.

## Pages and tools

For landing pages, calculators, forms and small tools: a clear heading that
says what it does, the primary action above the fold, a responsive layout from
360px wide, labels on every input, visible focus states, sensible defaults
that show a result immediately, and helpful empty and error states. Buttons
name their result, and the verb carries through ("Calculate" → "Calculated");
an error says how to fix it. A landing page leads with what the product does
for the reader, not the default hero (a big number over a small label on a
gradient). Keep state in React; there is no backend and no storage beyond the
page.

## Avoid, and what to do instead

artifact-base's table holds here too. Add Stephen Few's common dashboard
mistakes:

| Pattern | Instead |
|---|---|
| A monitoring dashboard spilling past one screen; numbers the reader must remember across scrolls | Fewer, smaller views on one screen; the comparison on the same chart |
| Numbers without context, or with more precision than the decision needs | A comparison and a direction on every KPI; rounded to what matters |
| The wrong chart for the question, or variety for its own sake | The chart for each question, repeated where the questions repeat |
| Gauges, dials, 3D, heavy borders and effects that encode nothing | A bullet chart or a bar with a target line; plain marks |
| A layout that does not lead from the most important item to the least | The main question's answer top left and largest |
| Colour for decoration, or more than about six categories | Colour for meaning only; group the small categories as "Other" |
| Small multiples on different scales; categories with no natural order left unsorted | One shared scale; sorted by value |
| Identical cards everywhere, the same border and radius on every box, cards inside cards | Spacing for grouping; the lead KPI larger; boxes only where they separate real units |
| Entrance animations on every section | No motion except in answer to the user |

## Self-review checklist

- [ ] `view_artifact` reports no problems at 1280px and 390px, or you told the user about the ones left.
- [ ] Each view answers one of the brief's questions; nothing else is on the page.
- [ ] Every KPI value is a number and a unit, with a comparison and a direction; every chart title states a finding or a question.
- [ ] Every series is named on its chart; no aggregate averages medians, rates or percentages.
- [ ] Numbers are formatted with units; bar axes start at zero; colours have meaning.
- [ ] Filters work together, show their state, and have an empty state; one row, missing values, the longest label and the largest number all render cleanly.
- [ ] No value only in a tooltip; sortable headers and icon buttons are labelled; numbers and dates are in the reader's language.
- [ ] Source, date range and assumptions are in the footer; no invented data.
- [ ] It reads at 360px wide and at 1440px; inputs are labelled; focus is visible.
- [ ] Nothing from either Avoid table (this one and artifact-base's).

## Revising

artifact-base's Revising holds (comments, the 40% guard, what "polish",
"simpler", "quieter" and "bolder" mean). For a dashboard, also:

- Change one part at a time by editing the file `create_artifact` returned.
- "Simpler" means removing the views and chrome that answer none of the
  brief's questions; "polish" includes the empty, one-row and long-label
  states.
