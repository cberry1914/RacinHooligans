import fs from 'node:fs';
import { RoadGraph } from '../src/map/graph.ts';
const D = JSON.parse(fs.readFileSync('public/data/tampa33610.json','utf8'));
const g = new RoadGraph(D);
console.log('graph nodes', g.nodeCount);
const sets: Record<string, number[][]> = {
  hardrock: [[27.99500,-82.37308],[27.99630,-82.37305],[27.99458,-82.37087],[27.99242,-82.36775],[27.99076,-82.36929],[27.98890,-82.36937],[27.98892,-82.37199],[27.98926,-82.37315],[27.99210,-82.37310]],
  fair: [[27.99054,-82.35994],[27.98693,-82.36402],[27.98576,-82.36426],[27.98634,-82.36196],[27.98806,-82.36040],[27.98910,-82.36058],[27.99115,-82.36139],[27.99265,-82.36377],[27.99115,-82.36463]],
  orient: [[27.99565,-82.37307],[27.99628,-82.37305],[27.99630,-82.39360],[27.99047,-82.39350],[27.98700,-82.39345],[27.98520,-82.39100],[27.98150,-82.38030],[27.98150,-82.37305],[27.98700,-82.37306]],
};
for (const [name,pins] of Object.entries(sets)) {
  console.log('\n===', name);
  const snapped = pins.map(p => { const s = g.snap(p[0],p[1],160); return s; });
  snapped.forEach((s,i)=>console.log(i, pins[i].join(','), '=>', s ? `${s.pin.lat.toFixed(5)},${s.pin.lng.toFixed(5)} (${s.rawDistance.toFixed(0)}m) ${s.road}` : 'NO SNAP'));
  if (snapped.some(s=>!s)) continue;
  let total=0; const outPins = snapped.map(s=>s!.pin);
  for (let i=0;i<outPins.length;i++) { const leg=g.routeLeg(outPins[i],outPins[(i+1)%outPins.length]); if(!leg){console.log('LEG',i,'NO ROUTE'); continue;} total+=leg.distance; const via = leg.points.length; console.log(' leg',i,'->',(i+1)%outPins.length, Math.round(leg.distance)+'m', via+'pts'); }
  console.log('TOTAL', Math.round(total)+'m');
}
