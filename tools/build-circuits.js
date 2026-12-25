// Converts real F1 circuit GeoJSON (bacinger/f1-circuits, MIT) into local-metre centrelines.
const fs = require('fs');
const path = require('path');
const META = {
  'it-1922': ['monza', 'Autodromo Nazionale Monza', 'Italy'],
  'be-1925': ['spa', 'Circuit de Spa-Francorchamps', 'Belgium'],
  'gb-1948': ['silverstone', 'Silverstone Circuit', 'United Kingdom'],
  'jp-1962': ['suzuka', 'Suzuka International Racing Course', 'Japan'],
  'mc-1929': ['monaco', 'Circuit de Monaco', 'Monaco'],
  'us-2012': ['cota', 'Circuit of the Americas', 'USA'],
  'ae-2009': ['yas', 'Yas Marina Circuit', 'UAE'],
  'sg-2008': ['marina', 'Marina Bay Street Circuit', 'Singapore'],
  'nl-1948': ['zandvoort', 'Circuit Zandvoort', 'Netherlands'],
  'au-1953': ['albert', 'Albert Park Circuit', 'Australia']
};
const out = [];
for (const [file, [id, name, country]] of Object.entries(META)) {
  const gj = JSON.parse(fs.readFileSync(path.join(__dirname, file + '.geojson'), 'utf8'));
  let coords = null;
  const feats = gj.features || [gj];
  for (const f of feats) {
    const g = f.geometry || f;
    if (g.type === 'LineString') coords = g.coordinates;
    else if (g.type === 'MultiLineString') coords = g.coordinates.flat();
  }
  if (!coords) { console.log('no line', file); continue; }
  const lat0 = coords.reduce((s, c) => s + c[1], 0) / coords.length;
  const lon0 = coords.reduce((s, c) => s + c[0], 0) / coords.length;
  const R = 6378137;
  let pts = coords.map(([lon, lat]) => [
    (lon - lon0) * Math.PI / 180 * R * Math.cos(lat0 * Math.PI / 180),
    -(lat - lat0) * Math.PI / 180 * R // z: north is -z
  ]);
  // drop closing duplicate
  const a = pts[0], b = pts[pts.length - 1];
  if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1) pts.pop();
  // resample to uniform spacing (closed polyline)
  const resample = (p, step) => {
    const n = p.length; const seg = []; let total = 0;
    for (let i = 0; i < n; i++) { const q = p[(i + 1) % n]; const d = Math.hypot(q[0] - p[i][0], q[1] - p[i][1]); seg.push(d); total += d; }
    const count = Math.round(total / step); const res = []; let i = 0, acc = 0;
    for (let k = 0; k < count; k++) {
      const target = (k / count) * total;
      while (acc + seg[i] < target) { acc += seg[i]; i++; }
      const t = (target - acc) / (seg[i] || 1); const q = p[(i + 1) % n];
      res.push([p[i][0] + (q[0] - p[i][0]) * t, p[i][1] + (q[1] - p[i][1]) * t]);
    }
    return { res, total };
  };
  let { res, total } = resample(pts, 6);
  for (let pass = 0; pass < 6; pass++) { // gentle smoothing, closed
    const n = res.length;
    res = res.map((p, i) => { const pr = res[(i - 1 + n) % n], nx = res[(i + 1) % n]; return [(pr[0] + 2 * p[0] + nx[0]) / 4, (pr[1] + 2 * p[1] + nx[1]) / 4]; });
  }
  ({ res, total } = resample(res, 6));
  out.push({ id, name, country, lat: +lat0.toFixed(5), lon: +lon0.toFixed(5), length: Math.round(total), pts: res.map(p => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]) });
  console.log(id, name, Math.round(total) + ' m', res.length + ' pts');
}
fs.writeFileSync(path.join(__dirname, '..', 'public', 'data', 'circuits.json'), JSON.stringify(out));
