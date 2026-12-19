import fs from 'fs';
import { XMLParser } from 'fast-xml-parser';
const xml = fs.readFileSync('/tmp/osm-33610.xml', 'utf8');
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', isArray: (name) => ['node','way','relation','nd','member','tag'].includes(name) });
const osm = parser.parse(xml).osm;
const nodes = new Map(); for (const n of osm.node || []) nodes.set(n.id, {lat:+n.lat, lon:+n.lon, tags: tags(n.tag)});
function tags(arr){ const o={}; for(const t of arr||[]) o[t.k]=t.v; return o; }
const names = new Map(); const buildings = new Map(); const landuse = new Map(); const surfaces = new Map(); let hwWays=[];
for (const w of osm.way || []) {
  const t = tags(w.tag);
  if (t.highway) { const k=t.name||'(unnamed)'; const e=names.get(k)||{n:0,types:new Set()}; e.n++; e.types.add(t.highway); names.set(k,e); hwWays.push(w); if(t.surface){surfaces.set(t.surface,(surfaces.get(t.surface)||0)+1);} }
  if (t.building) buildings.set(t.building,(buildings.get(t.building)||0)+1);
  if (t.landuse) landuse.set(t.landuse,(landuse.get(t.landuse)||0)+1);
  if (t.amenity) landuse.set('amenity:'+t.amenity,(landuse.get('amenity:'+t.amenity)||0)+1);
  if (t.leisure) landuse.set('leisure:'+t.leisure,(landuse.get('leisure:'+t.leisure)||0)+1);
}
console.log('nodes', nodes.size, 'ways', (osm.way||[]).length, 'rels', (osm.relation||[]).length);
console.log('named highways:', [...names.entries()].sort((a,b)=>b[1].n-a[1].n).slice(0,60).map(([k,v])=>`${k} [${[...v.types].join(',')}] ${v.n}`).join('\n'));
console.log('surfaces', [...surfaces.entries()].sort((a,b)=>b[1]-a[1]).slice(0,12));
console.log('buildings', [...buildings.entries()].sort((a,b)=>b[1]-a[1]).slice(0,15));
console.log('landuse', [...landuse.entries()].sort((a,b)=>b[1]-a[1]).slice(0,25));
// major roads with centroids
for (const w of hwWays) { const t=tags(w.tag); if(['motorway','trunk','primary','secondary','tertiary'].includes(t.highway)) { const ns=w.nd.map(n=>nodes.get(n.ref)).filter(Boolean); if(ns.length<2) continue; const c=ns[Math.floor(ns.length/2)]; console.log('ROAD', t.highway, t.name||'?', t.ref||'', c.lat.toFixed(5), c.lon.toFixed(5), 'len', ns.length, 'lanes', t.lanes||'', 'surface', t.surface||''); } }
