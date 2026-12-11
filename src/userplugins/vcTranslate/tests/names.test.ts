import { describe, expect, it } from "vitest";

import { SUPPORTED_LANGUAGE_CODES } from "../languages";
import { aiOnlyName, letterScripts, nameToTranslate, pronounsToTranslate, readerScripts, sayNothingNew } from "../surfaces/names";

/**
 * Spec 0.2.8 "Names and pronouns", decisions 7 to 10, cases 26, 27 and 32:
 * a name is translated by itself only when its script is one the reader does
 * not read; fancy fonts are decoded first and a decoded name in the reader's
 * script is never sent.
 */

describe("which names are translated automatically (decision 9)", () => {
    it("a different script than the reader's: 王小明, Дмитрий, 김민준 for an English reader", () => {
        expect(nameToTranslate("王小明", "en")).toBe("王小明");
        expect(nameToTranslate("Дмитрий", "en")).toBe("Дмитрий");
        expect(nameToTranslate("김민준", "en")).toBe("김민준");
        expect(nameToTranslate("محمد", "en")).toBe("محمد");
        expect(nameToTranslate("さくら", "en")).toBe("さくら");
    });

    it("the same script: nothing, so Google never turns a name into a meaning (Rose, Luna)", () => {
        for (const name of ["Rose", "Luna", "Jürgen", "Zoë", "Ñandú", "xX_Shadow_Xx", "Łukasz"]) {
            expect(nameToTranslate(name, "en"), name).toBeNull();
            expect(nameToTranslate(name, "de"), name).toBeNull();
        }
        expect(nameToTranslate("Дмитрий", "ru")).toBeNull();
        expect(nameToTranslate("王小明", "zh")).toBeNull();
        expect(nameToTranslate("김민준", "ko")).toBeNull();
    });

    it("Latin letters are readable for EVERY reader: a Latin name is never sent, whatever the reading language", () => {
        // Not any more (owner, 2026-10-16): "no one wants an English name translated".
        for (const code of ["ru", "ja", "ar", "zh", "ko", "hi", "th", "el", "he"]) {
            for (const name of ["John", "Rose", "surfer_05", "Carito ❀⋆˙"]) expect(nameToTranslate(name, code), `${code}: ${name}`).toBeNull();
        }
    });

    it("Japanese readers read Han, Hiragana and Katakana; Korean readers Hangul and Han", () => {
        expect(nameToTranslate("山田太郎", "ja")).toBeNull();
        expect(nameToTranslate("さくら", "ja")).toBeNull();
        expect(nameToTranslate("サクラ", "ja")).toBeNull();
        expect(nameToTranslate("王小明", "ko")).toBeNull();
        expect(nameToTranslate("さくら", "zh")).toBe("さくら");
    });

    it("two-script languages: both scripts are the reader's own", () => {
        expect(nameToTranslate("Марко", "sr")).toBeNull();
        expect(nameToTranslate("Marko", "sr")).toBeNull();
    });

    it("a mixed name with any letter in a foreign script is sent whole", () => {
        expect(nameToTranslate("Dima | Дима", "en")).toBe("Dima | Дима");
    });

    it("no letters at all (digits, emoji, symbols): nothing", () => {
        for (const name of ["12345", "✨✨", "🌸🌸", "_-_", "", "   ", "[]"]) expect(nameToTranslate(name, "en"), name).toBeNull();
    });

    it("anything that is not a usable string: nothing, never a throw", () => {
        for (const v of [undefined, null, 42, {}, [], true]) {
            expect(nameToTranslate(v, "en")).toBeNull();
            expect(pronounsToTranslate(v, "en")).toBeNull();
        }
        expect(nameToTranslate("Дмитрий", undefined)).toBe("Дмитрий");
        expect(nameToTranslate("Дмитрий", 7)).toBe("Дмитрий");
    });

    it("an absurdly long text is not a name and is never sent", () => {
        expect(nameToTranslate("Д".repeat(101), "en")).toBeNull();
        expect(nameToTranslate("Д".repeat(100), "en")).toBe("Д".repeat(100));
    });

    it("a regional reading language reads as its base (pt-BR is pt, zh-TW is zh)", () => {
        expect(nameToTranslate("João", "pt-BR")).toBeNull();
        expect(nameToTranslate("王小明", "zh-TW")).toBeNull();
        expect(readerScripts("ZH_tw").has("Han")).toBe(true);
    });

    it("every reading language Subline offers has a script, and an unknown one reads as Latin", () => {
        for (const code of SUPPORTED_LANGUAGE_CODES) expect(readerScripts(code).size, code).toBeGreaterThan(0);
        expect([...readerScripts("xx")]).toEqual(["Latin"]);
    });

    /**
     * A name in each reading language's own script. Every language Subline
     * offers is listed, so a new language needs a deliberate entry here; and
     * a language that lost its script (read as Latin by the fallback) would
     * send every name its reader can read to Google, which turns names into
     * meanings (decision 9).
     */
    const OWN_SCRIPT_NAMES: Record<string, string[]> = {
        af: ["Pieter"], am: ["አበበ"], ar: ["محمد"], az: ["Əli"], be: ["Аляксандр"], bg: ["Иван"],
        bn: ["রবীন্দ্র"], bs: ["Emir"], ca: ["Jordi"], cs: ["Jiří"], cy: ["Siôn"], da: ["Søren"],
        de: ["Jürgen"], el: ["Γιώργος"], en: ["Rose"], eo: ["Zamenhof"], es: ["Lucía"], et: ["Jüri"],
        eu: ["Iñaki"], fa: ["مریم"], fi: ["Väinö"], fil: ["Josefa"], fr: ["Hélène"], ga: ["Seán"],
        gl: ["Xosé"], gu: ["નરેન્દ્ર"], ha: ["Aminu"], he: ["דוד"], hi: ["राहुल"], hr: ["Đuro"],
        hu: ["Gergő"], hy: ["Արամ"], id: ["Budi"], is: ["Þóra"], it: ["Giulia"],
        ja: ["さくら", "サクラ", "山田", "山田さくら"], jv: ["Bambang"], ka: ["გიორგი"], kk: ["Нұрлан"],
        km: ["សុខា"], kn: ["ರಾಜು"], ko: ["김민준", "金"], ku: ["Azad", "ئازاد"], ky: ["Айбек"], lo: ["ສົມພອນ"],
        lt: ["Jūratė"], lv: ["Jānis"], mk: ["Ѓорѓи"], ml: ["മോഹൻ"], mn: ["Бат-Эрдэнэ"], mr: ["सचिन"],
        ms: ["Ahmad"], mt: ["Ġużeppi"], my: ["အောင်"], ne: ["बिमल"], nl: ["Bram"], no: ["Øyvind"],
        pa: ["ਹਰਪ੍ਰੀਤ"], pl: ["Łukasz"], ps: ["احمد"], pt: ["João"], ro: ["Ștefan"], ru: ["Дмитрий"],
        si: ["සුනිල්"], sk: ["Ľubomír"], sl: ["Žiga"], so: ["Cabdi"], sq: ["Arbër"], sr: ["Душан", "Dušan"],
        sv: ["Åsa"], sw: ["Juma"], ta: ["முருகன்"], te: ["రాము"], th: ["สมชาย"], tr: ["Ağaoğlu"],
        uk: ["Олена"], ur: ["عمران"], uz: ["Otabek", "Отабек"], vi: ["Nguyễn"], yo: ["Adébáyọ̀"], zh: ["王小明"],
        zu: ["Thandiwe"]
    };

    it("every reading language: a name in its own script is never sent by itself, one in another script is", () => {
        expect(Object.keys(OWN_SCRIPT_NAMES).sort()).toEqual([...SUPPORTED_LANGUAGE_CODES].sort());
        for (const code of SUPPORTED_LANGUAGE_CODES) {
            for (const name of OWN_SCRIPT_NAMES[code]) expect(nameToTranslate(name, code), `${code}: ${name}`).toBeNull();
            const foreign = readerScripts(code).has("Han") ? "Дмитрий" : "王小明";
            expect(nameToTranslate(foreign, code), `${code}: ${foreign}`).toBe(foreign);
        }
    });

    it("whitespace inside a name is folded, the edges trimmed", () => {
        expect(nameToTranslate("  王  小明 ", "en")).toBe("王 小明");
    });
});

