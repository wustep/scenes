# Scenes

Six photorealistic, interactive 3D scenes written entirely in code (Vite, TypeScript, Three.js). Geometry, textures, lighting and lettering are all generated procedurally. There are no image, model or font assets.

**Live:** https://scenes-wustep.vercel.app

Everything in a scene can be handled directly. A small deck of dials, wheels and pads holds the rest, and every scene has one switch that breaks its rules.

### 1. Ferro

Ferrofluid in a glass dish, under a magnet on a wire. The spikes repel each other and chase the field.

- **Handle:** drag the magnet and let it swing, or press the pool to call it over.
- **Deck:** magnet (ball, ring or spinning pair), window direction, magnet height, field, pulse, oil film.
- **Zero gravity:** the pool climbs into a floating spiked ball, and iron filings trace the field lines around it.

### 2. Rime

A soap bubble on snow. Its film is a fluid simulation, coloured by thin-film interference.

- **Handle:** push the bubble to make it ring, or stroke it to leave whirlpools in the film.
- **Deck:** hour (dawn, day, dusk or aurora), sun direction, weather (wind and snowfall), size, film thickness, swirl.
- **Freeze:** ice ferns grow across the bubble. Tap to seed a crystal, drag to turn it.

### 3. Calibre

A hand-wound watch movement with a working gear train, running on its own mainspring until it needs winding.

- **Handle:** flick the balance, push a wheel, or wind it by the crown or the ratchet wheel.
- **Deck:** escapement (lever or flying tourbillon), plating (rhodium, rose, onyx or sapphire), lamp direction, time, regulation, power reserve, and a key to hold for winding.
- **Stop time:** the movement lifts apart into parts you can pull out of the air. The time wheel draws them together or further out.

### 4. Spectra

An optical bench in a dark lab. Every wavelength is traced on its own through real glass.

- **Handle:** drag any optic across the bench, or turn it by its ring.
- **Deck:** setup (split, rejoin, sieve or comb), lamp (sun, laser or mercury), prism angle, aim, slit, dispersion, haze.
- **Slow light:** the beam becomes pulses slow enough to watch each colour fall behind.

### 5. Medusa

Jellyfish in open water. The bell is a muscle, and its tentacles drift in the water it moves.

- **Handle:** stir the water, or touch the bell to startle it.
- **Deck:** kind (nettle, moon or mauve), sunlight direction, current, depth, pulse, shoal.
- **Lights out:** the sun goes, and whatever you disturb makes its own light.

### 6. Nocturne

A neon street through a rainy window. Each drop is a lens that holds the street upside down.

- **Handle:** draw on the fogged glass. Scroll or pinch to pull focus from the glass to the street.
- **Deck:** hour (dusk, midnight or 4 am), focus, weather (wind and rain), fog, iris, and a key to hold for breathing on the glass.
- **High tide:** the street floods up to the window, and koi swim under the signs. Drag the waterline to make waves.

## Links and keys

| | |
| --- | --- |
| `?scene=ferro` | Opens a scene by name: `ferro`, `rime`, `calibre`, `spectra`, `medusa` or `nocturne`. `?demo=1` to `?demo=6` also work. |
| `&twist=1` | Opens it with its switch on. |
| <kbd>1</kbd> to <kbd>6</kbd> | Change scene. |
| <kbd>T</kbd>, <kbd>H</kbd> | Flip the switch, fold the deck. |

The `scene.js` button shows the scene's live parameters. Drag an underlined number to change it.

## Develop

```sh
npm install
npm run dev
```

`npm run build` typechecks and builds to `dist/`. With `npm run preview` running, `npm run capture` takes the twelve gallery shots and fails on any console error, console warning or page error.
