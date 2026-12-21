# Scenes

Three photorealistic, interactive 3D scenes written entirely in code (Vite, TypeScript, Three.js). All geometry, textures and lighting are generated procedurally; there are no image or model assets.

**Live:** https://scenes-wustep.vercel.app

- **Ferro**: glossy black ferrofluid in a refractive glass dish under a swinging chrome magnet. Drag the magnet, tune the field, oil film and light, or turn on *Zero gravity* to lift the pool into a floating spiked orb.
- **Rime**: a wobbling thin-film iridescent soap bubble on snow at dawn. Push the film, adjust film thickness and hour, or turn on *Freeze* to grow ice ferns across the bubble (tap the film to seed crystals).
- **Calibre**: a running mechanical watch movement on dark leather. Flick the balance wheel, wind the barrel, reverse time, change plating, or turn on *Stop time* to lift it apart into 34 floating parts.

Switch scenes with the top switcher or `?demo=1|2|3`, and link to a scene's alternate state with `&twist=1`.

## Develop

```sh
npm install
npm run dev
```

`npm run build` typechecks and builds to `dist/`. `npm run capture` (against `npm run preview`) takes gallery shots and fails on any console or page error.
