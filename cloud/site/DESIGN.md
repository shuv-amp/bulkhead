# The site's design

Paper, ink and the sea. One idea per screen, one solid object per idea. Everything a visitor sees is built from the tokens in `site.css` and the parts below; if a change needs something that is not here, add it here first.

## Type: two jobs

- **Fraunces speaks**: headlines, verdicts, figures. `"SOFT" 30`, with the optical size set per use (96 for headlines, 48 for verdicts, 24 for labels); the second sentence of a headline in italic. Lining figures.
- **Hanken works**: everything else.
- **Monospace** only for a signature or an address.

A figure set in Fraunces is whole USDC; the exact amount is in its `title` and in the log.

## Colour: events only

Paper and ink do everything by default (`--paper`, `--surface`, `--sunk`, `--line`, `--ink`, `--ink-2`, `--ink-3`).

- **Ember** is the thief: the keys, the breach, the doors, what the thief gets, a refusal.
- **Brass** is yours: your own deposit.
- **Water** is what was lost: the hold filled to the share that left.
- **Sea** is the ground the ships float on and the bands that speak from it.

Nothing else is coloured. One theme, light. No gradients, no glow, no glass, no drafting grids, no hairline drawings, no rows of statistics, no tracked capitals.

## Shapes

Solid shapes: two ships from one hull, a hold of 1 compartment or 50, three keys cut differently. Rounded panels ("slip") with one soft shadow; pill buttons in ink; a disc for a lane.

## Motion

Three curves: `--ease-out` for arrivals, `--ease-emph` for big moves, `--ease-settle` (a small overshoot) only where something springs (a key let go early). A press scales to 0.97. The key turns while held for 700 ms; water rises at the speed the stream reports it; doors drop in 180 ms; a sunk ship takes 2.6 s; a verdict's figure rolls for 400 ms and is exact on its last frame. At rest the ships bob 2 px on a 6 s sine, out of phase; the headline rises once, in two parts; the keys settle after it. Nothing else moves until a key is held. With reduced motion, every state appears at once and a key turns on one press.

## Truth

Every figure is read from the chain, the service or the recording, or is labelled "An example". A verdict sentence is built only from the totals the stream sent (`story.mjs`, tested against every recorded theft). Before data arrives a figure is a dash. A failed or missing service says so where the figure would be, and the first screen plays the recording, labelled.

## Voice

Plain, specific, short. No exclamation marks; no words of praise for the product.
