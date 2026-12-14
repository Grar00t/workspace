import type { WorkspaceSource } from './types';

export interface StudioLanguageOption {
  code: string;
  nativeName: string;
  englishName: string;
  speechLang: string;
  dir: 'rtl' | 'ltr';
}

export const STUDIO_LANGUAGE_CATALOG: StudioLanguageOption[] = [
  { code: 'af', nativeName: 'Afrikaans', englishName: 'Afrikaans', speechLang: 'af-ZA', dir: 'ltr' },
  { code: 'ar', nativeName: 'العربية', englishName: 'Arabic', speechLang: 'ar-SA', dir: 'rtl' },
  { code: 'bn', nativeName: 'বাংলা', englishName: 'Bengali', speechLang: 'bn-IN', dir: 'ltr' },
  { code: 'ceb', nativeName: 'Cebuano', englishName: 'Cebuano', speechLang: 'fil-PH', dir: 'ltr' },
  { code: 'zh-CN', nativeName: '中文 (简体)', englishName: 'Chinese (Simplified)', speechLang: 'zh-CN', dir: 'ltr' },
  { code: 'zh-TW', nativeName: '中文 (繁體)', englishName: 'Chinese (Traditional)', speechLang: 'zh-TW', dir: 'ltr' },
  { code: 'nl', nativeName: 'Nederlands', englishName: 'Dutch', speechLang: 'nl-NL', dir: 'ltr' },
  { code: 'en', nativeName: 'English', englishName: 'English', speechLang: 'en-US', dir: 'ltr' },
  { code: 'es', nativeName: 'Español', englishName: 'Spanish', speechLang: 'es-ES', dir: 'ltr' },
  { code: 'es-419', nativeName: 'Español (Latinoamérica)', englishName: 'Spanish (Latin America)', speechLang: 'es-419', dir: 'ltr' },
  { code: 'es-MX', nativeName: 'Español (México)', englishName: 'Spanish (Mexico)', speechLang: 'es-MX', dir: 'ltr' },
  { code: 'fa', nativeName: 'فارسی', englishName: 'Persian', speechLang: 'fa-IR', dir: 'rtl' },
  { code: 'fr', nativeName: 'Français', englishName: 'French', speechLang: 'fr-FR', dir: 'ltr' },
  { code: 'de', nativeName: 'Deutsch', englishName: 'German', speechLang: 'de-DE', dir: 'ltr' },
  { code: 'he', nativeName: 'עברית', englishName: 'Hebrew', speechLang: 'he-IL', dir: 'rtl' },
  { code: 'hi', nativeName: 'हिन्दी', englishName: 'Hindi', speechLang: 'hi-IN', dir: 'ltr' },
  { code: 'id', nativeName: 'Bahasa Indonesia', englishName: 'Indonesian', speechLang: 'id-ID', dir: 'ltr' },
  { code: 'it', nativeName: 'Italiano', englishName: 'Italian', speechLang: 'it-IT', dir: 'ltr' },
  { code: 'ja', nativeName: '日本語', englishName: 'Japanese', speechLang: 'ja-JP', dir: 'ltr' },
  { code: 'ko', nativeName: '한국어', englishName: 'Korean', speechLang: 'ko-KR', dir: 'ltr' },
  { code: 'pl', nativeName: 'Polski', englishName: 'Polish', speechLang: 'pl-PL', dir: 'ltr' },
  { code: 'pt-BR', nativeName: 'Português (Brasil)', englishName: 'Portuguese (Brazil)', speechLang: 'pt-BR', dir: 'ltr' },
  { code: 'ru', nativeName: 'Русский', englishName: 'Russian', speechLang: 'ru-RU', dir: 'ltr' },
  { code: 'sv', nativeName: 'Svenska', englishName: 'Swedish', speechLang: 'sv-SE', dir: 'ltr' },
  { code: 'th', nativeName: 'ไทย', englishName: 'Thai', speechLang: 'th-TH', dir: 'ltr' },
  { code: 'tr', nativeName: 'Türkçe', englishName: 'Turkish', speechLang: 'tr-TR', dir: 'ltr' },
  { code: 'uk', nativeName: 'Українська', englishName: 'Ukrainian', speechLang: 'uk-UA', dir: 'ltr' },
  { code: 'ur', nativeName: 'اردو', englishName: 'Urdu', speechLang: 'ur-PK', dir: 'rtl' },
  { code: 'vi', nativeName: 'Tiếng Việt', englishName: 'Vietnamese', speechLang: 'vi-VN', dir: 'ltr' },
];

export function findStudioLanguage(codeOrName?: string): StudioLanguageOption {
  if (!codeOrName) {
    return STUDIO_LANGUAGE_CATALOG.find((l) => l.code === 'en')!;
  }
  const needle = codeOrName.trim().toLowerCase();
  const exact = STUDIO_LANGUAGE_CATALOG.find(
    (l) =>
      l.code.toLowerCase() === needle ||
      l.nativeName.toLowerCase() === needle ||
      l.englishName.toLowerCase() === needle
  );
  if (exact) return exact;
  const prefix = STUDIO_LANGUAGE_CATALOG.find((l) =>
    l.code.toLowerCase().startsWith(needle)
  );
  return prefix ?? STUDIO_LANGUAGE_CATALOG.find((l) => l.code === 'en')!;
}

export function resolveStudioLanguagePromptLabel(codeOrName?: string): string {
  const opt = findStudioLanguage(codeOrName);
  return opt.nativeName === opt.englishName
    ? opt.englishName
    : `${opt.englishName} (${opt.nativeName})`;
}

export function filterStudioLanguages(query: string): StudioLanguageOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return STUDIO_LANGUAGE_CATALOG;
  return STUDIO_LANGUAGE_CATALOG.filter(
    (l) =>
      l.nativeName.toLowerCase().includes(q) ||
      l.englishName.toLowerCase().includes(q) ||
      l.code.toLowerCase().includes(q)
  );
}

/**
 * Extract real candidate topic phrases directly from loaded workspace sources
 * (headings and title lines only — zero fabricated suggestions).
 */
export function extractSourceTopics(
  sources: WorkspaceSource[],
  maxTopics = 4
): string[] {
  const selected = sources.filter((s) => s.selected);
  const pool = selected.length > 0 ? selected : sources;
  if (pool.length === 0) return [];

  const topics: string[] = [];
  const seen = new Set<string>();

  const pushTopic = (raw: string) => {
    const clean = raw
      .replace(/^#+\s*/, '')
      .replace(/^[-*•\d.)]+\s*/, '')
      .replace(/[:：]+$/, '')
      .trim();
    if (clean.length < 4 || clean.length > 56) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    topics.push(clean);
  };

  for (const src of pool) {
    const lines = src.content.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^#{1,3}\s+/.test(trimmed) || trimmed.endsWith(':')) {
        pushTopic(trimmed);
      }
      if (topics.length >= maxTopics) return topics;
    }
  }

  for (const src of pool) {
    pushTopic(src.title.replace(/\.[a-z0-9]{2,5}$/i, ''));
    if (topics.length >= maxTopics) break;
  }

  return topics.slice(0, maxTopics);
}
