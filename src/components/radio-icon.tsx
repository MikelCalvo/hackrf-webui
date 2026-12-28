const paths = {
  pause: "M7 5h3v14H7z M14 5h3v14h-3z",
  rewind: "M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2",
  download: "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",
  play: "M7 4v16l13-8z",
  stop: "M5 5h14v14H5z",
  refresh: "M20 11a8 8 0 1 0-2 6M20 4v7h-7",
  speaker: "M3 9h4l5-4v14l-5-4H3z M16 8q4 4 0 8 M19 5q7 7 0 14",
  muted: "M3 9h4l5-4v14l-5-4H3z M16 9l6 6m0-6-6 6",
};

export function RadioIcon({ name }: { name: keyof typeof paths }) {
  return (
    <svg aria-hidden="true" className="inline-block size-4 shrink-0 align-middle" viewBox="0 0 24 24"
      fill={name === "play" || name === "stop" ? "currentColor" : "none"}
      stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}
