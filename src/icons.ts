// Inline SVG icons (bundled; no icon font / CDN). 16px, stroke = currentColor.
const paths: Record<string, string> = {
  open: '<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v1"/><path d="M2 5v7.5A1 1 0 0 0 3 13.5h9.6a1 1 0 0 0 1-.8L14.9 8a.8.8 0 0 0-.8-1H5a1 1 0 0 0-1 .8L2.6 13"/>',
  edit: '<path d="M10.5 2.5l3 3L6 13H3v-3z"/><path d="M9 4l3 3"/>',
  reload: '<path d="M13.5 8A5.5 5.5 0 1 1 11.8 4"/><path d="M13.5 2v3.5H10"/>',
  layout: '<rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/><path d="M2.5 6.5h11M6.5 6.5v7"/>',
  settings: '<circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.6M8 12.6v1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M1.8 8h1.6M12.6 8h1.6M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1"/>',
  export: '<path d="M8 2v8M4.8 6.8L8 10l3.2-3.2"/><path d="M2.5 11v1.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V11"/>',
  image: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5.8" cy="6.5" r="1.2"/><path d="M14 11l-3.5-3.5L4 13"/>',
  pen: '<path d="M2 14c2-1 3-3.5 5-5.5s4-3.5 5-4.5 1.6-.2 1 .8c-1 1.6-3.5 4.6-6 6.2-1.5 1-3.2 1.6-5 3z"/>',
  trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.6a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.6"/>',
  text: '<path d="M3 4V3h10v1M8 3v10M6 13h4"/>',
  calendar: '<rect x="2.5" y="3.5" width="11" height="10" rx="1.5"/><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3"/>',
  check: '<path d="M3 8.5l3 3 7-7"/>',
  file: '<path d="M4 1.8h5l3.5 3.5v8.4a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5V2.3a.5.5 0 0 1 .5-.5z"/><path d="M9 1.8v3.5h3.5"/>',
};

export function iconSvg(name: string, size = 16): string {
  return `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] ?? ""}</svg>`;
}

export function icon(name: string, size = 16): HTMLElement {
  const span = document.createElement("span");
  span.className = "icw";
  span.innerHTML = iconSvg(name, size);
  return span;
}
