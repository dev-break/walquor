import { defineConfig } from 'astro/config';
import { docLinks } from './src/plugins/doc-links.mjs';

export default defineConfig({
  site: process.env.SITE_URL || 'http://localhost:8092',
  // English pages have no prefix. The texts are in src/i18n and translations.
  i18n: { locales: ['en', 'ru', 'kk'], defaultLocale: 'en' },
  markdown: {
    remarkPlugins: [docLinks],
    shikiConfig: { themes: { light: 'github-light', dark: 'github-dark-dimmed' }, defaultColor: false },
  },
  build: { inlineStylesheets: 'never' },
  devToolbar: { enabled: false },
});