describe("fancy fonts are decoded first (case 32)", () => {
    it("a Latin name in a math or fullwidth font is readable to a Latin reader: not sent", () => {
        expect(nameToTranslate("𝓓𝓶𝓲𝓽𝓻𝔂", "en")).toBeNull();
        expect(nameToTranslate("ＤＭＩＴＲＹ", "en")).toBeNull();
        expect(nameToTranslate("ᴅᴍɪᴛʀʏ", "en")).toBeNull();
    });

    it("a font name is never sent for any reader; beside another script it is sent DECODED, never as the font", () => {
        expect(nameToTranslate("𝓓𝓶𝓲𝓽𝓻𝔂", "ru")).toBeNull();
        expect(nameToTranslate("𝓓𝓶𝓲𝓽𝓻𝔂 | 王小明", "ru")).toBe("Dmitry | 王小明");
    });
});

describe("a decorated or look-alike Latin name is still the reader's script (decision 9, case 32)", () => {
    it("one or two letters of another script as decoration on a Latin name: not sent", () => {
        for (const name of ["Luna ツ", "メLuna", "彡Luna彡", "Kim 金", "Alexander 王明", "Luna 月"]) {
            expect(nameToTranslate(name, "en"), name).toBeNull();
        }
    });

    it("more than decoration is a name in another script: sent whole", () => {
        // Three foreign letters, or not clearly fewer than the reader's own.
        expect(nameToTranslate("Li 王小明", "en")).toBe("Li 王小明");
        expect(nameToTranslate("Kim 王明", "en")).toBe("Kim 王明");
        expect(nameToTranslate("Al ツ", "en")).toBe("Al ツ");
        expect(nameToTranslate("ツ", "en")).toBe("ツ");
        expect(nameToTranslate("Dima | Дима", "en")).toBe("Dima | Дима");
        expect(nameToTranslate("Alex Петров", "en")).toBe("Alex Петров");
    });

    it("the decoration rule is the same for every reader: a Russian reader's Дима ツ is not sent", () => {
        expect(nameToTranslate("Дима ツ", "ru")).toBeNull();
        expect(nameToTranslate("Дима 王小明", "ru")).toBe("Дима 王小明");
    });

    it("Greek and Cyrillic letters used as Latin inside a word are read as Latin: not sent", () => {
        for (const name of ["Lυηα", "Lunα", "ΛLΞX", "xX_ѕℓαуєя_Xx", "ѕαуєя"]) {
            expect(nameToTranslate(name, "en"), name).toBeNull();
        }
    });

    it("a real word in one script is never read as Latin, even when its letters look Latin", () => {
        // A word in a single script is real writing, not a font.
        expect(nameToTranslate("ΚΑΤΙΑ", "en")).toBe("ΚΑΤΙΑ");
        expect(nameToTranslate("Ваня", "en")).toBe("Ваня");
        expect(nameToTranslate("Vanya Ваня", "en")).toBe("Vanya Ваня");
        // Japanese mixes Han and kana in one word; neither looks Latin.
        expect(nameToTranslate("山田さくら", "en")).toBe("山田さくら");
        // A mixed word with a letter that looks like nothing Latin stays as written.
        expect(nameToTranslate("Dжжa", "en")).toBe("Dжжa");
    });

    it("a look-alike Latin name is never sent for a reader of another script either", () => {
        expect(nameToTranslate("Lυηα", "ru")).toBeNull();
        expect(nameToTranslate("xX_ѕℓαуєя_Xx", "ja")).toBeNull();
    });

    it("a reader of Greek or Cyrillic reads those letters as written: nothing is folded for them", () => {
        expect(nameToTranslate("Lυηα", "el")).toBeNull();
        expect(nameToTranslate("Дима", "ru")).toBeNull();
    });
});

