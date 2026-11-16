import {
  createFileTreeIconResolver,
  getBuiltInFileIconColor,
  getBuiltInSpriteSheet,
} from "@pierre/trees";

const FILE_TYPE_ICON_RESOLVER = createFileTreeIconResolver();
export const FILE_TYPE_ICON_SPRITE = getBuiltInSpriteSheet("complete");

export function FileTypeIcon({
  path,
  monochrome = false,
  className = "",
}: {
  path?: string;
  monochrome?: boolean;
  className?: string;
}) {
  const icon = FILE_TYPE_ICON_RESOLVER.resolveIcon("file-tree-icon-file", path);
  const color = icon.token ? getBuiltInFileIconColor(icon.token) : undefined;
  const width = icon.width ?? 16;
  const height = icon.height ?? 16;
  return (
    <svg
      className={`size-4 shrink-0 ${className}`}
      viewBox={icon.viewBox ?? `0 0 ${width} ${height}`}
      data-icon-name={icon.remappedFrom ?? icon.name}
      data-icon-token={icon.token}
      style={!monochrome && color ? { color } : undefined}
      aria-hidden
    >
      <use href={`#${icon.name.replace(/^#/, "")}`} />
    </svg>
  );
}
