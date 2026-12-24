import { defineConfig } from 'astro/config';
import { docLinks } from './src/plugins/doc-links.mjs';

export default defineConfig({
  site: process.env.SITE_URL || 'http://localhost:8092',
  // English pages have no prefix. Add 'ru' or 'kk' here, a file in src/i18n and pages under src/pages/<locale>.
  i18n: { locales: ['en'], defaultLocale: 'en' },
  markdown: {
    remarkPlugins: [docLinks],
    shikiConfig: { themes: { light: 'github-light', dark: 'github-dark-dimmed' }, defaultColor: false },
  },
  build: { inlineStylesheets: 'never' },
  devToolbar: { enabled: false },
});
