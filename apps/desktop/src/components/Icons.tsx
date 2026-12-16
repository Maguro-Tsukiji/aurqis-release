import { useLayoutEffect, useRef, useState } from "react";
import type { SyntheticEvent } from "react";
import type { AvatarFrame, RightTabKind } from "../types";
import { AGENT_COLORS, frameImgStyle, frameTransform, isBrowserRightTab } from "../helpers";

const browserActionPaths = {
  back: "M19 12H5m7-7-7 7 7 7",
  forward: "M5 12h14m-7-7 7 7-7 7",
  reload: "M20 4v6h-6m6 0a8 8 0 1 0 .2 4",
  home: "m2.5 10.5 9.5-8 9.5 8M5 9v12h5v-7h4v7h5V9",
  copy: "M9 9h12v12H9zM6 16H3V3h13v3",
  pick: "M10 4H4v6m0 4v3m3 3h3m4-16h3m3 3v3M11 11l10 4-4.5 1.5L15 21z",
  expand: "M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5",
  restore: "M9 4v5H4m16 0h-5V4m0 16v-5h5M4 15h5v5",
};

export function BrowserActionIco({ kind, size = 14 }: { kind: keyof typeof browserActionPaths; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: "none" }}>
      <path d={browserActionPaths[kind]} />
    </svg>
  );
}

export function ExternalLinkIco({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: "none" }}>
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <polyline points="15 3 21 3 21 9" />
      <line x1="10" y1="14" x2="21" y2="3" />
    </svg>
  );
}

/* Settings/sidebar icons: one stroke family (Feather-style, ISC),
   shared with the mobile app, instead of emoji glyphs. */
export function NavIco({ kind, size = 18 }: { kind: "gear" | "palette" | "bot" | "plug" | "db" | "info" | "user" | "globe" | "keyboard" | "clock"; size?: number }) {
  const common = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true, style: { flex: "none" as const } };
  if (kind === "gear") return (<svg {...common}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>);
  if (kind === "palette") return (<svg {...common}><circle cx="13.5" cy="6.5" r="1.15" fill="currentColor" stroke="none" /><circle cx="17.5" cy="10.5" r="1.15" fill="currentColor" stroke="none" /><circle cx="8.5" cy="7.5" r="1.15" fill="currentColor" stroke="none" /><circle cx="6.5" cy="12.5" r="1.15" fill="currentColor" stroke="none" /><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z" /></svg>);
  if (kind === "bot") return (<svg {...common}><path d="M12 8V5" /><circle cx="12" cy="3.5" r="1" fill="currentColor" stroke="none" /><rect x="4.5" y="8" width="15" height="11.5" rx="3" /><circle cx="9.3" cy="13.5" r="1.15" fill="currentColor" stroke="none" /><circle cx="14.7" cy="13.5" r="1.15" fill="currentColor" stroke="none" /><path d="M9.5 16.8h5" /></svg>);
  if (kind === "plug") return (<svg {...common}><rect x="3" y="3" width="7.5" height="7.5" rx="1.8" /><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8" /><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8" /><path d="M17.2 13.5v7.5M13.5 17.2h7.5" /></svg>);
  if (kind === "user") return (<svg {...common}><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>);
  if (kind === "keyboard") return (<svg {...common}><rect x="2" y="5.5" width="20" height="13" rx="2.5" /><path d="M6 9.5h.01M10 9.5h.01M14 9.5h.01M18 9.5h.01M6 13h.01M18 13h.01M9.5 14.8h5" /></svg>);
  if (kind === "clock") return (<svg {...common}><circle cx="12" cy="12" r="9.5" /><path d="M12 6.5V12l3.5 2" /></svg>);
  if (kind === "globe") return (<svg {...common}><circle cx="12" cy="12" r="9.5" /><path d="M2.5 12h19" /><path d="M12 2.5a14.5 14.5 0 0 1 0 19 14.5 14.5 0 0 1 0-19Z" /></svg>);
  if (kind === "db") return (<svg {...common}><ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" /><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" /></svg>);
  return (<svg {...common}><circle cx="12" cy="12" r="10" /><path d="M12 16v-4" /><path d="M12 8h.01" /></svg>);
}

/** Item 102: folder icon in the UI's outline style (replaces the
 * 📁 emoji; a filled Material folder clashed with the theme, so
 * this uses a thin line folder in the surrounding text color). */
