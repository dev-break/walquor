import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const page = z.object({ title: z.string(), description: z.string(), order: z.number(), section: z.string() });
export const collections = {
  docs: defineCollection({ loader: glob({ pattern: '**/*.md', base: '../../docs' }), schema: page }),
  changelog: defineCollection({ loader: glob({ pattern: 'CHANGELOG.md', base: '../..' }) }),
  /** `source` is the hash of the English text that was translated: see scripts/translations.mjs. */
  translations: defineCollection({
    loader: glob({ pattern: '{ru,kk}/**/*.md', base: './translations' }),
    schema: page.partial().extend({ source: z.string().optional() }),
  }),
};
