// Position marker. Driving: generic top-down vehicles (no makes or brand features) plus the owner's Land Cruiser,
// in any colour. Hiking: a walker, a dog, a cat or a horse in a round badge. Front / heading always points up.

export const VEHICLES = [
  ['cruiser', 'My Land Cruiser'],
  ['suv', 'Full-size 4x4'],
  ['short', 'Short 2-door 4x4'],
  ['pickup', 'Pickup'],
  ['van', 'Overland van'],
  ['utv', 'Buggy / UTV'],
  ['quad', 'Quad (ATV)'],
  ['bike', 'Dirt bike'],
  ['arrow', 'Arrow'],
  ['dot', 'Dot'],
];
export const HIKERS = [
  ['man', 'Man'],
  ['woman', 'Woman'],
  ['dog', 'Dog'],
  ['cat', 'Cat'],
  ['horse', 'Horse'],
  ['arrow', 'Arrow'],
  ['dot', 'Dot'],
];
export const COLORS = ['#f4f4f2', '#1d1f22', '#8c9196', '#c8b48a', '#8a5a2b', '#b3262d', '#e8742a', '#f2c230', '#2f6f3e', '#2b5fa8', '#5aa9e6', '#c04cff'];

// Darken (f < 0) or lighten (f > 0) a #rrggbb colour.
function shade(hex, f) {
  const n = parseInt(hex.slice(1), 16);
  const ch = (v) => Math.max(0, Math.min(255, Math.round(f < 0 ? v * (1 + f) : v + (255 - v) * f)));
  const r = ch(n >> 16), g = ch((n >> 8) & 255), b = ch(n & 255);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}
let uid = 0;
const okColor = (c, d) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : d);

export const CRUISER_SVG = `<svg viewBox="-40 -60 80 120" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <radialGradient id="halo" r="0.5"><stop offset="0.55" stop-color="rgba(47,155,255,0.35)"/><stop offset="1" stop-color="rgba(47,155,255,0)"/></radialGradient>
    <linearGradient id="paint" x1="0" x2="1"><stop offset="0" stop-color="#d9dbdc"/><stop offset="0.18" stop-color="#ffffff"/><stop offset="0.82" stop-color="#ffffff"/><stop offset="1" stop-color="#cfd2d4"/></linearGradient>
    <linearGradient id="glass" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3b4a55"/><stop offset="1" stop-color="#151d24"/></linearGradient>
  </defs>
  <circle r="56" fill="url(#halo)"/>
  <!-- heading cue -->
  <path d="M0 -58 L9 -46 L-9 -46 Z" fill="#2f9bff" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>
  <!-- tyres -->
  <rect x="-21" y="-31" width="7" height="15" rx="2.5" fill="#1a1a1a"/><rect x="14" y="-31" width="7" height="15" rx="2.5" fill="#1a1a1a"/>
  <rect x="-21" y="17" width="7" height="15" rx="2.5" fill="#1a1a1a"/><rect x="14" y="17" width="7" height="15" rx="2.5" fill="#1a1a1a"/>
  <!-- body -->
  <rect x="-18.5" y="-42" width="37" height="84" rx="8" fill="url(#paint)" stroke="#6b7177" stroke-width="1.2"/>
  <!-- bonnet line + grille hint -->
  <path d="M-14 -40 Q0 -43 14 -40" fill="none" stroke="#9aa0a5" stroke-width="1"/>
  <rect x="-9" y="-42.5" width="18" height="2.2" rx="1" fill="#55595d"/>
  <!-- headlights -->
  <rect x="-17" y="-41.5" width="7" height="3.2" rx="1.4" fill="#fff6c8" stroke="#8b8f93" stroke-width="0.6"/>
  <rect x="10" y="-41.5" width="7" height="3.2" rx="1.4" fill="#fff6c8" stroke="#8b8f93" stroke-width="0.6"/>
  <!-- mirrors -->
  <rect x="-23" y="-17" width="5" height="3.5" rx="1.5" fill="#e8e9ea" stroke="#6b7177" stroke-width="0.8"/>
  <rect x="18" y="-17" width="5" height="3.5" rx="1.5" fill="#e8e9ea" stroke="#6b7177" stroke-width="0.8"/>
  <!-- windscreen -->
  <path d="M-15 -15 Q0 -19 15 -15 L13 -6 Q0 -8 -13 -6 Z" fill="url(#glass)"/>
  <!-- side glass -->
  <path d="M-16.5 -4 L-14.5 -4 L-14.5 25 L-16.5 26 Z" fill="#243039"/><path d="M16.5 -4 L14.5 -4 L14.5 25 L16.5 26 Z" fill="#243039"/>
  <!-- roof -->
  <rect x="-13" y="-5.5" width="26" height="32" rx="3" fill="#f7f7f6" stroke="#b9bdc0" stroke-width="0.8"/>
  <!-- roof rails -->
  <rect x="-12" y="-4" width="2" height="29" rx="1" fill="#a8adb1"/><rect x="10" y="-4" width="2" height="29" rx="1" fill="#a8adb1"/>
  <!-- rear window -->
  <path d="M-13 28 Q0 30 13 28 L14 35 Q0 37 -14 35 Z" fill="url(#glass)"/>
  <!-- tail lights -->
  <rect x="-17.5" y="37" width="5" height="4" rx="1.2" fill="#d6272e"/><rect x="12.5" y="37" width="5" height="4" rx="1.2" fill="#d6272e"/>
  <!-- spare wheel cover hint -->
  <rect x="-4" y="40" width="8" height="2" rx="1" fill="#7d8287"/>
</svg>
`;
export const ARROW_SVG = '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="46" fill="rgba(47,155,255,.22)"/><path d="M50 8 L80 84 L50 66 L20 84 Z" fill="#2f9bff" stroke="#fff" stroke-width="6" stroke-linejoin="round"/></svg>';
const dotSVG = (c) => `<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="46" fill="rgba(47,155,255,.22)"/><path d="M50 4 L60 22 L40 22 Z" fill="${c}" stroke="#fff" stroke-width="3" stroke-linejoin="round"/><circle cx="50" cy="52" r="18" fill="${c}" stroke="#fff" stroke-width="6"/></svg>`;

