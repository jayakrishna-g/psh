type PulseDotsProps = {
  label: string;
};

export function PulseDots({ label }: PulseDotsProps) {
  return (
    <div className="flex items-center gap-1.5 py-1">
      <div className="flex gap-0.5">
        {[0, 1, 2].map((index) => (
          <span
            key={index}
            className="block size-1 rounded-full bg-primary/60 animate-pulse-dot"
            style={{ animationDelay: `${String(index * 200)}ms` }}
          />
        ))}
      </div>
      <span className="text-xs text-muted-foreground/70">{label}</span>
    </div>
  );
}
