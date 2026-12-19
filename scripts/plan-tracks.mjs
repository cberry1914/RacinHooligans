import fs from 'fs';
const D = JSON.parse(fs.readFileSync('public/data/tampa33610.json','utf8'));
const LAT=111320, LON=111320*Math.cos(27.9915*Math.PI/180);
const near=(p,lat,lon,r=400)=>Math.hypot((p[0]-lon)*LON,(p[1]-lat)*LAT)<r;
function mid(pts){return pts[Math.floor(pts.length/2)];}
// print roads near a point
const [lat,lon,r,name]=process.argv.slice(2); const la=+lat,lo=+lon,rr=+r||500;
for (const r0 of D.roads) { const [id,nm,cls,w,lanes,surf,major,bridge,layer,seed,pts]=r0; const m=mid(pts); if(near(m,la,lo,rr) || (rr>200 && pts.some(p=>near(p,la,lo,rr/2)))) { let len=0; for(let i=1;i<pts.length;i++) len+=Math.hypot((pts[i][0]-pts[i-1][0])*LON,(pts[i][1]-pts[i-1][1])*LAT); if (len<15) continue; console.log(id, cls, w+'m', nm||'-', `mid ${m[1].toFixed(5)},${m[0].toFixed(5)}`, 'start', pts[0][1].toFixed(5),pts[0][0].toFixed(5),'end',pts[pts.length-1][1].toFixed(5),pts[pts.length-1][0].toFixed(5),'len',len.toFixed(0)); } }
