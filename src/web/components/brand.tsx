import './brand.css';
export function BrandMark({ small = false }: { small?: boolean }) {
  return (
    <span className={`brand-glyph ${small ? 'brand-glyph-small' : ''}`} aria-hidden="true">
      <img src="/nod-character.png" alt="" draggable={false} />
    </span>
  );
}
