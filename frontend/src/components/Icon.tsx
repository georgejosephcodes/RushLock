const PATHS = {
  operations: 'M2.5 9h3l2-5 3.5 9 2-4h2.5',
  simulator: 'M2.5 4.5h7M2.5 9h12M2.5 13.5h9',
  reservation: 'M4.5 8V6a4.5 4.5 0 0 1 9 0v2M3.5 8h11v7h-11z',
  system: 'M6.5 2.5h5v4h-5zM2.5 11.5h5v4h-5zM10.5 11.5h5v4h-5zM9 6.5V9M5 11.5V9h8v2.5',
  engineering: 'M4 2.5h10v13H4zM6.5 6h5M6.5 9h5M6.5 12h3',
  admin: 'M9 2.5l5.5 2v4c0 3.5-2.3 5.8-5.5 7-3.2-1.2-5.5-3.5-5.5-7v-4zM6.5 9l2 2 3-3.5',
  check: 'M4 9.5l3.5 3.5L14 5.5',
  cross: 'M5 5l8 8M13 5l-8 8',
  clock: 'M9 2.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM9 5.5V9l2.5 1.5',
  play: 'M6 4l7 5-7 5z',
};

export type IconName = keyof typeof PATHS;

export const Icon = ({ name, size = 18 }: { name: IconName; size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 18 18"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    style={{ flex: 'none' }}
  >
    <path d={PATHS[name]} />
  </svg>
);
