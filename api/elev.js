module.exports = async (req, res) => {
  const { z, x, y } = req.query || {};
  if (!/^\d{1,2}$/.test(String(z || '')) || !/^\d+$/.test(String(x || '')) || !/^\d+$/.test(String(y || ''))) {
    res.status(400).send('Bad tile coordinates');
    return;
  }
  const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
  try {
    const upstream = await fetch(url);
    if (!upstream.ok) {
      res.status(404).end();
      return;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.status(200).send(buf);
  } catch {
    res.status(502).end();
  }
};
