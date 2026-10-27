---
name: web-site
description: Use when building or redesigning a website, landing page, web app UI or HTML page. Gives art direction, a design system, section patterns, real imagery, interaction polish and an automatic visual check with a fix loop.
---

# Build a good-looking website

The goal is a site that looks designed for this brand, not like a template. A centred hero, three identical cards and a grey footer is the failure to avoid.

## 1. Art direction (6 lines, before code)
Write these lines in your plan, or in the brief when you delegate:
- **Purpose and audience.** What the visitor should feel and do (one primary action).
- **Direction.** Pick one from [directions.md](references/directions.md), or mix two, to fit the brand: editorial, soft tech, bold brutalist, luxury, playful, corporate clean, dark neon, organic. Do not default to the same direction every time.
- **Type.** A display font plus a text font from that direction (Google Fonts, or system fonts as a fallback). A type scale with real contrast between the hero and body (for example 72/48/28/18/16 on desktop).
- **Palette.** Background, surface, text, muted text, 1 accent and 1 secondary accent (hex). Check contrast: body text at least 4.5:1, large text at least 3:1.
- **Shape and depth.** One radius, one shadow style, and one signature motif (grain, gradient mesh, outlines, oversized numbers, a photo style).
- **Sections in order.** Choose the pattern for each section from [sections.md](references/sections.md), with at least 2 different layouts. Never build a page entirely out of identical centred blocks.

## 2. Design system first
- CSS variables (or Tailwind theme) for colours, fonts, the type scale, spacing (4/8/12/16/24/32/48/64/96), radius, shadow and transition timing. Use only these values.
- Containers: max width ~1200px (prose 65ch), side padding 16px on mobile and 24-32px on desktop, vertical rhythm 64-120px between sections on desktop.
- Components: button (primary, secondary, ghost) with hover, focus-visible, active and disabled states; input with label, error and help text; card; nav with a mobile menu.

## 3. Build
- Semantic HTML: header, nav, main, section, footer; one h1; headings in order; alt text on images; labels on inputs.
- Mobile first, using flex or grid with gap. No fixed pixel widths on containers. Test 375, 768 and 1280.
- **Real imagery.** When the team has an image member (the generate_image tool), generate hero and section images in the art direction's palette and style, and give the size and the project path. Otherwise use the project's assets, CSS/SVG art (gradients, shapes, patterns) or clearly labelled placeholders. Never hotlink random URLs, and never use stock-looking grey boxes.
- **Polish that sells:**
  - hover lift or colour shifts on cards and buttons (150-250 ms, ease-out);
  - visible focus rings;
  - a subtle reveal of sections on scroll (opacity and translate, once);
  - a sticky nav with a backdrop blur;
  - smooth anchor scrolling.
  Respect `prefers-reduced-motion` for ALL motion.
- **Content.** Specific headlines (benefit plus proof), short paragraphs, one primary CTA repeated 2-3 times. No lorem ipsum. Numbers, testimonials or contacts that are not from the user are marked as sample content.
- **Every control works.** Links go somewhere real, and buttons do something. Forms validate and show success or error. Remove what cannot work, or label it clearly.
- **Performance.** Responsive images (width and height set, `loading="lazy"` below the fold), fonts with `display=swap`, no layout shift.

## 4. Check it in the browser + review loop (required)
1. Build the real site: `npm run build`, then use `dist` (or the plain `index.html`). Serve it with the project's
   own dev or preview server when it has one; a plain HTML page can be opened as a `file://` path.
2. Open it in the side panel's browser (`browser_navigate`), read it (`browser_read`) and take screenshots
   (`browser_screenshot`) of the top, the middle and the end of the page. If the project has Playwright or
   another browser test runner, also check 375, 768 and 1280 px wide with it.
3. Look for: console errors, broken images, horizontal scroll, overlapping or clipped text, small tap targets,
   empty links, low contrast and inputs without labels. Fix every real problem in one batch, then check again.
   At most 3 rounds.
4. Look at the screenshots yourself, or have the lead look at them, and score each item 1-5:
   - hierarchy: one clear focal point per screen;
   - rhythm and spacing;
   - contrast and legibility;
   - distinctiveness: it does not look like a template;
   - mobile layout;
   - imagery quality.
   Rework anything below 4.

## 5. Report
Report what the check found (problems before and after), the screenshots checked, and what is sample content or not verified.