describe("pronouns are free text: the bio's rule, by language, not the name's script rule (owner test 2026-10-16)", () => {
    it("any pronouns with a letter are handed on, decoded, for any reader: Google decides by language", () => {
        expect(pronounsToTranslate("he/him", "en")).toBe("he/him");
        expect(pronounsToTranslate("𝓼𝓱𝓮/𝓱𝓮𝓻", "en")).toBe("she/her");
        expect(pronounsToTranslate("ｓｈｅ／ｈｅｒ", "en")).toBe("she/her");
        expect(pronounsToTranslate("i'm a discord concept", "es")).toBe("i'm a discord concept");
        expect(pronounsToTranslate("он/его", "ru")).toBe("он/его");
    });

    it("pronouns with no letter are nothing", () => {
        for (const p of ["🌸", "/", "123", " ", "❀⋆˙"]) expect(pronounsToTranslate(p, "es"), p).toBeNull();
    });

    it("pronouns in another script are handed on, decoded", () => {
        expect(pronounsToTranslate("он/его", "en")).toBe("он/его");
        expect(pronounsToTranslate("他/他", "en")).toBe("他/他");
        expect(pronounsToTranslate("𝓸𝓷 | они/их", "ja")).toBe("on | они/их");
    });


    it("independent of the name: a Latin name with Cyrillic pronouns sends only the pronouns", () => {
        expect(nameToTranslate("Carito", "en")).toBeNull();
        expect(pronounsToTranslate("она/её", "en")).toBe("она/её");
    });

    it("nothing with no letters, and nothing that is not a usable string", () => {
        expect(pronounsToTranslate("✨/✨", "ru")).toBeNull();
        expect(pronounsToTranslate("", "ru")).toBeNull();
        for (const v of [undefined, null, 42, {}]) expect(pronounsToTranslate(v, "ru")).toBeNull();
    });
});

