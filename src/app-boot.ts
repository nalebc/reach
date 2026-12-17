// The connection screen must stay attached until the workspace code loads.
// Otherwise a failed import tries to report its error into a detached element.
export async function openReach(
  load: () => Promise<unknown>,
  loading: HTMLElement | null = document.getElementById("reach-startup"),
  waitMs = 20000,
) {
  // A dynamic import can remain pending after sleep. Keep the import alive
  // so a late success still opens the workspace without another navigation.
  const timer = setTimeout(() => {
    if (loading?.isConnected) offerReload(loading, "Reach is taking longer than expected");
  }, waitMs);
  try {
    await load();
    loading?.remove();
    return true;
  } catch (error) {
    console.error("Reach couldn't load its interface.", error);
    const host = loading?.isConnected
      ? loading
      : document.getElementById("root");
    if (host) offerReload(host, "Reach couldn't open");
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function offerReload(host: HTMLElement, message: string) {
  const recovery = document.createElement("section");
  recovery.setAttribute("role", "alert");
  recovery.style.cssText =
    "min-height:100dvh;display:grid;align-content:center;justify-items:start;gap:16px;padding:32px;box-sizing:border-box;background:#131314;color:#ececee;font:16px/1.5 system-ui,sans-serif";
  const title = document.createElement("h1");
  title.textContent = message;
  title.style.cssText = "margin:0;font-size:28px";
  const detail = document.createElement("p");
  detail.textContent =
    "Check your connection, then reload Reach. Your saved computers and connections are still here.";
  detail.style.cssText = "margin:0;max-width:38em;color:#adadb3";
  const reload = document.createElement("a");
  reload.textContent = "Reload Reach";
  const url = new URL(location.href);
  url.searchParams.set("reach-update", String(Date.now()));
  reload.href = url.href;
  reload.style.cssText =
    "display:inline-block;padding:12px 20px;border-radius:10px;background:#a9c6ef;color:#131314;text-decoration:none;font-weight:600";
  recovery.append(title, detail, reload);
  host.replaceChildren(recovery);
}
