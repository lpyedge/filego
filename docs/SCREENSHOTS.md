# Screenshots / 畫面截圖 / 画面キャプチャ

Generate images in `docs/screenshots/` from the real app with `scripts/capture-screenshots.mjs`: the built Worker and its static assets run locally on an isolated, throw-away R2 state with random secrets. Nothing touches Cloudflare, and no real data or secret appears in them.

```bash
npm ci
npm run build
npm run screenshots        # writes docs/screenshots/*.png
```

Needs Chromium for Playwright (`npx playwright install chromium`, or set `PLAYWRIGHT_CHROMIUM_PATH`). It uses port 8791 (`SCREENSHOT_PORT` to change it). `SCREENSHOT_LANGS=ja,en` captures only those languages.

For each language (`zh-Hant`, `ja`, `en`) it writes `portal` (My Files with a staged share), `share-records`, `security-settings` and `retrieve` at desktop width, and `portal` and `retrieve` at 375px (`-mobile`), named `<page>-<language>.png`. Every README embeds exactly these images in its own language, and `test/contracts/docs-links.spec.ts` checks that each referenced image exists and carries that language.

Before committing new images, look at each one. The retrieval code and the address `localhost:8791` shown in them belong to the throw-away run. Use images captured from the code being documented.