describe("normalized first, decoration ignored (owner rule 3, 2026-10-16)", () => {
    it("a Latin name dressed in fonts, symbols and emoji is nothing for an English reader", () => {
        for (const name of [
            "Carito ❀⋆˙", "✦ Carito ❀⋆˙", "𝓒𝓪𝓻𝓲𝓽𝓸 ❀⋆˙", "Ｃａｒｉｔｏ", "ℭ𝔞𝔯𝔦𝔱𝔬", "Ⓒⓐⓡⓘⓣⓞ", "🄲🄰🅁🄸🅃🄾",
            "⋆｡°✩ carito ✩°｡⋆", "carito ♡₊˚ 🦢・₊✧", "꒰ carito ꒱", "carito ⁺‧₊˚ ཐི⋆♱⋆ཋྀ ˚₊‧⁺"
        ]) {
            expect(nameToTranslate(name, "en"), name).toBeNull();
            expect(nameToTranslate(name, "fr"), name).toBeNull();
        }
    });

    it("letters from scripts no reading language uses are decoration (ꕤ, ᥫ᭡, ꨄ, ᰔ, 𐙚, ꜝˊˎ): never sent, alone or beside a name", () => {
        for (const name of ["ꕤ", "ᥫ᭡", "ꨄ︎", "ᰔ", "𐙚", "ꜝˊˎ", "ꕤ Carito ꕤ", "ᥫ᭡ carito", "carito ᰔ ꨄ ᥫ᭡ 𐙚"]) {
            expect(nameToTranslate(name, "en"), name).toBeNull();
        }
        // The same decoration around a name in another script: the name is still sent.
        expect(nameToTranslate("ꕤ Дмитрий ꕤ", "en")).not.toBeNull();
    });

    it("emoji-only, symbol-only and digit-only names: nothing, for every reader", () => {
        for (const code of ["en", "ru", "ja", "zh", "ar"]) {
            for (const name of ["🌸🌸", "❀⋆˙", "✦", "⋆｡°✩", "2007", "🌸 2007 ❀"]) {
                expect(nameToTranslate(name, code), `${code}: ${name}`).toBeNull();
            }
        }
    });

    it("a fancy Latin name is Latin for every reader: never sent; beside another script, sent normalized", () => {
        expect(nameToTranslate("Ⓒⓐⓡⓘⓣⓞ", "ru")).toBeNull();
        expect(nameToTranslate("Ｃａｒｉｔｏ", "ja")).toBeNull();
        expect(nameToTranslate("𝓒𝓪𝓻𝓲𝓽𝓸 ❀⋆˙", "ru")).toBeNull();
        expect(nameToTranslate("Ⓒⓐⓡⓘⓣⓞ 王小明", "ru")).toBe("Carito 王小明");
    });

    it("NFKC first: compatibility characters count as the letters they stand for (circled katakana are サクラ)", () => {
        expect(nameToTranslate("㋚㋗㋶", "en")).toBe("サクラ");
        expect(nameToTranslate("㋚㋗㋶", "ja")).toBeNull();
    });

    it("mixed scripts: one real letter of another script beyond decoration is enough", () => {
        expect(nameToTranslate("Carito | Карито", "en")).toBe("Carito | Карито");
        expect(nameToTranslate("ꕤ 王小明", "en")).toBe("ꕤ 王小明");
    });

    it("Japanese reader: kanji and kana names are read, a Hangul or Cyrillic one is not", () => {
        for (const name of ["山田太郎", "さくら🌸", "サクラ❀", "ｻｸﾗ"]) {
            expect(nameToTranslate(name, "ja"), name).toBeNull();
        }
        expect(nameToTranslate("김민준", "ja")).toBe("김민준");
        expect(nameToTranslate("Дмитрий", "ja")).toBe("Дмитрий");
    });

    it("Russian reader: Cyrillic names are read, Latin and Han are not", () => {
        for (const name of ["Дмитрий", "✦ Дима ✦"]) {
            expect(nameToTranslate(name, "ru"), name).toBeNull();
        }
        expect(nameToTranslate("Дима ❀⋆˙", "ru")).toBeNull();
        expect(nameToTranslate("Carito", "ru")).toBeNull();
        expect(nameToTranslate("surfer_05", "ru")).toBeNull();
        expect(nameToTranslate("王小明", "ru")).toBe("王小明");
        expect(nameToTranslate("Сергей", "ja")).toBe("Сергей");
    });
});

