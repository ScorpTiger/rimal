// Small hidden goodies. None of them change how navigation works.
import { distance } from './geo.js';

/** A shooting star streaking across the screen. */
export function shootingStar(text) {
  const el = document.createElement('div');
  el.className = 'shoot';
  el.innerHTML = '<i></i>' + (text ? `<span>${text}</span>` : '');
  document.body.appendChild(el);
  setTimeout(() => el.remove(), text ? 5200 : 2200);
}

/** Distance milestones on the odometer: one quiet celebration each. */
const MILESTONES = [100, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
/** Every milestone already passed (marked seen together, so old ones don't pop up one after another). */
export const passedMilestones = (odoMetres) => MILESTONES.filter((x) => odoMetres / 1000 >= x);
export function milestone(odoMetres, seen) {
  const km = odoMetres / 1000;
  const m = MILESTONES.filter((x) => km >= x && !(seen || []).includes(x)).pop();
  return m || null;
}

/** A few famous off-road places: a one-time fact when you come within each place's radius. */
export const LANDMARKS = [
  { at: [45.987, 24.955], r: 2500, name: 'Edge of the World', fact: 'The cliffs of Jebel Fihrayn drop about 300 m onto what was once the floor of an ancient sea.' },
  { at: [37.9816, 26.6892], r: 1500, name: 'Elephant Rock (Jabal AlFil)', fact: 'Wind, rain and sand shaped this 52 m sandstone rock over millions of years.' },
  { at: [37.952, 26.792], r: 3000, name: 'Hegra', fact: 'Saudi Arabia\u2019s first UNESCO World Heritage Site, with more than 100 Nabataean tombs cut into the rock.' },
  { at: [46.26, 24.83], r: 12000, name: 'Red Sands', fact: 'The orange colour of these dunes comes from iron oxide coating the sand grains.' },
  { at: [50.5, 20.5], r: 300000, name: 'Rub\u2019 al Khali', fact: 'The Empty Quarter is the largest continuous sand desert on Earth.' },
  { at: [40.92, 28.02], r: 6000, name: 'Jubbah', fact: 'Rock art here is thousands of years old, from a time when the Nafud had lakes.' },
];
export function landmarkNear(lon, lat, seen) {
  return LANDMARKS.find((l) => !(seen || []).includes(l.name) && distance([lon, lat], l.at) < l.r) || null;
}