export function FolderIco({ size = 16 }: { size?: number }) {
  return (<svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" style={{ flex: "none", verticalAlign: -2 }}><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>);
}

export function RightTabIco({ kind, size = 13 }: { kind: RightTabKind; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    style: { flex: "none" as const },
  };
  if (kind.startsWith("newtab")) return <svg {...common}><path d="M12 4v16m-8-8h16" /></svg>;
  if (kind === "project-files") return <svg {...common}><path d="M3 6h6l2 2h10v11H3z" /></svg>;
  if (kind === "artifacts" || kind.startsWith("file:")) return <svg {...common}><path d="M5 3h9l5 5v13H5z M14 3v6h5 M8 13h8m-8 4h6" /></svg>;
  if (kind.startsWith("app:")) return <svg {...common}><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/></svg>;
  if (isBrowserRightTab(kind)) {
    return <svg {...common}><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" /></svg>;
  }
  if (kind === "tasks") {
    return (
      <svg {...common}>
        <path d="M3.5 6.5 5 8l3-3" />
        <path d="M11 6.5h9.5" />
        <path d="M3.5 12.5 5 14l3-3" />
        <path d="M11 12.5h9.5" />
        <path d="M11 18.5h9.5" />
        <circle cx="5.5" cy="18.5" r="1.2" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (kind === "diff") {
    return (
      <svg {...common}>
        <path d="M12 4v8" />
        <path d="M8 8h8" />
        <path d="M8 17h8" />
      </svg>
    );
  }
  if (kind === "usage") {
    return (
      <svg {...common}>
        <path d="M18 20V10" />
        <path d="M12 20V4" />
        <path d="M6 20v-6" />
      </svg>
    );
  }
  if (kind === "github") {
    return (
      <svg {...common}>
        <circle cx="6" cy="6" r="2.5" />
        <circle cx="18" cy="18" r="2.5" />
        <path d="M13 6h3a2 2 0 0 1 2 2v7.5" />
        <path d="M6 8.5V21" />
      </svg>
    );
  }
  if (kind === "issues") return <svg {...common}><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="2.5" /></svg>;
  if (kind === "activity") {
    return (
      <svg {...common}>
        <polyline points="22 12 18 12 15 20 9 4 6 12 2 12" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <circle cx="12" cy="12" r="9.5" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </svg>
  );
}

const avatarNaturalSizes = new Map<string, { w: number; h: number }>();

function useAvatarNaturalSize(src?: string) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const cached = src ? avatarNaturalSizes.get(src) ?? null : null;
  const [nat, setNat] = useState<{ src: string; w: number; h: number } | null>(
    src && cached ? { src, ...cached } : null,
  );

  const record = (targetSrc: string, w: number, h: number) => {
    if (!w || !h) return;
    avatarNaturalSizes.set(targetSrc, { w, h });
    setNat((prev) =>
      prev && prev.src === targetSrc && prev.w === w && prev.h === h
        ? prev
        : { src: targetSrc, w, h },
    );
  };

  useLayoutEffect(() => {
    if (!src) return;
    const hit = avatarNaturalSizes.get(src);
    if (hit) {
      record(src, hit.w, hit.h);
      return;
    }
    const im = imgRef.current;
    if (im && im.complete && im.naturalWidth > 0 && im.naturalHeight > 0) {
      record(src, im.naturalWidth, im.naturalHeight);
    }
  }, [src]);

  const activeNat = src && nat?.src === src ? nat : cached;
  const onLoad = (e: SyntheticEvent<HTMLImageElement>) => {
    if (!src) return;
    const im = e.currentTarget;
    record(src, im.naturalWidth, im.naturalHeight);
  };

  return { imgRef, nat: activeNat, onLoad };
}

export function AgentAvatar({ id, label, avatars, frames }: { id: string; label: string; avatars: Record<string, string>; frames?: Record<string, AvatarFrame> }) {
  const src = avatars[id]?.trim() || undefined;
  const { imgRef, nat, onLoad } = useAvatarNaturalSize(src);
  if (src) {
    // Whole-image framing: once the natural size is known the img
    // is sized by cover-fit and panned by the frame; before that,
    // a plain cover render stands in for the first paint.
    return (
      <span className="avatar avatar-clip">
        <img ref={imgRef} src={src} alt="" draggable={false}
          onLoad={onLoad}
          style={nat ? frameImgStyle(frames?.[id], nat.w, nat.h) : { transform: frameTransform(frames?.[id]) ?? "none" }} />
      </span>
    );
  }
  return <span className="avatar" style={{ background: AGENT_COLORS[id] ?? "#666" }}>{label.slice(0, 1)}</span>;
}

export function UserAvatar({ label, src, frame, className }: { label: string; src?: string | null; frame?: AvatarFrame; className?: string }) {
  const trimmed = src?.trim() || undefined;
  const { imgRef, nat, onLoad } = useAvatarNaturalSize(trimmed);
  const cls = className ? ` ${className}` : "";
  if (trimmed) {
    return (
      <span className={`avatar avatar-clip${cls}`}>
        <img ref={imgRef} src={trimmed} alt="" draggable={false}
          onLoad={onLoad}
          style={nat ? frameImgStyle(frame, nat.w, nat.h) : { transform: frameTransform(frame) ?? "none" }} />
      </span>
    );
  }
  return <span className={`avatar user-av${cls}`}>{label.slice(0, 1)}</span>;
}
