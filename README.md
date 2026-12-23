# Scenes

Eight photorealistic, interactive 3D scenes written entirely in code (Vite, TypeScript, Three.js). Geometry, textures, lighting and lettering are all generated procedurally. There are no image, model or font assets.

**Live:** https://scenes-wustep.vercel.app

**Reel:** [reel/scenes-reel.mp4](reel/scenes-reel.mp4), a 47-second tour of all eight scenes (1920x1080, 60 fps).

Everything in a scene can be handled directly. A small deck of dials, wheels and pads holds the rest, and every scene has one switch that breaks its rules. Dials and wheels have some weight, so a flick keeps them turning.

Drag empty space to look around, and scroll or pinch to move closer. To look around from on top of something you could pick up, drag with the right button, with <kbd>Shift</kbd> held, or with two fingers.

### 1. Ferro

Ferrofluid in a glass dish, under a magnet on a wire. The spikes repel each other and chase the field.

- **Handle:** drag the magnet and let it swing, or press the pool to call it over. Swing it hard and drops tear off the spikes.
- **Deck:** magnet (ball, ring or spinning pair), window direction, magnet height, field, pulse, oil film.
- **Zero gravity:** the pool climbs into a floating spiked ball, and iron filings creep along the field lines around it. Drag the ball about to shake drops loose.

### 2. Rime

A soap bubble on snow. Its film is a fluid simulation, coloured by thin-film interference.

- **Handle:** push the bubble to make it ring, or stroke it to leave whirlpools in the film. Tap to burst it, and another is blown.
- **Deck:** hour (dawn, day, dusk or aurora), sun direction, weather (wind and snowfall), size, film thickness, swirl.
- **Freeze:** ice ferns grow across the bubble. Tap to seed a crystal, drag to turn it, or tap twice and it shatters along its ferns.

### 3. Calibre

A hand-wound watch movement with a working gear train, running on its own mainspring until it needs winding.

- **Handle:** flick the balance, or carry it round and let it swing. Push a wheel, hold one still to stop the watch, or wind it by the crown or the ratchet wheel.
- **Deck:** escapement (lever or flying tourbillon), plating (rhodium, rose, onyx or sapphire), lamp direction, time, regulation, power reserve, and a key to hold for winding.
- **Stop time:** the movement comes apart in order, screws first, into parts you can pull out of the air and set tumbling. The time wheel draws them together or further out.

### 4. Spectra

An optical bench in a dark lab. Every wavelength is traced on its own through real glass, and the smoke that shows the beam is a fluid simulation.

- **Handle:** drag any optic across the bench, or turn it by its ring. Anything that moves through the air stirs the haze.
- **Deck:** setup (split, rejoin, sieve or comb), lamp (sun, laser or mercury), prism angle, aim, slit, dispersion, haze.
- **Slow light:** the beam becomes pulses slow enough to watch each colour fall behind.

### 5. Medusa

Jellyfish in open water, with a shoal of silver fish around them. The bell is a muscle, and its tentacles drift in the water it moves.

- **Handle:** stir the water, touch the bell to startle it, or scatter the fish.
- **Deck:** kind (nettle, moon or mauve), sunlight direction, current, depth, pulse, and how many are in bloom.
- **Lights out:** the sun goes, and whatever you disturb makes its own light: the bell, the lanternfish and the water itself.

### 6. Nocturne

A neon street through a rainy window, with a storm some way off. Each drop is a lens that holds the street upside down.

- **Handle:** draw on the fogged glass. Scroll or pinch to pull focus from the glass to the street.
- **Deck:** hour (dusk, midnight or 4 am), focus, weather (wind and rain), fog, iris, and a key to hold for breathing on the glass.
- **High tide:** the street floods up to the window, and koi swim under the signs. Drag the waterline to make waves, or hold a finger under water and they come to it.

### 7. Velata

A bronze bust under a veil, in a dark room with one window. The cloth is simulated, and its fine wrinkles are worked out on top. Nothing about the face is painted on: you see it because the silk is lying on it. The silk is shot, crimson one way and gold the other, and its colour shifts as it folds.

- **Handle:** pull the cloth from any point, or drag it right off. After a while it is laid back over the head.
- **Deck:** cloth (silk, velvet, linen or lamé), window direction, moving air, weight, cling, sheen, and a key to hold for lifting the veil.
- **Petrify:** the cloth turns to marble from the crown down, a different stone for each weave. Where you touch it, it is cloth again until it sets in its new shape. Catch the veil while it is falling, and it stays in the air.

### 8. Sansui

A dry garden of raked gravel, moss and stones, in the shade of maples. The rake ploughs real furrows, and gravel left too steep slides.

- **Handle:** rake the gravel, or move a stone and new rings are raked around it.
- **Deck:** pattern (lines, rings, waves or whirl), sun direction, leaf cover, tines, breeze, and a key to hold for levelling the bed.
- **Ascend:** the stones become peaks above a sea of cloud, and your pattern stands in it as waves. The tines of the rake become as many cranes, and the clouds part where you lead them.

## Links and keys

| | |
| --- | --- |
| `?scene=ferro` | Opens a scene by name: `ferro`, `rime`, `calibre`, `spectra`, `medusa`, `nocturne`, `velata` or `sansui`. `?demo=1` to `?demo=8` also work. |
| `&twist=1` | Opens it with its switch on. |
| <kbd>1</kbd> to <kbd>8</kbd> | Change scene. |
| <kbd>T</kbd>, <kbd>H</kbd> | Flip the switch, fold the deck. |

The `scene.js` button, `{ }` on a small screen, shows the scene's live parameters. Drag an underlined number to change it.

## Develop

```sh
npm install
npm run dev
```

`npm run build` typechecks and builds to `dist/`. With `npm run preview` running, `npm run capture` takes the sixteen gallery shots into `/tmp/scenes-max-p3-shots/` and fails on any console error, console warning or page error.
