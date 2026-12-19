import fs from 'fs';
import { XMLParser } from 'fast-xml-parser';
const xml = fs.readFileSync('/tmp/osm-33610.xml', 'utf8');
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', isArray: (name) => ['node','way','relation','nd','member','tag'].includes(name) });
const osm = parser.parse(xml).osm;
const nodes = new Map(); for (const n of osm.node || []) nodes.set(n.id, {lat:+n.lat, lon:+n.lon});
const tags = arr => { const o={}; for(const t of arr||[]) o[t.k]=t.v; return o; };
let hw = {}; for (const w of osm.way||[]) { const t=tags(w.tag); if(t.highway) hw[t.highway]=(hw[t.highway]||0)+1; }
console.log('highway types', hw);
for (const w of osm.way||[]) { const t=tags(w.tag); if((t.name && (t.building || t.amenity || t.landuse || t.leisure || t.shop || t.tourism)) ) { const ns=w.nd.map(n=>nodes.get(n.ref)).filter(Boolean); if(!ns.length) continue; let c=ns[0]; console.log('FEATURE', t.name, '|', JSON.stringify(t).slice(0,240), '|', c.lat.toFixed(5), c.lon.toFixed(5), 'pts', ns.length); } }
