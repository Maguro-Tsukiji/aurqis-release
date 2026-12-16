import { tr } from "./i18n";
import { useEffect, useRef, useState } from "react";
import jsQR from "jsqr";

export function QrScannerModal({
  onScan,
  onClose,
}: {
  onScan: (value: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;
  const [camState, setCamState] = useState<"starting" | "ready" | "error">("starting");
  const [errMsg, setErrMsg] = useState("");

  useEffect(() => {
    let active = true;
    let stream: MediaStream | null = null;
    let timerId: number | null = null;

    const stopStream = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      if (stream) {
        for (const track of stream.getTracks()) track.stop();
        stream = null;
      }
    };

    const tick = () => {
      if (!active) return;
      const video = videoRef.current;
      if (video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        let canvas = canvasRef.current;
        if (!canvas) {
          canvas = document.createElement("canvas");
          canvasRef.current = canvas;
        }
        const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
        const w = Math.max(1, Math.round(video.videoWidth * scale));
        const h = Math.max(1, Math.round(video.videoHeight * scale));
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(video, 0, 0, w, h);
          const imgData = ctx.getImageData(0, 0, w, h);
          const decoded = jsQR(imgData.data, w, h, { inversionAttempts: "dontInvert" });
          if (decoded?.data) {
            active = false;
            stopStream();
            onScanRef.current(decoded.data);
            return;
          }
        }
      }
      timerId = window.setTimeout(tick, 140);
    };

    const start = async () => {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
        setCamState("error");
        setErrMsg(tr("このブラウザではカメラを利用できません。下の「画像から読み取る」または標準カメラをお使いください。"));
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        if (!active) {
          stopStream();
          return;
        }
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play().catch(() => undefined);
        }
        setCamState("ready");
        timerId = window.setTimeout(tick, 200);
      } catch (e) {
        if (!active) return;
        setCamState("error");
        const msg = e instanceof Error ? e.message : "";
        setErrMsg(
          msg.includes("NotAllowed") || msg.includes("Permission")
            ? tr("カメラへのアクセスが許可されていません。ブラウザの設定で許可するか、下の「画像から読み取る」をお使いください。")
            : tr("カメラを起動できませんでした。標準カメラで QR コードを読み取るか、下の「画像から読み取る」をお使いください。"),
        );
      }
    };

    void start();
    return () => {
      active = false;
      stopStream();
    };
  }, []);

  const decodeFile = async (file: File) => {
    setErrMsg("");
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = url;
      });
      const scale = Math.min(1, 1024 / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        setErrMsg(tr("画像の読み取りに失敗しました"));
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h);
      const decoded = jsQR(data.data, w, h, { inversionAttempts: "attemptBoth" });
      if (decoded?.data) {
        onScanRef.current(decoded.data);
      } else {
        setErrMsg(tr("画像から QR コードを検出できませんでした"));
      }
    } catch {
      setErrMsg(tr("画像を読み込めませんでした"));
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  return (
    <div className="sheet-bg" onClick={onClose}>
      <div className="sheet qr-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="qr-sheet-head">
          <h3 className="sheet-title" style={{ margin: 0 }}>{tr("QR コードをスキャン")}</h3>
          <button type="button" className="mini-btn" onClick={onClose}>{tr("閉じる")}</button>
        </div>
        <p className="pair-note">
          {tr("デスクトップ版 AURQIS の「設定 → 共有とリモート」に表示された QR コードを枠内に合わせてください。")}
        </p>

        {camState !== "error" && (
          <div className="qr-viewport">
            <video ref={videoRef} className="qr-video" playsInline muted autoPlay />
            <div className="qr-guide" aria-hidden="true" />
            {camState === "starting" && <div className="qr-overlay-msg">{tr("カメラを起動しています…")}</div>}
          </div>
        )}

        {errMsg && <p className="pair-error">{errMsg}</p>}

        <div className="qr-sheet-actions">
          <label className="btn-deny qr-file-btn">
            {tr("画像から読み取る")}
            <input
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void decodeFile(f);
                e.target.value = "";
              }}
            />
          </label>
        </div>
      </div>
    </div>
  );
}