const tyre = (x, y, w = 7, h = 15) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="2.5" fill="#1a1a1a"/>`;
const GLASS = '#1d2830';

function vehicleBody(type, c) {
  const edge = shade(c, -0.45), roof = shade(c, 0.12), dark = shade(c, -0.2);
  switch (type) {
    case 'short':
      return `${tyre(-21, -26)}${tyre(14, -26)}${tyre(-21, 12)}${tyre(14, 12)}
        <rect x="-18" y="-34" width="36" height="66" rx="6" fill="${c}" stroke="${edge}" stroke-width="1.4"/>
        <rect x="-15" y="-12" width="30" height="5" rx="1.5" fill="${GLASS}"/>
        <rect x="-13" y="-6" width="26" height="28" rx="3" fill="${roof}" stroke="${dark}" stroke-width="0.8"/>
        <circle cx="0" cy="33" r="6" fill="#222" stroke="${edge}" stroke-width="1"/>`;
    case 'pickup':
      return `${tyre(-21, -33)}${tyre(14, -33)}${tyre(-21, 20)}${tyre(14, 20)}
        <rect x="-18.5" y="-46" width="37" height="92" rx="7" fill="${c}" stroke="${edge}" stroke-width="1.4"/>
        <path d="M-15 -20 Q0 -24 15 -20 L13 -11 Q0 -13 -13 -11 Z" fill="${GLASS}"/>
        <rect x="-13" y="-10" width="26" height="18" rx="3" fill="${roof}" stroke="${dark}" stroke-width="0.8"/>
        <rect x="-15" y="12" width="30" height="31" rx="2" fill="${dark}" stroke="${edge}" stroke-width="1"/>
        <line x1="-15" y1="22" x2="15" y2="22" stroke="${edge}" stroke-width="0.8"/><line x1="-15" y1="32" x2="15" y2="32" stroke="${edge}" stroke-width="0.8"/>`;
    case 'van':
      return `${tyre(-21, -32)}${tyre(14, -32)}${tyre(-21, 20)}${tyre(14, 20)}
        <rect x="-19" y="-46" width="38" height="92" rx="9" fill="${c}" stroke="${edge}" stroke-width="1.4"/>
        <path d="M-16 -36 Q0 -40 16 -36 L15 -28 Q0 -30 -15 -28 Z" fill="${GLASS}"/>
        <rect x="-15" y="-24" width="30" height="64" rx="4" fill="${roof}" stroke="${dark}" stroke-width="0.8"/>
        <rect x="-10" y="-14" width="20" height="14" rx="2" fill="${dark}"/><rect x="-10" y="8" width="20" height="22" rx="2" fill="${shade(c, -0.08)}" stroke="${dark}" stroke-width="0.8"/>`;
    case 'utv':
      return `${tyre(-23, -32, 9, 17)}${tyre(14, -32, 9, 17)}${tyre(-23, 14, 9, 17)}${tyre(14, 14, 9, 17)}
        <path d="M-12 -38 L12 -38 L14 -12 L14 34 L-14 34 L-14 -12 Z" fill="${c}" stroke="${edge}" stroke-width="1.4"/>
        <rect x="-15" y="-14" width="30" height="34" rx="3" fill="none" stroke="#2a2a2a" stroke-width="2.4"/>
        <circle cx="-6" cy="4" r="4.5" fill="#333"/><circle cx="6" cy="4" r="4.5" fill="#333"/>
        <line x1="-15" y1="3" x2="15" y2="3" stroke="#2a2a2a" stroke-width="2"/>`;
    case 'quad':
      return `${tyre(-22, -28, 9, 14)}${tyre(13, -28, 9, 14)}${tyre(-23, 12, 10, 16)}${tyre(13, 12, 10, 16)}
        <rect x="-14" y="-34" width="28" height="12" rx="4" fill="${dark}" stroke="${edge}" stroke-width="1"/>
        <path d="M-9 -24 L9 -24 L11 24 L-11 24 Z" fill="${c}" stroke="${edge}" stroke-width="1.4"/>
        <rect x="-14" y="22" width="28" height="12" rx="4" fill="${dark}" stroke="${edge}" stroke-width="1"/>
        <line x1="-16" y1="-18" x2="16" y2="-18" stroke="#2a2a2a" stroke-width="2.4" stroke-linecap="round"/>
        <rect x="-5" y="-6" width="10" height="20" rx="4" fill="#2b2b2b"/>`;
    case 'bike':
      return `<rect x="-3.5" y="-44" width="7" height="22" rx="3" fill="#1a1a1a"/><rect x="-3.5" y="22" width="7" height="22" rx="3" fill="#1a1a1a"/>
        <line x1="-17" y1="-26" x2="17" y2="-26" stroke="#2a2a2a" stroke-width="2.6" stroke-linecap="round"/>
        <path d="M-6 -30 L6 -30 L7 26 L-7 26 Z" fill="${c}" stroke="${edge}" stroke-width="1.4"/>
        <rect x="-4.5" y="-6" width="9" height="24" rx="4" fill="#2b2b2b"/>`;
    default: // full-size 4x4
      return `${tyre(-21, -31)}${tyre(14, -31)}${tyre(-21, 17)}${tyre(14, 17)}
        <rect x="-18.5" y="-42" width="37" height="84" rx="8" fill="${c}" stroke="${edge}" stroke-width="1.4"/>
        <path d="M-15 -15 Q0 -19 15 -15 L13 -6 Q0 -8 -13 -6 Z" fill="${GLASS}"/>
        <rect x="-13" y="-5.5" width="26" height="32" rx="3" fill="${roof}" stroke="${dark}" stroke-width="0.8"/>
        <path d="M-13 28 Q0 30 13 28 L14 35 Q0 37 -14 35 Z" fill="${GLASS}"/>
        <rect x="-17" y="-41" width="6" height="3" rx="1.3" fill="#fff6c8"/><rect x="11" y="-41" width="6" height="3" rx="1.3" fill="#fff6c8"/>
        <rect x="-17" y="38" width="5" height="3" rx="1.2" fill="#d6272e"/><rect x="12" y="38" width="5" height="3" rx="1.2" fill="#d6272e"/>`;
  }
}

/** Driving marker: SVG markup for a vehicle type in a colour. */
export function vehicleSVG(type, color) {
  if (type === 'arrow') return ARROW_SVG;
  const c = okColor(color, type === 'cruiser' ? '#ffffff' : '#f4f4f2');
  if (type === 'dot') return dotSVG(c);
  if (type === 'cruiser') {
    // Gradient ids must be unique on the page (several previews are shown at once).
    const n = ++uid, svg = CRUISER_SVG.replace(/id="(halo|paint|glass)"/g, `id="$1${n}"`).replace(/url\(#(halo|paint|glass)\)/g, `url(#$1${n})`);
    if (c.toLowerCase() === '#ffffff' || c.toLowerCase() === '#f4f4f2') return svg;
    return svg.replace(/#ffffff/g, c).replace(/#d9dbdc|#cfd2d4/g, shade(c, -0.15)).replace(/#f7f7f6/g, shade(c, 0.12)).replace(/#e8e9ea/g, shade(c, 0.05));
  }
  return `<svg viewBox="-40 -60 80 120" xmlns="http://www.w3.org/2000/svg">
  <circle r="56" fill="rgba(47,155,255,0.22)"/>
  <path d="M0 -58 L9 -47 L-9 -47 Z" fill="#2f9bff" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>
  ${vehicleBody(type, c)}
</svg>`;
}

