/** A section label on the Artifacts page: short, sentence case and quiet, so the artifacts lead. */

export function LibraryGroupHeading({ id, title }: { id: string; title: string }) {
  return (
    <h2 id={id} className="text-sm text-muted-foreground">
      {title}
    </h2>
  );
}
