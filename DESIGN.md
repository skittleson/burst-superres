# Design System — Burst Super-Res

## Product Context
- **What this is:** Free, private, offline tool that merges camera bursts into one 2x-resolution image. Desktop app (tinyjs), browser PWA, phone camera capture.
- **Who it's for:** Professional and serious-enthusiast photographers, Sony Alpha (A6000 series and newer). People who judge color on screen for a living.
- **Space/industry:** Pro photo tools (Capture One, Lightroom, Phase One) and Sony's own OSD / Imaging Edge grammar.
- **Project type:** Utility app shell + small landing/README surface.

## Memorable thing
"Free, offline, private — and it actually works in a browser tab."
Every design decision serves this posture: the app looks like honest camera instrumentation, not SaaS.

## Aesthetic Direction
- **Direction:** "Pro Darkroom (Alpha)" — neutral color-managed chrome with Sony-OSD instrumentation.
- **Decoration level:** minimal-intentional. No gradients, no blobs, no pills, no serif warmth. One live indicator dot, one motion showpiece (merge scan sweep).
- **Mood:** a camera's EVF readout. Neutral mid-dark gray surround so photos judge true (a tinted surround biases color judgment — the pro-tool rule). Calm, exact, technical.
- **Reference points:** Capture One neutral gray chrome, Sony Alpha OSD (uppercase micro-labels, blue selection, mono readouts), Hasselblad restraint.

## Typography
Three voices, each from camera/instrument language:
- **Display/wordmark:** Barlow Semi Condensed 600, uppercase, letter-spacing .06em — technical, Sony-OSD-adjacent. Self-hosted (~10KB). Serif was tried (v0.4.1 "Darkroom Instrument") and rejected for the pro audience: serif reads editorial/lifestyle.
- **Body/UI:** system sans (`-apple-system, BlinkMacSystemFont, "Segoe UI", Ubuntu, sans-serif`). **Declared feature:** no font bytes over the wire except the subsets. Do not "fix" it with a body webfont.
- **Data/measurements:** JetBrains Mono, tabular-nums — every measured number (rms, dimensions, ISO, merge time) and every uppercase micro-label/badge. Prose never mono.
- **Loading:** self-host subsets in `src/web/fonts/` (Barlow Semi Condensed 600/700, JetBrains Mono). Fallbacks: Segoe UI / ui-monospace.
- **Scale:** wordmark 16px condensed; body 14px/1.55; small 12px; OSD micro-labels 9.5–10.5px mono, uppercase, letter-spaced.

## Color
- **Approach:** restrained and **neutral**. Surfaces carry no warm or cool cast — this is the pro rule for judging photos true. Accent on the primary action, selection, split grip, and live dot only.
- **Accent (Sony blue):** `#4a9eff` (hi `#6fb2ff`, ink `#04121f`, dim `#16283c`)
- **Neutrals (surfaces):** bg `#1a1b1c` · sunken `#1d1e20` · panel `#232427` · line `#34363a` · line-soft `#2a2c2f`
- **Text:** `#e8eaed` · dim `#b8bcc2` · muted `#9aa0a6`
- **Semantic / verdicts:** good `#4cc38a` on `#16281f` · soft `#e0b341` on `#2a2416` · bad `#e07a7a` on `#2c1a1a`
- **Dark mode:** dark-only by design. `color-scheme: dark`.

## Spacing
- **Base unit:** 8px. Scale: xs 4 · sm 8 · md 12 · lg 16 · xl 24 · 2xl 32 · 3xl 48.

## Layout
- **Approach:** grid-disciplined app shell. 360px sidebar + fluid canvas; one column below 960px.
- **Max content width:** ~1080px landing.
- **Border radius (hierarchical, instrument-tight):** sm 4px · md 6px · lg 8px. Badges 3px rectangular with a status dot — no pills, no 999px.

## Components
- **Status readouts (verdicts):** rectangular 3px, mono uppercase 9.5px, 1px tinted border, 6px status dot + label (GOOD / SOFT / OFF-style), tinted background. No pill shapes.
- **Live dot:** 7px accent circle with glow, mono uppercase 10–11px label, shown only while merging.
- **OSD readout (canvas overlay):** mono row over the photo: ISO · f-stop · shutter · output dimensions · alignment delta, hairline border, dark scrim. Model strings only from real EXIF, never decorative.

## Motion
- **Approach:** minimal-functional, plus one showpiece: merge progress scan sweep (accent gradient across the progress bar).
- **Easing:** enter(ease-out) exit(ease-in) move(ease-in-out). Duration: micro 50–100ms · short 150–250ms · medium 250–400ms · long 400–700ms (sweep).
- Respect `prefers-reduced-motion`.

## Voice (UI copy)
Plain, honest, no hype. Measured claims with real numbers ("0.22 px", "12000 × 8000", "4 of 8 frames"). Never "unlock", "supercharge", "seamless". Privacy stated once, flatly ("0 uploads").

## Decisions Log
| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-11-28 | Initial "Darkroom Instrument" system (warm near-black + amber + serif) | Created by /design-consultation for the hobbyist posture. |
| 2026-11-28 | Pivoted to "Pro Darkroom (Alpha)": neutral gray chrome, Sony-blue accent, condensed uppercase wordmark, rectangular OSD readouts; serif dropped | User targets professional photographers (Sony Alpha). Pro-tool research (Capture One/Lightroom neutral-surround rule; Sony OSD blue selection + mono labels): tinted warm chrome biases color judgment; serif reads lifestyle. |
