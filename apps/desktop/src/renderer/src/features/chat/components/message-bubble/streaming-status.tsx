import React from 'react';
import { Marker, MarkerContent } from '@/ui/marker';

type StreamingStatusProps = {
  label: string;
};

export function StreamingStatus({ label }: StreamingStatusProps) {
  const lines = label.split('\n');
  return (
    <Marker role="status" className="py-1">
      <MarkerContent className="shimmer">
        {lines.map((line, index) => (
          <React.Fragment key={`${index}-${line}`}>
            {index > 0 && <br />}
            {line}
          </React.Fragment>
        ))}
      </MarkerContent>
    </Marker>
  );
}
