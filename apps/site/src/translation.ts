import { type CollectionEntry, getEntry } from 'astro:content';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Language } from './i18n';

/** The text in a language, or the English one if there is no translation. Older translations are marked. */
export async function translation(
  entry: CollectionEntry<'docs'> | CollectionEntry<'changelog'>,
  language: Language,
) {
  if (language === 'en') return { entry, state: 'current' as const };
  const id = `${language}/${entry.collection === 'docs' ? `docs/${entry.id}` : 'changelog'}`;
  const translated = await getEntry('translations', id);
  if (!translated) return { entry, state: 'missing' as const };
  const hash = createHash('sha256').update(readFileSync(entry.filePath!)).digest('hex').slice(0, 12);
  return {
    entry: translated,
    state: translated.data.source === hash ? ('current' as const) : ('older' as const),
  };
}
