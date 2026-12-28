import type { SVGProps } from "react";

// Lucide icons, license in public/lucide-LICENSE.txt.
function Icon(props: SVGProps<SVGSVGElement>) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props} />;
}

export function ArrowUpRight(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <path d="M7 7h10v10" />
    <path d="M7 17 17 7" />
  </Icon>;
}
export function Download(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <path d="M12 15V3" />
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <path d="m7 10 5 5 5-5" />
  </Icon>;
}
export function Play(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />
  </Icon>;
}
export function Pause(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <rect x="14" y="3" width="5" height="18" rx="1" />
    <rect x="5" y="3" width="5" height="18" rx="1" />
  </Icon>;
}
export function Menu(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <path d="M4 5h16" />
    <path d="M4 12h16" />
    <path d="M4 19h16" />
  </Icon>;
}
export function X(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </Icon>;
}
export function ArrowLeft(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <path d="m12 19-7-7 7-7" />
    <path d="M19 12H5" />
  </Icon>;
}
export function ArrowRight(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <path d="M5 12h14" />
    <path d="m12 5 7 7-7 7" />
  </Icon>;
}
export function ChevronDown(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <path d="m6 9 6 6 6-6" />
  </Icon>;
}
export function ChevronRight(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <path d="m9 18 6-6-6-6" />
  </Icon>;
}
export function ChevronLeft(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <path d="m15 18-6-6 6-6" />
  </Icon>;
}
export function Search(props: SVGProps<SVGSVGElement>) {
  return <Icon {...props}>
    <path d="m21 21-4.34-4.34" />
    <circle cx="11" cy="11" r="8" />
  </Icon>;
}
