---
name: artifact-posters
description: Design posters, flyers, event announcements, invitations, research posters, infographics and social images as a `poster` artifact - a React component on a fixed-size canvas (A4, A3, 4:5, story, square or custom). Use when the user asks for a poster, flyer, banner image, invitation, announcement graphic, infographic, conference poster or social post image. Not for a document to read (use artifact-reports), a web page (use artifact-dashboards) or a deck (use artifact-slides).
metadata:
  requires:
    skills: ["artifact-base"]
---

# Posters as artifacts

A poster is one `poster` artifact: a single JSX (or TSX) file in the user's
Cairnly artifacts folder (`<title>.poster.jsx`) whose default export is a
component, drawn on a fixed canvas that the viewer scales to fit.
`export const size` picks the canvas.

**Built on `artifact-base`.** Its shared rules (the brief, planning, facts,
checking with `view_artifact`, the neutral review, revising, the look to
avoid, and the references for Chinese text, charts and images) come with this
skill when it is loaded. If they are not in front of you, load `artifact-base`
first. This skill adds what is specific to posters. Changing a poster that
already exists? Go to Revising and change only what was asked.

## Workflow

1. **Brief.** What it is for, who sees it, where (printed on a wall, a screen,
   a social feed), and the must-have facts: what, when, where, who, and the
   call to action. Ask if facts are missing; never invent dates, venues,
   prices or names.
2. **An image only if the poster needs one.** A product launch shows the
   product; an event, a talk or an idea is often stronger as type, colour and
   shape. When it needs one, follow artifact-base's images reference: the
   real image, a logo as the real file and sharp at the size shown (an SVG
   first), and out again if it does not fit. If nothing fits, ask the user for
   one, or go on without it and say so.
3. **One message.** Write down the single thing the poster must say, in at
   most 6 words for a headline (12 to 15 for a research finding). Everything
   else supports it or goes. If the headline would work unchanged for another
   event or brand, rewrite it; no negation lists ("No queues. No fees.") and
   no em dashes. The call to action is an action, what they get, and a
   qualifier ("Register free by 20 Oct"), never "Learn more".
