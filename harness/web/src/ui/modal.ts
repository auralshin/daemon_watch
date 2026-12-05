type Modal = Pick<HTMLDialogElement, "open" | "showModal" | "close" | "querySelector">;

/** Matches the native modal to `open`; the cleanup closes it, so a screen hidden by <Activity> cannot leave an invisible modal making the page inert. */
export function syncModal(d: Modal, open: boolean): () => void {
  if (open && !d.open) {
    d.showModal();
    // showModal focuses the first focusable (the close button); prefer a marked or text field.
    (d.querySelector<HTMLElement>("[data-autofocus]") ?? d.querySelector<HTMLElement>("input:not([type=hidden]), textarea, select"))?.focus();
  }
  if (!open && d.open) d.close();
  return () => {
    if (d.open) d.close();
  };
}
