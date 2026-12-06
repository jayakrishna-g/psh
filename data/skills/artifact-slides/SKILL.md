---
name: artifact-slides
description: Make presentation decks as a `slides` artifact - React slides on a 1920x1080 canvas that the user can present full screen and share as a link. Use when the user asks for a deck, slides, a presentation, a pitch, a keynote or a talk. Prefer this over generating .pptx files. Not for a single graphic or social image (use artifact-posters) or a document to read (use artifact-reports).
metadata:
  requires:
    skills: ["artifact-base"]
---

# Slide decks as artifacts

A deck is one `slides` artifact: a single JSX (or TSX) file in the user's Cairnly
artifacts folder (`<title>.slides.jsx`) whose default export is an array of
slide components. The viewer draws each slide on a **1920x1080** canvas, scales
it to fit, and adds navigation (arrow keys, Space, buttons), a slide counter,
speaker notes and full-screen presenting (`F`).

Only generate a `.pptx` file if the user explicitly asks for PowerPoint.

**Built on `artifact-base`.** Its shared rules (the brief, planning, facts,
checking with `view_artifact`, the neutral review, revising, the look to
avoid, and the references for Chinese text, charts and images) come with this
skill when it is loaded. If they are not in front of you, load `artifact-base`
first. This skill adds what is specific to decks. Changing a deck that already
exists? Go to Revising and change only what was asked.

## Workflow

