import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

export const collections = {
  docs: defineCollection({
    loader: glob({ pattern: '**/*.md', base: '../../docs' }),
    schema: z.object({ title: z.string(), description: z.string(), order: z.number(), section: z.string() }),
  }),
};
