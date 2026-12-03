# The site's design

Paper, ink and the sea. One idea per screen, one solid object per idea. Everything a visitor sees is built from the tokens in `site.css` and the parts below; if a change needs something that is not here, add it here first.

## Type: two jobs

- **Fraunces speaks**: headlines, verdicts, figures. `"SOFT" 60` for headlines and verdict figures (weight 480, optical size 36 for verdicts), `"SOFT" 30` elsewhere; the second sentence of a headline in italic, joined to the first word before it by a non-breaking space so it never stands alone. Ember italic only where the thief speaks or a loss is said; other italics are ink (sea-ink on the sea). Lining figures.
- **Hanken works**: everything else, at 13, 15 or 17 px (the lede is fluid).
- **Monospace** only for a signature or an address.

A figure set in Fraunces is whole USDC. Elsewhere USDC and SOL show two decimals, prices "$72.60", times "20:48 UTC". Six decimals and full timestamps only in a `title` or the log. Numbers on one card agree to the unit shown.

## Colour: events only

Paper and ink do everything by default (`--paper`, `--surface`, `--sunk`, `--line`, `--ink`, `--ink-2`, `--ink-3`).

- **Ember** is the thief: the keys, the breach, the doors, what the thief gets, a refusal.
- **Brass** is yours: your own deposit.
- **Water** is what was lost: the hold filled to the share that left.
- **Sea** is the ground the ships float on and the bands that speak from it.

Nothing else is coloured. One theme, light. No gradients, no glow, no glass, no drafting grids, no hairline drawings, no rows of statistics, no tracked capitals.

## Shapes

Solid shapes: two ships from one hull, a hold of one compartment or a cutaway of 10 columns by 5 decks (each 2% of the vault; water floods from the breach along the bottom deck, then the deck above; a queued amount is outlined in ember; the doors are the walls turning ember), three keys with three bows (round, square, trefoil). A small loss in the plain hold is drawn at least 3 units deep with its true percentage beside it. Rounded panels ("slip") with one soft shadow; one filled pill per view (the action), the rest quiet: a disabled button is an outlined pill naming the next step, a secondary action is a text link. A disc for a lane; a brass "you" disc on the frozen ship's deck when this tab's key has a deposit there.

## Motion

Three curves: `--ease-out` for arrivals, `--ease-emph` for big moves, `--ease-settle` (a small overshoot) only where something springs (a key let go early). A press scales to 0.97. The key turns in depth while held for 700 ms and comes to rest at about 52° so it still reads as a key; water rises at the speed the stream reports it; doors drop in 180 ms and the hull dips 3 px; a sinking ship lists 7° bow-down about its stern at the waterline (so it never covers its own label) and goes down until only its funnel shows, in front of nothing but the sea; it refloats in 900 ms. A verdict swaps with a 240 ms fade; its figure rolls and is exact on its last frame. Nothing on the first screen changes size between rest, a theft and its verdicts. At rest the ships bob 3 px and 0.6° on a 7 s cycle, out of phase; the headline rises once, in two parts; the keys settle after it. Nothing else moves until a key is held. With reduced motion, every state appears at once and a key turns on one press.

## Truth

Every figure is read from the chain, the service or the recording, or is labelled "An example". A verdict sentence is built only from the totals the stream sent (`story.mjs`, tested against every recorded theft). Before data arrives a figure is a dash. A failed or missing service says so where the figure would be, and the first screen plays the recording, labelled with its date (also on `?rob=admin|oracle|resolver`). A line of prices is drawn only once the price has moved.

## Voice

Plain, specific, short. No exclamation marks; no words of praise for the product.