1. **Brief.** Know the audience, the one decision or belief the deck should
   leave them with, whether it is presented live or read alone, the length,
   and any brand. If two or more are unclear, ask up to three short questions;
   otherwise state your assumptions in one line and go on. Defaults: 8 to 12
   slides, presented live. Decide which slides need an image (a product, a
   person, a place, an interface the audience must see) and gather the real
   ones before you build (artifact-base's images reference). Most slides need
   none.
2. **Storyline before slides.** Write the slide titles as a numbered list in
   your reply (for long decks, as a short `plan` artifact) before you call
   `create_artifact`, each tagged with its layout, its evidence (the chart,
   number, diagram or image that proves it) and its weight (anchor, dense,
   pause); merge any slide with no evidence to name. Name the visual
   direction in one line (palette, type, motif)
   so the user can redirect it cheaply. This is where a weak story is cheap to
   fix:
   - Pick the arc for the deck's job. Decide or persuade: situation,
     complication, recommendation, the options with criteria and trade-offs,
     the main objection answered, the ask. Report: baseline, progress against
     target, variance and its cause, risks, owners. Teach: why it matters, how
     it works, a worked example, the next step. Launch: a hook (the strongest
     number or moment), context, the core, what changes, the takeaway.
   - Read the sequence back: no more than three dense slides in a row, a pause
     or section beat every three or four slides; if it reads "chart, chart,
     cards, chart", rearrange it now.
   - Every title is a full-sentence claim of at most about 12 words ("Churn
     fell a third after onboarding moved in-app"), never a topic ("Churn").
     Reading only the titles must tell the whole story.
   - One idea per slide. Two claims means two slides, and no two slides make
     the same claim: if two titles say the same thing, merge them.
   - Facts stay exactly as given ("312 users surveyed", not "312
     engineers"); numbers you derive are computed from the given ones, and
     the notes say how.
   - Settle artifact-base's plan. A deck's organizing idea might be one
     before-and-after carried through every section or one map the talk walks
     across; a clean claim-and-evidence rhythm is enough when there is none.
     Defaults to skip, for a deck: an agenda slide for a short talk, a "Thank
     you" closer, a section divider every three slides, three icon cards for
     any three ideas.
3. **Design system.** Decide it before the slides and put it at the top of the
   module (see Format):
   - **Palette** (artifact-base's look): the dominant colour carries about 60
     to 70% of the visual weight, with one or two supporting tones and one
     sharp accent kept for emphasis.
   - **Rhythm:** dark title, section and closing slides with light content
     slides, or dark throughout for a premium feel. Decide once.
   - **Type:** one display face for titles and one text face (Google Fonts via
     `@import`, or system fonts), and one type scale (title, body, label) in
     the theme, used on every slide. Choose the sizes for where the deck is
     seen: presented in a room, the back row must read the labels; read alone
     or shared as a link, it can sit closer to a document. The canvas is
     1920x1080, so 2px is 1pt in PowerPoint terms. Keep a clear step from
     title to body, and never enlarge type to fill space. Titles and headlines
     get `text-balance` so no line ends with a lone word. Tighten tracking
     and leading as type grows; one value for every size looks wrong.
     Weight runs the other way from size: the largest type can be light
     (300 to 500 for most faces), small type never is (labels and captions
     at 400 to 600). For a deck in Chinese, read artifact-base's Chinese text
     reference before choosing faces and sizes.
   - **Spacing:** outer margins at least 96px (`px-24` to `px-32`,
     `py-20` to `py-24`) and one gap scale (`gap-8`, `gap-12`, `gap-16`).
   - **One motif** that carries information, repeated where it applies:
     numbered markers only for a real sequence, a running section label only
     when the deck has sections, one shape language for frames.
4. **Prove the system on two slides.** For a deck of more than five slides,
   build the opening and the densest evidence slide first and look at them
   with `view_artifact`. Fix the theme and the shared layouts now, while it is
   cheap, then build the rest.
5. **Build** all slides in the one module, with shared layout components and
   one function per slide named for its content (`ChurnFell`, not `Slide4`),
   so later edits can target it. Give every slide speaker notes written to be
   said, not a copy of the slide: the opening line, two to four points, the
   numbers with their source, the transition to the next slide. Given a talk
   length, plan about one to two minutes a slide and keep the total under 90%
   of the slot. Write a full script only when asked.
6. **Look at it** (artifact-base's Look at it) with `view_artifact` on the
   deck's path: it renders every slide and lists what is wrong by slide and
   line. A slide that will not fit after tightening is cut or split in two
   (move its notes too), never shrunk below the theme's scale. Use the
   overview screenshot to judge rhythm and consistency across slides, and pass
   `slide` to see a dense one at full size.
7. **Self-review** against the checklist below, fixing what fails.
8. **Neutral review** (artifact-base) for a deck of more than three slides.
9. **Report** in one or two sentences: what the deck argues, how many slides,
   and that it can be presented with the Present button or `F`. If a check
   could not run (the render failed or timed out), say so; never report it as
   passed.

## Slide anatomy: assertion and evidence

Research on technical talks (Alley's assertion-evidence slides) found audiences
understand and remember more when each slide is a **sentence headline backed by
visual evidence** rather than a topic title over bullets.

- **Title:** the claim.
- **Body:** the evidence: a chart, a diagram, one big number with its context,
  a comparison, a timeline, a quote. Not a list of bullets.
- If a list is unavoidable: at most 4 items, each under 8 words, no sub-bullets.
- **Word budget by mode.** Presented live: at most about 40 words a slide,
  title included; what the presenter says goes in the notes. Read alone: each
  slide stands without a speaker (the takeaway sentence, labelled evidence,
  short captions), up to about 80 words, in fewer, fuller slides. The mode
  from the brief changes the words and the slide count, not just the type.
- **Give the evidence the room.** It takes the space between the title and
  the bottom margin: about 1650×650px under a two-line title. Size charts,
  images and diagrams to that box. A content slide that still looks empty
  needs more evidence or another layout, not bigger type.
- **Glance test:** a viewer gets the point of the slide in about three seconds.

## Layouts

Vary them: never the same layout on two consecutive slides, and every slide has
a visual anchor. Use four to six of these in a deck, not the whole table.

| Layout | Use for | Structure |
|---|---|---|
| Title | Opening | Claim-style title, one subtitle line, date or presenter, on the dark background |
| Agenda | Long decks only | 3 to 5 numbered parts; later dividers repeat it with the current part in the accent |
| Section divider | A new part | Large section number plus the section's claim |
| Big number | One metric that matters | The number as the slide's largest element (two side by side: the same size), one line of context, the comparison (vs last year, vs target). A muted "before" number is still readable: a mid grey (at least 3:1), never a pale one |
| Chart and takeaway | Evidence from data | Chart on about two thirds, a 1 to 2 line takeaway beside or above |
| Comparison | Options, before and after | 2 or 3 columns with identical structure; the recommended one marked |
| Process or timeline | Steps, plans, history | 3 to 6 steps spanning the full width, with connectors; each step's text at body size, dates or owners under each |
| 2x2 matrix | Prioritising, positioning | Two labelled axes, items placed in quadrants, the target quadrant tinted |
| Diagram | Systems, flows | Boxes and arrows drawn with divs or inline SVG, at most 7 nodes |
| Quote | Customer or expert voice | Large quotation, attribution, optional small context |
| Closing | The ask | The decision or next steps, each with an owner and a date |

## Charts on slides

artifact-base's charts reference holds; on a slide, also:

- The slide title is the chart's finding ("Q3 revenue grew 44%"). With
  nothing to compare, use the Big number layout instead of a chart.
- At most about six categories, and values large enough to read from the back
  of the room.
- A chart takes the body: about 1650px wide and 550 to 650px tall.
- Give charts explicit `width`/`height` (the canvas size is known) and
  `isAnimationActive={false}` so they read instantly when presented.
- Recharts sizes axes for 12px ticks: with slide-sized ticks, give the
  `XAxis` a `height` (about 1.8× the font size) and the `YAxis` a `width`,
  or the labels are cut off.

## Format

This example shows the mechanics: one `theme` at the top, shared layouts, one
function per slide, notes. Its look belongs to its own brief; do not reuse its
typeface, colours or layouts.

```jsx
import { BarChart, Bar, XAxis, LabelList, Cell } from 'recharts';

// Design system: decided once, used everywhere. Chosen for this example's brief
// (a product review, presented live); derive yours from the deck's subject and brand.
const theme = {
  font: "'Archivo', system-ui, sans-serif",
  // The type scale, in canvas pixels: presented live, so the back row reads the labels.
  size: { hero: 88, title: 60, body: 32, label: 24 },
  paper: '#f6f4ef',
  ink: '#1d1b16',
  muted: '#6f6a60',
  accent: '#c8364b',
  quiet: '#d9d4c7',
  dark: '#1d1b16',
};

function Fonts() {
  return <style>{"@import url('https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@100..125,400..800&display=swap');"}</style>;
}

function Content({ title, children }) {
  return (
    <div className="flex h-full w-full flex-col px-32 py-24" style={{ background: theme.paper, fontFamily: theme.font, color: theme.ink }}>
      <Fonts />
      <h2 className="max-w-[1500px] text-balance font-bold leading-tight" style={{ fontSize: theme.size.title, fontStretch: '112%' }}>{title}</h2>
      <div className="mt-16 min-h-0 flex-1">{children}</div>
    </div>
  );
}

function Opening() {
  return (
    <div className="flex h-full w-full flex-col justify-end px-32 pb-28 text-white" style={{ background: theme.dark, fontFamily: theme.font }}>
      <Fonts />
      <h1 className="max-w-[1500px] text-balance font-extrabold leading-[1.02]" style={{ fontSize: theme.size.hero, fontStretch: '125%' }}>
        In-app onboarding cut churn by a third
      </h1>
      <p className="mt-10" style={{ color: theme.quiet, fontSize: theme.size.body }}>Q3 product review, October 2026</p>
    </div>
  );
}

const churn = [
  { month: 'Jun', rate: 6.1, after: false },
  { month: 'Jul', rate: 5.8, after: false },
  { month: 'Aug', rate: 4.2, after: true },
  { month: 'Sep', rate: 4.0, after: true },
];

function ChurnFell() {
  return (
    <Content title="Churn fell from 6.1% to 4.0% once onboarding moved in-app">
      <BarChart width={1650} height={560} data={churn} margin={{ top: 48 }}>
        {/* Axis height fits the ticks; Recharts' default (30px, for 12px ticks) would clip them. */}
        <XAxis dataKey="month" height={Math.round(theme.size.label * 1.8)} tick={{ fontSize: theme.size.label, fill: theme.muted }} axisLine={false} tickLine={false} />
        <Bar dataKey="rate" radius={[12, 12, 0, 0]} isAnimationActive={false}>
          {churn.map((row) => <Cell key={row.month} fill={row.after ? theme.accent : theme.quiet} />)}
          <LabelList dataKey="rate" position="top" formatter={(v) => `${v}%`} style={{ fontSize: theme.size.body, fill: theme.ink }} />
        </Bar>
      </BarChart>
    </Content>
  );
}

export default [Opening, ChurnFell];

// Speaker notes, same order as the slides: what to say, not what the slide shows.
export const notes = [
  'Start with the result: churn is down a third since we moved onboarding into the app. The rest is why, and what we do next.',
  'Read the bars left to right: two months near 6%, then August, when in-app onboarding shipped. The billing export for June to September shows it. Next: which steps of the new flow did the work.',
];
```

Rules the format relies on:

- Every slide's root element fills the canvas: `className="h-full w-full ..."`.
- Icons from `lucide-react`; shapes as inline SVG, gradients or Tailwind.
- Images only on the slide whose point they are (a logo, a product shot, a
  photo, a capture of the product), from the artifact's `assets/` folder by
  their relative path (`<img src="assets/product.png" />`), never from
  another host. Read artifact-base's images reference before placing one:
  how to add it, frame a screenshot, set text on a photo and size a group.
- Draw (inline SVG, shapes, icons) only what has no real picture: an idea, a
  flow, a diagram. Never draw an imitation of a real product, logo or person.
- Hooks are allowed inside a slide (a counter, a toggle), but the deck must read
  well without interaction.
- Repeated items a user may comment on one by one (cards, steps, logo tiles)
  are separate instances of a small component (`<Step n={1} … />`), not a
  `.map` over an array, so a comment names that item's own lines. Chart data
  arrays are fine.

## Avoid, and what to do instead

artifact-base's table holds for decks, and so do these:

| Pattern | Instead |
|---|---|
| A topic title ("Churn") or a reveal ("The result? …", "Not X, but Y"), titles joined with em dashes | The claim as a plain sentence |
| A wall of bullets, centred body text | The evidence (chart, number, diagram, image) with a one-line takeaway; at most four short items when a list is unavoidable |
| Type enlarged to fill space; sizes that change from slide to slide | More evidence, another layout, or a split slide; one type scale |
| Accent lines under titles, header or footer bands, text shadows | Space and alignment; a full hairline frame when a box is needed |
| Every slide the same card grid | A layout chosen for that slide's evidence (see Layouts) |
| Numbered markers on things that are not a sequence | Numbers only for real steps |
| "Thank you" or "Questions?" as the whole closing slide | The ask, with owners and dates |

## Self-review checklist

- [ ] `view_artifact` reports no problems, or you told the user about the ones left.
- [ ] Reading only the titles tells the story, and every title is a sentence claim.
- [ ] Every slide is within the mode's word budget; no two consecutive slides share a layout; every slide has a visual anchor.
- [ ] One type scale on every slide, readable where the deck is seen; margins at least 96px; nothing sits outside 1920x1080 or overflows its box.
- [ ] One dominant colour, one accent; text contrast holds on every background.
- [ ] Every slide has notes written to be said; every number has a source (in the notes or a sources slide).
- [ ] Logos and product images are the real files, their source in the notes; nothing drawn imitates them.
- [ ] Every fact matches the brief: same population, unit and period; no two slides make the same claim.
- [ ] Each number reads the same on every slide (value, unit, period, rounding), and every title's claim matches its chart's direction and size.
- [ ] No placeholder text (TODO, lorem, [insert]).
- [ ] Nothing from either Avoid table (this one and artifact-base's).

## Revising

artifact-base's Revising holds (comments, the 40% guard, what "polish",
"simpler", "quieter" and "bolder" mean). For a deck, also:

- Change a slide by editing its function with your edit tool (`edit`);
  leave the other slides untouched. Reorder by moving entries in the default
  export array, and the matching notes with them.
- A comment on a slide element names the deck file, the lines of that
  element's markup and the slide number.
- A restyle ("make it darker", "more corporate") changes the `theme` and the
  shared layouts, not each slide.
