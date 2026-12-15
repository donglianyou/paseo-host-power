import { describe, expect, it } from "vitest";
import manifest from "../paseo-plugin.json";
import { messages } from "./messages";

const nonEnglishLocales = ["zh-CN", "ja", "ko", "es", "fr", "pt-BR", "ru", "ar"] as const;
const locales = ["en", ...nonEnglishLocales] as const;
const pluralSuffix = /_(zero|one|two|few|many|other)$/;

type Resource = (typeof messages.resources)[string];

function flatten(resource: Resource, prefix = ""): [string, string][] {
  return Object.entries(resource).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return typeof value === "string" ? [[path, value]] : flatten(value, path);
  });
}

const english = flatten(messages.resources.en).filter(([key]) => !pluralSuffix.test(key));

describe("Host Power Control translations", () => {
  it("registers all nine locale resources", () => {
    expect(Object.keys(messages.resources).sort()).toEqual([...locales].sort());
  });

  it.each(locales)("%s contains every non-plural English key", (locale) => {
    // The defineTranslations call in ./messages validates placeholders at import time.
    const resource = new Map(flatten(messages.resources[locale]));
    for (const [key] of english) {
      expect(resource.get(key)?.trim(), `${locale}:${key}`).toBeTruthy();
    }
  });

  it.each(locales)("%s identifies the display target and explains failures", (locale) => {
    const resource = new Map(flatten(messages.resources[locale]));
    const displayRequested = resource.get("wol.displayRequested");
    const displayFailed = resource.get("wol.displayFailed");
    expect(displayRequested).toContain("{{label}}");
    expect(displayFailed).toContain("{{label}}");
    expect(displayFailed).toContain("{{error}}");
  });

  it("has listing metadata for all eight non-English locales", () => {
    expect(Object.keys(manifest.translations).sort()).toEqual([...nonEnglishLocales].sort());
    for (const locale of nonEnglishLocales) {
      const translation = manifest.translations[locale];
      expect(translation.name.trim(), `${locale}.name`).toBeTruthy();
      expect(translation.description.trim(), `${locale}.description`).toBeTruthy();
    }
  });
});
