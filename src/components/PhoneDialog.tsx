import { useEffect, useMemo } from 'react';
import qrcode from 'qrcode-generator';
import type { PhoneRemote } from '@/store/usePhoneRemote';
import '@/styles/settings.css';

/** Light around the code, in modules: scanners need it. */
const QUIET_ZONE = 4;
const REFRESH_MS = 3000;

function QrCode({ text }: { text: string }) {
  const { path, size } = useMemo(() => {
    const code = qrcode(0, 'M');
    code.addData(text);
    code.make();
    const count = code.getModuleCount();
    let path = '';
    for (let row = 0; row < count; row++) {
      for (let col = 0; col < count; col++) {
        if (code.isDark(row, col)) path += `M${col + QUIET_ZONE} ${row + QUIET_ZONE}h1v1h-1z`;
      }
    }
    return { path, size: count + QUIET_ZONE * 2 };
  }, [text]);
  return (
    <svg className="phone-code" viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label="QR code with the page's address">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

/** Switches the phone page on and off, and shows the code that opens it. */
export function PhoneDialog({ phone, onClose }: { phone: PhoneRemote; onClose: () => void }) {
  const { status, error, start, stop, refresh } = phone;
  const { on, url, phones } = status;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // The address follows the network the Mac is on.
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [on, refresh]);

  return (
    <div className="settings-backdrop" onClick={onClose}>
      <div className="settings phone" role="dialog" aria-label="Queue on your phone" onClick={(e) => e.stopPropagation()}>
        <div className="settings-head">
          <span className="settings-title">Queue on your phone</span>
          <button className="settings-close" onClick={onClose} title="Close (Esc)">
            Close
          </button>
        </div>
        {on ? (
          <>
            {url ? (
              <>
                <QrCode text={url} />
                <p className="phone-url">{url}</p>
                <p className="settings-note">
                  Scan the code with the phone's camera. The phone must be on the same Wi-Fi as this Mac; if macOS asks about incoming
                  connections, allow them.
                </p>
              </>
            ) : (
              <p className="settings-note restart">This Mac is not on a network. Join the Wi-Fi the phone is on, or the phone's hotspot.</p>
            )}
            <div className="phone-foot">
              <span>{phones === 0 ? 'No phone connected' : phones === 1 ? '1 phone connected' : `${phones} phones connected`}</span>
              <button className="settings-close" onClick={stop}>
                Turn off
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="settings-note">
              Opens the library and the queue on a phone on the same Wi-Fi, to add tracks and change their order. Anyone with the code can
              change the queue until you turn it off; the next time there is a new code.
            </p>
            <div className="phone-foot">
              <span />
              <button className="settings-close" onClick={start}>
                Turn on
              </button>
            </div>
          </>
        )}
        {error && <p className="settings-error">{error}</p>}
      </div>
    </div>
  );
}
