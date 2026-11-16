# Images

A logo, a product shot, a photo or a capture of an app goes where the subject
has to be seen: the slide whose point it is, the poster for a product launch,
the report section that discusses that screen. An event, a talk or an idea is
often stronger as type, colour and shape.

## Finding the real one

- The user's files and the project first, then the brand's own site
  (`web_fetch` lists a page's images, its main one first), then openly
  licensed sources such as Wikimedia Commons (logos as SVG there or in the
  brand's press kit; never an enlarged favicon).
- A real product, logo, person or place is shown with its real image or not at
  all. Never draw an imitation (a silhouette, a redrawn logo or mark): it reads
  as fake to anyone who knows the real one. When you cannot find it, leave it
  out, keep the name in type, and say so.
- Draw (inline SVG, shapes, icons) only what has no real picture: an idea, a
  flow, a diagram.

## Adding it

- Add each with `add_artifact_asset` (from a file you can read or an
  `https://` URL) and use it by its relative path exactly as written:
  `<img src="assets/product.png" alt="What it shows" />`,
  `backgroundImage: 'url(assets/team.jpg)'`, or `![What it shows](assets/funnel.png)`
  in Markdown. Never link an image on another host: the sandbox blocks it.
- Alt text says what the image shows, in the artifact's language.
- An openly licensed photo carries its credit, small ("Photo: Jane Doe, CC
  BY-SA 4.0"); never pass off a stock photo as the user's own.
- Once it is placed, look at it (`view_artifact`; `slide` for a deck): if it
  does not fit, take it out and find another, or go on without it and say so.

## Screenshots

- A screenshot sits in a frame with room around it, `object-contain`; on a
  slide it gets half to two thirds of the width. If its labels still do not
  read at the size it is shown, crop it to the part that makes the point.
- Frame it the way a screenshot tool does: on a quiet field in the artifact's
  palette with generous padding, a hairline border when its edge is the same
  colour as the background, the corner radius of the app it shows.
- Never stretch or recolour it, and keep every word in it unless you crop on
  purpose; say what you cropped when it matters.

## Photos

- Text on a full-bleed photo needs a scrim under it, or a quiet area of the
  photo (about a third of it) to sit on. If neither works, put the text beside
  the photo instead.
- Set `object-position` so a face or the product is not cropped.

## Ratios and groups

- Image boxes use standard ratios (16:9, 16:10, 4:3, 3:2, 1:1), not the odd
  ratio a file happens to have.
- Images shown together share one ratio, one height and one treatment (all
  `object-cover`, or all `object-contain`), with captions of about the same
  length.
