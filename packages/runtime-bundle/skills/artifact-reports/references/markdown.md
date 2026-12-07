# Markdown documents

A `document` is the right kind only when the user asks for Markdown, or the
text is going somewhere else: pasted into a chat, GitLab, a wiki or an email, or
kept as a spec beside code and edited by hand. Everything else in the skill
applies: the brief, the answer first, the headings as claims, one section per
edit, the checklist.

Create it with `create_artifact` (`kind: "document"`), a specific title and
the full skeleton, one unique placeholder comment per section:

```markdown
# Q3 Battery Supplier Review

*For procurement leads. Covers Q3 cell suppliers, not packs. Draft of 9 Oct 2026.*

## Summary
<!-- draft:summary (answer: move to a 70/30 split favouring Supplier B) -->

## Situation and question
<!-- draft:context -->

## 1. <finding stated as a claim>
<!-- draft:finding-1 -->

## 2. <finding stated as a claim>
<!-- draft:finding-2 -->

## Recommendations
<!-- draft:recommendations -->

## Risks and open questions
<!-- draft:risks -->

## Sources
<!-- draft:sources -->
```

A decision memo has no Summary: its first section is the Recommendation.

## Formatting

- **Tables** when the same shape repeats three or more times with the same
  fields. Numbers in a column share their decimals; right-align the column
  (`|---:|`).
- **Callouts** as blockquotes, only for a point that would derail the
  paragraph: `> **Risk:** ...`, `> **Decision needed:** ...`.
- **Diagrams** in fenced `mermaid` blocks for flows, sequences, timelines and
  structures; the patterns in [diagrams](diagrams.md) apply.
- **Images** (a screenshot, a chart exported from a tool, a photo the user
  gave you): add each with `add_artifact_asset` and embed it by its relative
  path, `![What it shows](assets/funnel.png)`, with alt text saying what it
  shows. Never link an image on another host.
- **Key figures** in bold inside sentences.
- **Math** inline with `$...$` when it helps.
- **Citations** as `[1]`, `[2]` in the text with a numbered Sources section
  (file names, links, dates).
- Avoid: emoji, decorative horizontal rules between sections, headings
  deeper than three levels, a bold label on every bullet, walls of bullets
  with no reasoning.

Markdown is not rendered by `view_artifact`; check a document by reading it
back with `read`.
