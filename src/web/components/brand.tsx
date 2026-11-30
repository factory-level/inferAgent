// Modified by InferLab for the inferAgent local fork, 2026-11-29.
export function BrandMark({ small = false }: { small?: boolean }) {
  return (
    <span className={`brand-glyph ${small ? 'brand-glyph-small' : ''}`} aria-hidden="true">
      <img src="/inferlab-mark.svg" alt="" width="32" height="32" />
    </span>
  );
}
