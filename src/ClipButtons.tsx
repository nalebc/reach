import { ClipboardPaste, Smartphone } from "lucide-react";

// `press` sends the copy or paste shortcut; the typing row passes its own,
// guarded to the field being typed in.
export type ClipKeys = {
  copy: (press?: () => unknown) => void;
  paste: (press?: () => unknown) => void;
  // The next paste comes from the phone (it may have something new).
  phone: boolean;
};

export function PasteIcon({ phone, size }: { phone: boolean; size: number }) {
  return (
    <span className="paste-icon">
      <ClipboardPaste size={size} />
      {phone && <Smartphone className="paste-icon-phone" size={11} strokeWidth={2.4} />}
    </span>
  );
}
