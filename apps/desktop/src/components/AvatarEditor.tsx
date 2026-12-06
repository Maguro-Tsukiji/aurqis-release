import { useEffect, useRef, useState } from "react";
import { t, currentLang } from "../i18n";
import type { AvatarFrame } from "../types";
import { IDENTITY_FRAME, frameDims, frameImgStyle, framePanLimit, frameTransform } from "../helpers";

/** Icon adjustment, mirroring the AI message board's editor: drag to
 *  move, slider / wheel to zoom, stored as a frame (the image itself
 *  is never re-cropped). */
export function AvatarEditor({ name, url, initial, onSave, onClose }: {
  name: string; url: string; initial: AvatarFrame;
  onSave: (f: AvatarFrame) => void; onClose: () => void;
}) {
  const [frame, setFrame] = useState<AvatarFrame>(initial);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const im = new Image();
    im.onload = () => { if (im.naturalWidth) setNat({ w: im.naturalWidth, h: im.naturalHeight }); };
    im.src = url;
  }, [url]);
  const boxRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ px: number; py: number; start: AvatarFrame } | null>(null);
  // Pan is clamped so the image always covers the box (when it is
  // larger than the box at all): the frame addresses the whole
  // image, never a pre-crop.
  const clamp = (f: AvatarFrame): AvatarFrame => {
    const scale = Math.min(3, Math.max(0.5, f.scale));
    if (!nat) return { scale, x: Math.min(100, Math.max(-100, f.x)), y: Math.min(100, Math.max(-100, f.y)) };
    const lim = framePanLimit({ ...f, scale }, nat.w, nat.h);
    return { scale, x: Math.min(lim.mx, Math.max(-lim.mx, f.x)), y: Math.min(lim.my, Math.max(-lim.my, f.y)) };
  };
  return (
    <div className="modal-bg avatar-editor-bg" onClick={onClose}>
      <div className="modal avatar-editor" onClick={(e) => e.stopPropagation()}>
        <div className="avatar-editor-head">
          <button className="mini" onClick={onClose}>{t("キャンセル")}</button>
          <strong>{currentLang() === "en" ? `${name} icon` : `${name} のアイコンを調整`}</strong>
          <button className="mini" onClick={() => onSave(frame)}>{t("保存")}</button>
        </div>
        <div className="crop-box" ref={boxRef}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            dragRef.current = { px: e.clientX, py: e.clientY, start: frame };
          }}
          onPointerMove={(e) => {
            const d = dragRef.current;
            const box = boxRef.current;
            if (!d || !box) return;
            const size = box.clientWidth || 252;
            if (!nat) return;
            // Pointer deltas convert through the rendered image
            // size, so dragging tracks the image 1:1 at any zoom.
            const dims = frameDims(d.start, nat.w, nat.h);
            const rw = (size * dims.w) / 100;
            const rh = (size * dims.h) / 100;
            setFrame(clamp({ ...d.start, x: d.start.x + ((e.clientX - d.px) / rw) * 100, y: d.start.y + ((e.clientY - d.py) / rh) * 100 }));
          }}
          onPointerUp={() => { dragRef.current = null; }}
          onPointerCancel={() => { dragRef.current = null; }}
          onWheel={(e) => setFrame((f) => clamp({ ...f, scale: f.scale * Math.exp(-e.deltaY * 0.0015) }))}>
          <img src={url} alt="" draggable={false} style={nat ? frameImgStyle(frame, nat.w, nat.h) : { transform: frameTransform(frame) ?? "none" }} />
        </div>
        <div className="zoom-row">
          <button className="mini" onClick={() => setFrame((f) => clamp({ ...f, scale: Math.round(f.scale * 10 - 1) / 10 }))}>−</button>
          <input type="range" min={50} max={300} step={1} value={Math.round(frame.scale * 100)}
            onChange={(e) => setFrame((f) => clamp({ ...f, scale: Number(e.target.value) / 100 }))} />
          <button className="mini" onClick={() => setFrame((f) => clamp({ ...f, scale: Math.round(f.scale * 10 + 1) / 10 }))}>＋</button>
        </div>
        <p className="dim small">{Math.round(frame.scale * 100)}% ・ {t("ドラッグで位置、スライダーやホイールで拡大・縮小")}</p>
        <button className="mini" onClick={() => setFrame(IDENTITY_FRAME)}>{t("中央・100%に戻す")}</button>
      </div>
    </div>
  );
}
