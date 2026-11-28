# PNG Squeeze v3

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Riial/makefun-png-squeeze-01-run-20261127-v3/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Riial/makefun-png-squeeze-01-run-20261127-v3/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG compressor for the make.fun `png-squeeze-01-run-20261127`
bounty. One program, `main.ts` (Node 22, built-ins only, no install), answers
all 8 instances of a set in one run: it reads each 1280x720 RGBA screenshot
under `/input/<id>/` and writes the smallest lossless PNG of the same pixels
it can find to `/output/<id>/image.png`.

## How it squeezes

Per instance, in order:

1. **Decode and analyse** — the stored type-6 input is decoded to RGBA and
   analysed (opaque? grey? how many colours?).
2. **Candidate colour forms** — a palette (type 3) when the image holds at
   most 256 colours, in three entry orders (by count, by luminance, by a
   greedy adjacency walk so colours that sit next to each other get nearby
   indices); otherwise the channel form the pixels call for (grey 0,
   grey+alpha 4, RGB 2, RGBA 6), with a tRNS key when the image has exactly
   one transparent value and no half-transparent pixel. No channel remapping
   is possible: the checker decodes the samples to RGBA directly, so any
   remapped channel would read back as different pixels and score zero
   (verified: a YCoCg-R transform scored 0 on the practice set).
3. **Screen at level 6, re-rank at level 9** — each (form, filter chooser) is
   weighed by zlib at level 6, the two lightest are re-weighed at level 9,
   and the lightest wins. Weighing at 9 matters: the level-6 order is not
   the level-9 order (on the practice set the level-6 winner for one grey
   image loses to another candidate by 652 bytes at level 9). Choosers are
   one fixed filter, minimum signed sum, fewest distinct byte pairs, and
   brute force (each of the five filters weighed by zlib at level 9 with the
   preceding data as its dictionary). Only choosers that ever reach the top
   two are tried, which keeps the screen inside the wall.
4. **Refine** — one coordinate-descent sweep revisits every row in order and
   keeps the filter minimizing the level-6 cost of the next four rows, with
   the filtered data before the row as the dictionary, because a row's filter
   also shapes what the rows after it compress against, which the per-row
   brute choice cannot see. It is skipped when the level-6 screen is already
   small (flat/palette winners gain ~0 there).
5. **Finish with zlib, then with an optimal parser** — the smallest of four
   zlib level-9 settings on the winning filtered data (memLevels 8 and 9,
   default and filtered strategies). Then, where it pays, a pure-Node
   optimal-parse DEFLATE (hash-chain LZ77 matcher, shortest-path parsing
   over length-code boundaries, dynamic Huffman built by package-merge,
   iterated three times: fixed costs, then dynamic costs twice; it also
   tries the closest match as a second distance, and a fixed-Huffman block
   for the same sequence) replaces the zlib stream when it is smaller. It
   only runs on large outputs (over 100,000 bytes) or very small ones (under
   15,000 bytes): on mid-size outputs it costs seconds for a few hundred
   bytes or loses outright to the dynamic-header overhead, so those keep the
   zlib stream.
6. **Write** — one IDAT in a minimal PNG: IHDR, PLTE and tRNS only when the
   form needs them, IDAT, IEND.

The work budget is fixed (no clock reads), so two runs agree byte for byte.

## Practice set results

Scored with the kit's own checker (`program/scorer/checker/check.mjs`),
all 8 instances pixel-exact:

| instance | theme | bytes | scale | points |
|----------|-------|-------|-------|--------|
| i001 | flat  | 12,334  | 13,547  | 726.3 |
| i002 | rich  | 50,597  | 55,063  | 720.7 |
| i003 | alpha | 101,869 | 107,892 | 703.9 |
| i004 | grey  | 100,162 | 110,521 | 729.2 |
| i005 | flat  | 16,552  | 18,669  | 742.3 |
| i006 | rich  | 171,846 | 185,295 | 715.1 |
| i007 | alpha | 60,419  | 64,285  | 706.8 |
| i008 | grey  | 24,897  | 26,807  | 714.2 |

**Total: 719,791 / 1,000,000 (mean 719.8)**, vs v2's 708,555 (mean 708.6)
— **+11,236 points**. The optimal parser is the whole gain: it beats zlib
level 9 by 4.6% on i003, 5.0% on i004, 3.5% on i006 and 1.3% on i001, and
is skipped (zlib kept) on i002, i005, i007 and i008, where it costs seconds
for a few hundred bytes or loses. Still below the ~806k dev paying line:
closing the rest would need a zopfli-quality parser (block splitting,
per-length best distances) that cannot fit the 60-second wall in pure Node.

Verified: pixel-exact on all 8 (kit checker), deterministic (two runs
byte-identical, sha256), wall time ~45 s of the 60 s budget, format rules
pass on all 8 (bit depth 8, allowed colour types, only IHDR/PLTE/tRNS/IDAT/
IEND, CRCs correct, one zlib stream, ≤4 MiB).

## Run locally

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT — see LICENSE.
