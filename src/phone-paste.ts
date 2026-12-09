import type { DesktopAction, InputResult } from "./desktop-input-queue";

// Paste what's on this phone where the cursor is on the computer: the text
// goes onto the computer's clipboard, then ⌘V (ctrl+V on Windows) pastes it.
// `reading` must be started inside the tap (navigator.clipboard.readText()):
// phones refuse clipboard reads that come later.
// An empty phone clipboard, or the text Reach last saw there, pastes the
// computer's own clipboard instead: a false "fresh" never overwrites it.
export const PASTE_LIMIT = 16000;
export async function pasteFromPhone(
  reading: Promise<string>,
  send: (action: DesktopAction) => Promise<InputResult>,
  platform: string,
  {
    lastSeen,
    press,
  }: { lastSeen?: string; press?: () => unknown } = {},
): Promise<{ from: "phone" | "computer"; text: string }> {
  const paste = async () =>
    press
      ? press()
      : send({
          type: "key",
          key: "v",
          modifiers: [platform === "win32" ? "control" : "meta"],
        });
  let text: string;
  try {
    text = await reading;
  } catch {
    throw Error(
      "Allow pasting from this phone (tap Paste when it asks), then try again.",
    );
  }
  if (!text || text === lastSeen) {
    await paste();
    return { from: "computer", text };
  }
  if (new TextEncoder().encode(text).length > PASTE_LIMIT)
    throw Error("That's too long to paste in one go (16 KB at most).");
  await send({ type: "clipboard-write", text });
  await paste();
  return { from: "phone", text };
}
