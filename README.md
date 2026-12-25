# Apex World

Realistic 3D **Formula 1 Racing** & **Fighter Jet / Airliner Aviation** multiplayer browser game built with Three.js, real F1 circuit GPS geometry, real-world ArcGIS satellite imagery, AWS Terrarium 3D terrain elevation, procedural Web Audio SFX, and 2-player WebSocket multiplayer.

## Features

- **10 Real F1 Circuits:** Monza, Spa-Francorchamps, Silverstone, Suzuka, Monaco, COTA, Yas Marina, Marina Bay, Zandvoort, Albert Park — each paired with real ArcGIS satellite ground, 5-red FIA start lights, brake markers (`150/100/50`), slipstream drafting, ERS boost, and TPP / Broadcast T-Cam cameras.
- **Real 3D `.glb` Vehicles & Aircraft:** Ferrari F1, Red Bull F1, Mercedes-AMG F1, McLaren F1, Ferrari 458 Italia GT, F-15C Eagle Fighter Jet (with Mach 1.0 vapor cone & cannons/missiles), and Airbus A350-900.
- **8 Real-World Airports:** Lahore (`OPLA`), Karachi (`OPKC`), Islamabad (`OPIS`), Dubai (`OMDB`), London Heathrow (`EGLL`), San Francisco (`KSFO`), New York JFK (`KJFK`), and Singapore Changi (`WSSS`) with real satellite imagery + 3D mountain/hill elevation.
- **Cross-Device 2-Player Online:** 4-letter private room codes, 1-tap invite link (`?room=CODE`), zero-overlap mobile portrait & landscape touch controls (`🎮 PAD`, Auto-Gas or Manual Gas Pedal, slide steering, virtual analog flight stick).

## Run Locally

```bash
npm install
npm start
```

Open `http://localhost:3000` (or the printed LAN IP on phones on the same Wi-Fi).

## Deploy Free on Render

1. Connect this repository on [Render.com](https://render.com) as a **Web Service** (or Blueprint via `render.yaml`).
2. **Build Command:** `npm install`
3. **Start Command:** `node server.js`
4. Open the live `https://*.onrender.com` URL on any phone and share your room invite link!