function figure(type, c) {
  const e = shade(c, -0.5), st = `fill="${c}" stroke="${e}" stroke-width="1.6" stroke-linejoin="round"`;
  switch (type) {
    case 'woman':
      return `<circle cx="50" cy="31" r="8.5" ${st}/><path d="M42 30 Q41 20 50 20 Q60 20 58 32 Q62 38 58 42 L56 36 Q57 28 50 27 Q44 28 44 36 Z" fill="${e}"/>
        <path d="M41 45 Q50 40 59 45 L66 74 L34 74 Z" ${st}/>
        <path d="M41 47 L35 66 M59 47 L65 66" stroke="${c}" stroke-width="5" stroke-linecap="round"/><path d="M41 47 L35 66 M59 47 L65 66" stroke="${e}" stroke-width="1" stroke-linecap="round" fill="none" opacity=".5"/>
        <rect x="43" y="73" width="5" height="18" rx="2" ${st}/><rect x="52" y="73" width="5" height="18" rx="2" ${st}/>`;
    case 'dog':
      return `<path d="M24 54 Q14 46 17 36" stroke="${c}" stroke-width="5" fill="none" stroke-linecap="round"/>
        <rect x="23" y="48" width="42" height="18" rx="9" ${st}/>
        <rect x="27" y="62" width="5.5" height="20" rx="2" ${st}/><rect x="36" y="62" width="5.5" height="20" rx="2" ${st}/><rect x="52" y="62" width="5.5" height="20" rx="2" ${st}/><rect x="60" y="62" width="5.5" height="20" rx="2" ${st}/>
        <circle cx="68" cy="44" r="10" ${st}/><rect x="72" y="44" width="13" height="7" rx="3.5" ${st}/><circle cx="84" cy="46" r="2.2" fill="#111"/>
        <path d="M62 37 Q60 50 66 50 Q68 42 66 36 Z" fill="${e}"/><circle cx="70" cy="41" r="1.6" fill="#111"/>`;
    case 'cat':
      return `<path d="M33 84 Q16 80 20 62 Q22 54 28 56" stroke="${c}" stroke-width="5" fill="none" stroke-linecap="round"/>
        <ellipse cx="47" cy="68" rx="17" ry="18" ${st}/>
        <circle cx="52" cy="40" r="12" ${st}/><path d="M43 34 L44 22 L51 30 Z M55 29 L62 21 L62 35 Z" ${st}/>
        <circle cx="48" cy="40" r="1.7" fill="#111"/><circle cx="57" cy="40" r="1.7" fill="#111"/><path d="M52 44 L50.5 46 L53.5 46 Z" fill="#c45"/>
        <rect x="40" y="80" width="6" height="7" rx="3" ${st}/><rect x="50" y="80" width="6" height="7" rx="3" ${st}/>`;
    case 'horse':
      return `<path d="M25 52 Q12 60 17 80" stroke="${e}" stroke-width="5" fill="none" stroke-linecap="round"/>
        <ellipse cx="45" cy="56" rx="22" ry="11" ${st}/>
        <rect x="27" y="62" width="5" height="24" rx="2" ${st}/><rect x="35" y="62" width="5" height="24" rx="2" ${st}/><rect x="52" y="62" width="5" height="24" rx="2" ${st}/><rect x="60" y="62" width="5" height="24" rx="2" ${st}/>
        <path d="M57 50 L67 30 L74 32 L68 54 Z" ${st}/><path d="M67 28 L83 36 L81 43 L68 37 Z" ${st}/><path d="M68 29 L70 22 L73 30 Z" ${st}/>
        <path d="M66 30 Q60 40 58 50" stroke="${e}" stroke-width="3.5" fill="none" stroke-linecap="round"/><circle cx="74" cy="34" r="1.5" fill="#111"/>`;
    default: // man
      return `<circle cx="50" cy="30" r="8.5" ${st}/>
        <path d="M37 45 Q50 39 63 45 L61 70 L39 70 Z" ${st}/>
        <path d="M38 47 L33 67 M62 47 L67 67" stroke="${c}" stroke-width="5" stroke-linecap="round"/>
        <rect x="41" y="69" width="7" height="22" rx="2.5" ${st}/><rect x="52" y="69" width="7" height="22" rx="2.5" ${st}/>`;
  }
}

/** Hiking marker: a walker or animal in a round badge, in a colour. */
export function hikerSVG(type, color) {
  if (type === 'arrow') return ARROW_SVG;
  const c = okColor(color, '#e8742a');
  if (type === 'dot') return dotSVG(c);
  return `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
  <path d="M50 1 L59 13 L41 13 Z" fill="#2f9bff" stroke="#fff" stroke-width="2.5" stroke-linejoin="round"/>
  <circle cx="50" cy="56" r="41" fill="rgba(20,24,28,0.78)" stroke="#fff" stroke-width="3"/>
  <g transform="translate(5 11) scale(0.9)">${figure(type, c)}</g>
</svg>`;
}

/** The marker for the current activity: [svg, css class]. */
export function markerFor(S) {
  if (S.activity === 'hike') { const t = S.hikeIcon || 'man'; return [hikerSVG(t, S.hikeColor), t === 'arrow' || t === 'dot' ? 'me' : 'me hiker']; }
  const t = S.vehicleIcon || 'cruiser';
  return [vehicleSVG(t, S.vehicleColor), t === 'arrow' || t === 'dot' ? 'me' : 'me car'];
}
