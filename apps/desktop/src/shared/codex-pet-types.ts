export type CodexPetSummary = { key: string; displayName: string; version: 1 | 2 };
export type CodexPetFrame = { width: number; height: number; columns: number; rows: number };
export type CodexPetAnimation = { frames: number[]; fps: number; loop: boolean };
export type CodexPetAsset = CodexPetSummary & {
  mimeType: 'image/png' | 'image/webp'; bytes: Uint8Array;
  frame: CodexPetFrame; animations: Record<string, CodexPetAnimation>;
};
