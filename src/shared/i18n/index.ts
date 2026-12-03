import { english, shortEnglish } from './en'

export type Language = 'en' | 'zh-CN'
export type LanguagePreference = 'system' | Language

export function resolveLanguage(preference: unknown, systemLanguages: readonly string[]): Language {
  if (preference === 'en' || preference === 'zh-CN') return preference
  for (const locale of systemLanguages) {
    const language = locale.toLowerCase().split(/[-_]/, 1)[0]
    if (language === 'zh') return 'zh-CN'
    if (language === 'en') return 'en'
  }
  return 'en'
}

let language: Language = 'zh-CN'

export function setLanguage(value: Language): void {
  language = value
}

export function getLanguage(): Language {
  return language
}

export function shortLabel(message: keyof typeof shortEnglish): string {
  return language === 'en' ? shortEnglish[message] : message
}

export function t(message: string, ...values: unknown[]): string {
  const translation =
    language === 'en' && Object.hasOwn(english, message) ? english[message] : message
  return values.length
    ? translation.replace(/\{(\d+)\}/g, (_, index) => String(values[index]))
    : translation
}
