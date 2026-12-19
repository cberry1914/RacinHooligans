import fs from 'node:fs';
import { RoadGraph } from '../src/map/graph.ts';
const D = JSON.parse(fs.readFileSync('public/data/tampa33610.json','utf8'));
const g = new RoadGraph(D);
const sets: Record<string, number[][]> = {
  hr2: [[27.98926,-82.37315],[27.98892,-82.37199],[27.98890,-82.36937],[27.99076,-82.36929],[27.99242,-82.36775]],
  grand: [[27.99048,-82.35989],[27.99115,-82.36139],[27.99264,-82.36380],[27.99242,-82.36775],[27.99076,-82.36929],[27.98890,-82.36937],[27.98892,-82.37199],[27.98926,-82.37315],[27.99210,-82.37310],[27.99557,-82.37315]],
};
for (const [name,pins] of Object.entries(sets)) {
  console.log('\n===', name);
  const snapped = pins.map(p => g.snap(p[0],p[1],160));
  snapped.forEach((s,i)=>console.log(i, s ? `${s.pin.lat.toFixed(5)},${s.pin.lng.toFixed(5)} (${s.rawDistance.toFixed(0)}m) ${s.road}` : 'NO SNAP '+pins[i]));
  if (snapped.some(s=>!s)) continue;
  let total=0; const outPins = snapped.map(s=>s!.pin);
  for (let i=0;i<outPins.length;i++) { const leg=g.routeLeg(outPins[i],outPins[(i+1)%outPins.length]); if(!leg){console.log('LEG',i,'NO ROUTE'); continue;} total+=leg.distance; console.log(' leg',i,'->',(i+1)%outPins.length, Math.round(leg.distance)+'m', leg.points.length+'pts'); }
  console.log('TOTAL', Math.round(total)+'m');
}
