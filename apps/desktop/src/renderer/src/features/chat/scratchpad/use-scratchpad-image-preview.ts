import { useEffect, useState } from 'react';
import type { ScratchRefPart } from 'cairnly-runtime-bindings/scratchpad';

export function isScratchImage(reference: ScratchRefPart): boolean {
  return reference.scratchType === 'file'
    && reference.target.kind === 'local_content'
    && reference.target.mediaType.toLowerCase().startsWith('image/');
}

export function useImageObjectUrl(
  blob: Blob | null,
  mediaTypeOverride?: string,
): string | null {
  const mediaType = mediaTypeOverride === undefined ? blob?.type ?? '' : mediaTypeOverride;
  const [objectUrl, setObjectUrl] = useState<string | null>(null);

  useEffect(() => {
    const normalizedMediaType = mediaType.toLowerCase();
    if (!blob || !normalizedMediaType.startsWith('image/')) {
      setObjectUrl(null);
      return;
    }
    const previewBlob = blob.type.toLowerCase() === normalizedMediaType
      ? blob
      : new Blob([blob], { type: normalizedMediaType });
    const nextUrl = URL.createObjectURL(previewBlob);
    setObjectUrl(nextUrl);
    return () => URL.revokeObjectURL(nextUrl);
  }, [blob, mediaType]);

  return objectUrl;
}

export function useScratchpadImagePreview(
  reference: ScratchRefPart,
  loadImage: ((signal: AbortSignal) => Promise<Blob>) | null,
): string | null {
  const [imageBlob, setImageBlob] = useState<Blob | null>(null);
  const imageReference = isScratchImage(reference);

  useEffect(() => {
    setImageBlob(null);
    if (!imageReference || !loadImage) return;

    const abortController = new AbortController();
    void loadImage(abortController.signal).then((blob) => {
      if (!abortController.signal.aborted && blob.type.toLowerCase().startsWith('image/')) {
        setImageBlob(blob);
      }
    }).catch(() => {
      // Thumbnails are progressive UI. Keep the file icon when previewing is
      // unsupported or the local runtime becomes temporarily unavailable.
    });
    return () => abortController.abort();
  }, [
    imageReference,
    loadImage,
    reference.refId,
    reference.target.kind,
    reference.target.kind === 'local_content' ? reference.target.sha256 : null,
  ]);

  return useImageObjectUrl(imageBlob);
}
