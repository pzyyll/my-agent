import QRCode from "qrcode";
import { useEffect, useState } from "react";

/** Renders an otpauth:// URI locally as SVG without contacting any external service. */
export function QrCode({ value, size = 164 }: { value: string; size?: number }) {
  const [dataUrl, setDataUrl] = useState<string>("");

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(value, { width: size, margin: 1, color: { dark: "#000000", light: "#FFFFFF" } })
      .then((url) => {
        if (active) setDataUrl(url);
      })
      .catch(() => {
        if (active) setDataUrl("");
      });
    return () => {
      active = false;
    };
  }, [value, size]);

  if (!dataUrl) {
    return (
      <div
        className="flex items-center justify-center rounded-[var(--radius-field)] border border-[var(--color-border)] text-xs text-[var(--color-muted)]"
        style={{ width: size, height: size }}
      >
        生成二维码…
      </div>
    );
  }
  return (
    <img
      src={dataUrl}
      width={size}
      height={size}
      alt="TOTP Authenticator 二维码"
      className="rounded-[var(--radius-field)] border border-[var(--color-border-strong)] bg-white p-1"
    />
  );
}
