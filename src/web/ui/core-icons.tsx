import type { LucideIcon } from 'lucide-react';
import type { JSX, SVGProps } from 'react';
import { clsx as cn } from 'clsx';
import type { IconDrawing } from './icon-drawings';

export type IconProps = Omit<SVGProps<SVGSVGElement>, 'ref'> & {
  size?: number;
  solid?: boolean;
  strokeWidth?: number | string;
};

export type IconComponent = (props: IconProps) => JSX.Element;

export function lucideIcon(Component: LucideIcon): IconComponent {
  return function Icon({ solid, ...props }) {
    void solid;
    return <Component {...props} />;
  };
}

export function n8nIcon(drawing: IconDrawing): IconComponent {
  return function Icon({ size = 16, solid = false, strokeWidth, className, ...props }) {
    void strokeWidth;
    const small = size <= 14 ? (solid ? drawing.solid12 : drawing.outline12) : undefined;
    const path = small ?? (solid ? drawing.solid16 : drawing.outline16);
    const grid = small ? 12 : 16;
    const pixels = small ? 12 : size <= 18 ? 16 : size;
    const labelled = Boolean(props['aria-label'] || props['aria-labelledby'] || props.role);
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={pixels}
        height={pixels}
        viewBox={typeof path === 'string' ? `0 0 ${grid} ${grid}` : path.viewBox}
        fill="currentColor"
        aria-hidden={labelled ? undefined : true}
        className={cn('icon', className)}
        {...props}
      >
        <path d={typeof path === 'string' ? path : path.d} />
      </svg>
    );
  };
}

export const ArrowUp = n8nIcon({
  outline16: 'M15.56 8 14.5 9.06 8.75 3.31v11.94h-1.5V3.31L1.5 9.06.44 8 8 .44z',
  solid16: 'M15.768 8 14 9.768l-4.75-4.75V15.25h-2.5V5.018L2 9.768.232 8 8 .232z',
  outline12:
    'm6.424.826 4.75 4.75.425.424-.849.849-.424-.425L6.6 2.697v8.653H5.4V2.697L1.674 6.424l-.424.425L.401 6l.425-.424 4.75-4.75L6 .401z',
  solid12:
    'm6.637 1.113 4.25 4.25.636.637-1.273 1.272-.637-.635L6.9 3.924v7.226H5.1V3.924L2.387 6.637l-.637.635L.478 6l.635-.637 4.25-4.25L6 .478z',
});

export const X = n8nIcon({
  outline16: 'm15.06 2-6 6 6 6L14 15.06l-6-6-6 6L.94 14l6-6-6-6L2 .94l6 6 6-6z',
  solid16:
    'M8 6.232 13.648.584l1.768 1.768L9.768 8l5.646 5.647-1.767 1.767L8 9.768l-5.648 5.648-1.768-1.768L6.232 8 .582 2.35 2.35.582z',
  outline12:
    'm11.099 1.75-.425.424L6.848 6l3.826 3.826.425.424-.849.849-.424-.425L6 6.848l-3.826 3.826-.424.425-.849-.849.425-.424L5.152 6 1.326 2.174.901 1.75 1.75.901l.424.425L6 5.152l3.826-3.826.424-.425z',
  solid12:
    'm11.523 1.75-.635.637L7.274 6l3.614 3.613.635.637-1.272 1.273-.637-.636-3.613-3.614-3.613 3.614-.637.636L.479 10.25l.635-.637L4.728 6 1.114 2.387.48 1.75 1.75.478l.637.635L6 4.727l3.613-3.614.637-.635z',
});