describe("an answer that says nothing new is never shown (owner rule 4)", () => {
    it("empty, blank or letterless answers say nothing", () => {
        for (const a of ["", "   ", "❀⋆˙", "✦", "123", undefined, null, 42]) expect(sayNothingNew(a, "王小明"), String(a)).toBe(true);
    });

    it("the name handed back, with other case, symbols, emoji, digits or a font: nothing new", () => {
        expect(sayNothingNew("Carito", "✦ Carito ❀⋆˙")).toBe(true);
        expect(sayNothingNew("CARITO", "𝓒𝓪𝓻𝓲𝓽𝓸")).toBe(true);
        expect(sayNothingNew("дмитрий 🌸", "Дмитрий")).toBe(true);
        expect(sayNothingNew("Wang Xiaoming", "王小明", "Wang Xiaoming")).toBe(true);
    });

    it("a real translation is something new", () => {
        expect(sayNothingNew("Wang Xiaoming", "王小明")).toBe(false);
        expect(sayNothingNew("Dmitry", "Дмитрий")).toBe(false);
        expect(sayNothingNew("Caritos", "Carito")).toBe(false);
    });
});

describe("letterScripts", () => {
    it("counts letters only", () => {
        expect([...letterScripts("Ab 12 !! 🌸")]).toEqual(["Latin"]);
        expect([...letterScripts("Дa")].sort()).toEqual(["Cyrillic", "Latin"]);
        expect(letterScripts("123").size).toBe(0);
    });

    it("ignores letters of scripts no reading language uses, and normalizes first", () => {
        expect([...letterScripts("ꕤᥫꨄᰔ𐙚ꜝˊ")]).toEqual([]);
        expect([...letterScripts("Ⓒⓐⓡ")]).toEqual(["Latin"]);
    });
});

describe("the names copy", () => {
    it("short and plain: no em dash, never free or trial, never Plugins or VcTranslate", async () => {
        const { NAMES_COPY } = await import("../upgradeCopy");
        const { SETTINGS_COPY } = await import("../settingsCopy");
        const all = JSON.stringify([NAMES_COPY, SETTINGS_COPY.translateNames]);
        expect(all).not.toMatch(/—|\bfree\b|\btrial\b|Plugins|VcTranslate/i);
        expect(NAMES_COPY.label).toBe("Translation:");
    });
});

describe("aiOnlyName: names only in a script no reading language uses (runes)", () => {
    it("three or more such letters and nothing else that is a letter", () => {
        expect(aiOnlyName("ᚠᚩᚱᛗᚢᚾᛞ")).toBe("ᚠᚩᚱᛗᚢᚾᛞ");
        expect(aiOnlyName("  ✧ ᚠᚩᚱ ✧ 99 ")).toBe("✧ ᚠᚩᚱ ✧ 99");
    });
    it("never for one or two runes, a counted script, a mix, or anything that is not a name", () => {
        for (const n of ["ᛟ", "ᛟᛟ", "✧ᛟ✧", "Carito ᚠᚩᚱ", "王小明ᚠᚩᚱ", "王小明", "Formund", "", "   ", "🌸🌸🌸", null, 42, "ᚠ".repeat(101)]) {
            expect(aiOnlyName(n), String(n)).toBeNull();
        }
    });
    it("is never a name Google is sent by itself", () => {
        expect(nameToTranslate("ᚠᚩᚱᛗᚢᚾᛞ", "en")).toBeNull();
    });
});
