import { useEffect, useState } from "react";
import QRCode from "qrcode";

export function QrCode({
  value,
  size = 164,
  alt = "QR Code",
}: {
  value: string;
  size?: number;
  alt?: string;
}) {
  const [dataUrl, setDataUrl] = useState<string>("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    if (!value) {
      setDataUrl("");
      return;
    }
    void QRCode.toDataURL(value, {
      width: size * 2,
      margin: 2,
      errorCorrectionLevel: "M",
      color: {
        dark: "#111111",
        light: "#ffffff",
      },
    })
      .then((url) => {
        if (!cancelled) setDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) {
          setDataUrl("");
          setFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [value, size]);

  if (failed || !value) return null;
  return (
    <div className="remote-qr-frame" style={{ width: size, height: size }}>
      {dataUrl ? (
        <img
          src={dataUrl}
          alt={alt}
          width={size}
          height={size}
          className="remote-qr-img"
          draggable={false}
        />
      ) : (
        <div className="remote-qr-loading dim small">…</div>
      )}
    </div>
  );
}