4. **Design plan.** Sketch two or three ideas in a line each, pick the
   strongest, then decide and put at the top of the module:
   - **Idea:** one line naming the visual idea, taken from the subject's own
     world: its objects, materials, signage, notation (a coffee festival's
     sack stencils and roast labels; a race's bib numbers). Palette, type and
     focal element follow from it.
   - **Canvas** for where it will be seen (table below).
   - **Palette** of 2 to 3 colours drawn from that world (a coffee festival is
     not navy and cyan): one field colour, one ink, one accent. Strong contrast
     between text and its background; quiet text is a tint of the palette, not
     a stock grey.
   - **Type:** one display face chosen for this subject, not your usual pick
     (or one family in two weights), and one plain face for details (Google
     Fonts via `@import`), at most 3 sizes in total. For a poster in Chinese,
     read artifact-base's Chinese text reference first: its faces, sizes and
     vertical setting differ. Where it suits, the
     headline is the image: very large, cropped off an edge on purpose,
     stacked on the grid. Headline, supporting line and call to action get
     `text-balance`, and dates and names stay on one line (`24&nbsp;Oct`,
     `Building&nbsp;B`).
   - **Grid:** margins of about 7 to 10% of the width; a 6 or 12 column grid;
     decide what aligns to what.
   - **Focal element:** the headline, one image, one number, or one shape. One.

   Then run artifact-base's swap test and defaults to skip. For a poster:
   a tech event's dark field, glowing gradient and centred headline; a
   festival's circle bleeding off a corner. The idea from the subject's world
   decides, not the next default along.
5. **Build** the poster.
6. **Look at it** (artifact-base's Look at it) with `view_artifact` on the
   poster's path: it renders the canvas at its real size and lists what is
   wrong by line.
7. **Refine, do not add.** With the render in front of you, improve what is
   there: tighten alignment, spacing and sizes, and check the squint test on
   the screenshot if you have one. Then take one thing away: whatever adds
   least (a second accent, a label, an icon, a shape). Do not add shapes,
   effects or text in this pass.
8. **Self-review** with the checklist, fixing what fails.
9. **Neutral review** (artifact-base) for a poster someone will print or post.
10. **Tell the user** in one or two sentences what it shows, which canvas it uses and where its images came
   from. When the direction was open, offer the runner-up idea from your
   sketch as a variation (a second artifact with a different composition and
   focal element, not the same layout in other colours), then iterate on the
   one they pick.

## Canvas sizes

| `size`          | Pixels      | Use for                                  |
|-----------------|-------------|------------------------------------------|
| `a4`            | 1240 x 1754 | Printed posters, flyers, one-pagers      |
| `a4-landscape`  | 1754 x 1240 | Certificates, wide printed handouts      |
| `a3`            | 1754 x 2480 | Large wall posters, research posters     |
| `portrait`      | 1080 x 1350 | Social feed posts (4:5), the default     |
| `square`        | 1080 x 1080 | Square social posts, avatars             |
| `story`         | 1080 x 1920 | Stories, phone wallpapers                |
| `landscape`     | 1920 x 1080 | Screens, banners, video thumbnails       |

Or `export const size = { width: 1600, height: 900 };` for anything else.

Social apps draw over parts of the canvas: on `story`, keep text and logos out
of roughly the top 14% and bottom 20%; on feed posts, keep must-read text off
the outer edges.

## Hierarchy

Three levels, and the eye should know where to go first, second and third:

1. **Headline or focal element**: by far the largest thing on the canvas.
2. **Supporting line**: clearly smaller, about a third of the headline size.
3. **Details** (date, place, call to action): the smallest size, still easy
   to read.

Choose the sizes for where the poster is seen: a printed A4 is read at arm's
length, a wall poster from across a corridor, and a social post on a phone,
where a 1080px canvas shows at about a third of its size, so its details need
more of the canvas than on paper. Never enlarge type just to fill space.

**Squint test:** blur your mental picture or imagine it at thumbnail size. If
the subject and the starting point still read, the hierarchy works.

## Compositions

| Composition | When | How |
|---|---|---|
| Big type | Events, campaigns | The headline fills most of the canvas, set tight, with one decisive move: a crop off the edge, a colour field, a jump in scale |
| Product hero | Launches, offers | The real product image large, the name and one line beside it, the logo small |
| Split field | Two ideas, product and offer | Half solid colour, half text; the split on a grid line, not the centre by default |
| Centred badge | Events with a logo or icon | Icon or mark, title, a strip of details; symmetric, formal |
| Data poster | One striking number | The number huge, a one-line explanation, the source small |
| Swiss grid | Programmes, line-ups, schedules | Strict columns, flush-left text, one bold colour block |
| Research poster (#betterposter) | Conference posters | The main finding as one plain-language sentence in giant type in the centre band; a narrow side column with methods and results for readers who stay; another with figures and the contact line |

Asymmetric layouts feel dynamic; symmetric ones feel formal. Choose for the
mood, then keep every edge aligned: near-misses look like mistakes.

## Format

This example shows the mechanics: size, palette and type sizes at the top,
fonts, a root that fills the canvas. Its look belongs to its own brief; do not
reuse its typefaces, colours or layout.

```jsx
export const size = 'a4';

// Brief: a printed A4 for a weekend coffee festival, read at arm's length on a café wall.
// Idea, from the subject's world: the poster is a stencilled coffee sack; the details are its roast label.
// Palette from that world: kraft paper, roasted-bean ink, a green-coffee accent; quiet text is a lighter roast.
const palette = { field: '#d9c4a0', ink: '#2a1a12', accent: '#3f5a33', quiet: '#5e4433' };
// Type sizes in canvas pixels, chosen for this poster: an A4 read at arm's length.
const type = { headline: 250, support: 54, detail: 40 };

export default function Poster() {
  return (
    <div
      className="flex h-full w-full flex-col justify-between overflow-hidden px-28 py-28"
      style={{ background: palette.field, color: palette.ink, fontFamily: "'Work Sans', sans-serif" }}
    >
      <style>{"@import url('https://fonts.googleapis.com/css2?family=Saira+Stencil+One&family=Work+Sans:wght@400;600&display=swap');"}</style>
      {/* The headline is the image: stencil type, stacked, running to the right margin. */}
      <h1 className="leading-[0.86]" style={{ fontFamily: "'Saira Stencil One', sans-serif", fontSize: type.headline }}>
        Slow<br />Pour<br />Weekend
      </h1>
      <p className="max-w-[820px] text-balance leading-snug" style={{ fontSize: type.support, color: palette.quiet }}>
        Forty roasters, one long table, every cup brewed by hand.
      </p>
      {/* The details as a roast label: a ruled box like the tag stitched to a sack. */}
      <dl className="grid grid-cols-3 gap-10 border-[6px] p-10" style={{ borderColor: palette.ink, fontSize: type.detail }}>
        <Detail term="When">25–26&nbsp;Oct</Detail>
        <Detail term="Where">Xixi Old&nbsp;Mill</Detail>
        <Detail term="Entry">Free</Detail>
      </dl>
    </div>
  );
}

function Detail({ term, children }) {
  return (
    <div>
      <dt className="font-semibold" style={{ color: palette.accent }}>{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}
```

Rules the format relies on:

- The root element fills the canvas: `className="h-full w-full ..."`.
- Size type for the canvas, not the screen (see Hierarchy).
- Fonts: system fonts, or Google Fonts via an `@import` inside a `<style>`
  element (fonts.googleapis.com is allowed).
- Images live in the artifact's `assets/` folder and are used by their
  relative path exactly as written: `<img src="assets/logo.png" />`. Never
  link an image on another host: the sandbox blocks it. An openly licensed
  photo carries its credit, small ("Photo: Jane Doe, CC BY-SA 4.0").
- Draw with colour fields, shapes, SVG and lucide icons only what has no
  real picture: an idea, a pattern, a diagram. A real product, logo or person
  drawn as a silhouette or a lookalike reads as fake; use the real image, or
  leave it out.
- Everything stays inside the canvas; nothing relies on scrolling. Elements
  bleed off an edge only on purpose, and by a clear amount.
- Decorative shapes (bands, circles, blocks) live in the empty field: keep at
  least 48px between a shape and any text or panel, and never let a panel run
  into a shape, least of all one of the same colour, where its edge
  disappears. Content sits inside the margins; only decoration bleeds.

## Avoid, and what to do instead

artifact-base's table holds for posters, and so do these, unless the brief
asks for one:

| Pattern | Instead |
|---|---|
| More than three type sizes or two typefaces | One display face, one detail face, three sizes |
| Everything centred by default | A grid and an alignment chosen for the mood (asymmetric reads dynamic) |
| Text over a busy shape or photo without contrast | Move the text to a quiet field, or put a solid panel or scrim under it |
| Random blobs, gradient-mesh backgrounds; a circle bleeding off a corner as the only idea | One idea from the subject's world: its objects, materials, signage |
| One headline word in the accent colour | Emphasis by scale, crop or position, the accent kept for the call to action |
| Paragraphs | Fragments: a poster is read in seconds |
| A made-up logo standing in for the user's real one | Ask for it, or leave the name in type |

## Self-review checklist

- [ ] `view_artifact` reports no problems, or you told the user about the ones left.
- [ ] The one message reads first; the squint test passes.
- [ ] Specific: with the name swapped out, it would not pass for another poster of its kind; no machine-made default (see Avoid) unless the brief asked for it.
- [ ] At most 3 type sizes, 2 typefaces, 3 colours; text contrast is strong.
- [ ] Margins are generous and consistent; edges align to the grid.
- [ ] Every must-have fact is present and correct; nothing is invented.
- [ ] Images only where the poster needs them, each one real, looked at and fitting; nothing drawn imitates a real product, logo or person.
- [ ] Nothing overflows the canvas or collides; every line reads where the poster is seen.
- [ ] Decoration keeps 48px clear of text and panels; no panel runs into a shape.
- [ ] Nothing from either Avoid table (this one and artifact-base's).

## Revising

artifact-base's Revising holds (comments, the 40% guard, what "polish",
"simpler", "quieter" and "bolder" mean). For a poster, also:

- A restyle changes the palette and type at the top of the module, not each
  element.
- A bigger change of direction is best offered as a variation beside this
  poster, so the user can compare.
- "Bolder" on a poster: a bigger jump in scale or a harder crop on the focal
  element.
