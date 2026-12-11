import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { maskBit, penalty, qrMatrix, type QrMatrix, qrSvgPath, qrViewSize } from "../qr";

/**
 * THE QR CODE FOR "PAY ON ANOTHER DEVICE" (qr.ts).
 *
 * REFERENCE. Every expected symbol below was made by the `qrcode` npm
 * package (1.5.4, the most used QR encoder for Node), byte mode, level M,
 * its own mask choice, and is kept as the SHA-256 of its rows ("1" dark,
 * "0" light, one row per line). One text per version, 1 to 40, each at the
 * exact byte capacity of that version, so every block layout, alignment
 * pattern set, version block and the 8 to 16 bit count switch is covered.
 * Generated 2026-10-14 offline (no network at test time).
 */

const text = (len: number, seed: number) => Array.from({ length: len }, (_, i) => String.fromCharCode(33 + (i * 7 + seed) % 90)).join("");
const hash = (m: QrMatrix) => createHash("sha256").update(m.map(r => r.map(b => (b ? "1" : "0")).join("")).join("\n")).digest("hex");

/** [version, bytes (that version's capacity at level M), the mask the reference chose, SHA-256]. */
const REFERENCE: [number, number, number, string][] = [
    [1, 14, 2, "bb34abb38e54ed8d92f0a127775d0d976892eaf3695edee53201e0c208ab6129"],
    [2, 26, 4, "def1b215350e53cab723efaabd2f588f3b0db03f8971dee590ae4fb59620790a"],
    [3, 42, 6, "b9b2dd04bdee9aa2adbdfc0b78c69c36d73746c20d88361b4a623c597add4bbe"],
    [4, 62, 6, "097b618d85aa28f9c68d144d4580bc30c5745fe9274045ef1c6f1bc9461b2258"],
    [5, 84, 4, "9f80700fa6d95756e76bed646449a1f85c1d18d19069c3877b1ea2383653e01a"],
    [6, 106, 2, "43a70e7621ffbeb1c018a86fed0b6cdfdec7d659edeb62e306379454b4d04608"],
    [7, 122, 6, "a81216463076e5c8a1de560790065ef022237e7fe56d3aac3f6b39bb47969d8b"],
    [8, 152, 6, "51af661756936d583a0077eee4a2ec73925672f7276439ba121dd37230b265be"],
    [9, 180, 2, "e98e8a376a59fb2d9b3bc70d78289fee67660a8c0d9335d4b29c28d84fe30aa1"],
    [10, 213, 2, "206c6a1083a372a3ecf818e720d61e0d5cd565f9d313c5fa1d5510980612c083"],
    [11, 251, 1, "e5100bf84ece1929795da99aabfd6ddfff97f317cbdf76e58d3ede142c271f73"],
    [12, 287, 2, "4e3e3b9d55de987c89fc80d2bb1fe44fe74c7a32b0c9b860d400f0382b5dc4ad"],
    [13, 331, 2, "6e956997f20327480f9176bdf9450c90b0018e8fea02e02ed5497c9e0072c3f6"],
    [14, 362, 6, "3c32bdebc9d62fe7c72bcfe2428aad58ad1ebd398ccd51a022bdae6fa3577700"],
    [15, 412, 5, "a495deac97b585ec3aaedd5212e5f6f51de4bd699b4e817c1ea28009b07f8a51"],
    [16, 450, 1, "e8994ec8008a293c176bf68b9328f13b704d8dd433af4447d4dda767d6ca1dd6"],
    [17, 504, 3, "3c977b7095a6cc9dfffe9495fdeb65fcdf9b4d302a503808e247509d6f7cae53"],
    [18, 560, 2, "c3c8ba06ca6622aa77df18543b95ad148788d1ff273955dbcb2f2651683d8bd5"],
    [19, 624, 1, "ac3e51dd83e0c75572316ee770bec73c7932ace66a8c015aee92b1d72b8cded3"],
    [20, 666, 3, "e65fff66ee4bd21c090a4e7bd043a38f6a51a96abc9737a9e59d21bb67aba833"],
    [21, 711, 2, "82c6f2386d0768c0345dbdcf0b29529d19871a12e0db77619e81a8624cc32015"],
    [22, 779, 5, "b53b02fd870de8f8aa441f74bd225b07508ef882aacc2e5a21fd545eaec93f90"],
    [23, 857, 6, "d9f99b53fbe43830f2fbe8bf82753d2c13ffeb58dfc3d758ff3e865466b1c3bd"],
    [24, 911, 6, "3458610f32f091fed817f292382b080470b86382228a8be7627b0499d2cf7cd1"],
    [25, 997, 4, "fcaf8d8bd5c77516a4dea8f0f767598ae9b6cedb44e6c294bc9042e6a549779f"],
    [26, 1059, 3, "2a210293ccf1f2ee3e2d73cefe8f2fc0f90c8b6dfcb2d2cb57b7739ad68bb6e7"],
    [27, 1125, 2, "e0e044bbf115645a83e101515ec5cca59d5560358f172895f246e5b49d8a6392"],
    [28, 1190, 3, "1947d79268f6dae42794761f735bbfe5e9fa226358ba2fca1856eda4361306aa"],
    [29, 1264, 1, "33a08d384c2603d30a7c1a93d6fe4693b97f3e434d18c3b4aefbc64f38621270"],
    [30, 1370, 4, "a1ecb5a6ff2bc0769f7e14cf8bd9ef1f683f6e079c06e8291fe1609691e32bc2"],
    [31, 1452, 2, "c19f4987cc82f268052590c916ce921b3a4977bd7ffac6ab1671fa0443649953"],
    [32, 1538, 2, "0019d545232dab64f42f5ca1191ec7d10aeb37328ab81fb224af87f8897b0235"],
    [33, 1628, 4, "be175458e505a8ff3918aaf8027f9dfd9ced2fecfae860364dd4e600600bcbbe"],
    [34, 1722, 3, "14ecc358326f9bd870d3c3d80fa6fc1602d7cd6751a969d393b5d179c02042fe"],
    [35, 1809, 2, "e27589404a7d3a014430abe51015f3f8e84b8deaa3c4899aef6810bb36af66fe"],
    [36, 1911, 2, "0ec400ec263ac5c5f1bbbde00950c0c6711288f1376f5e2e9156c787a1ecdcaf"],
    [37, 1989, 5, "cf135f410187fc5a5be261145267c3566e5f8cc919dfa052f6b286aa6aa2b0bd"],
    [38, 2099, 4, "89cc7ec3057a9dee8a6a33087a8354f1b99ad821fc3049d01e04e61da5013af4"],
    [39, 2213, 2, "5d8fc442d022b058e2444fb28ce7f5a501c396dba2ec34edb79ffc63223ab4aa"],
    [40, 2331, 2, "f9fba1229b3ed1da4127745be1e9a7e38c133ff73250fa994bda9a9be3bac320"]
];

/** Read the format bits back (the copy around the top-left finder): [level bits, mask], or null when its BCH check fails. */
function readFormat(m: QrMatrix): [number, number] | null {
    const at = (x: number, y: number) => (m[y]![x] ? 1 : 0);
    let bits = 0;
    const cells: [number, number][] = [];
    for (let i = 0; i <= 5; i++) cells.push([8, i]);
    cells.push([8, 7], [8, 8], [7, 8]);
    for (let i = 9; i < 15; i++) cells.push([14 - i, 8]);
    cells.forEach(([x, y], i) => { bits |= at(x, y) << i; });
    const raw = bits ^ 0x5412;
    let rem = raw;
    for (let i = 14; i >= 10; i--) if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
    if (rem !== 0) return null;
    return [(raw >>> 13) & 3, (raw >>> 10) & 7];
}

describe("qrMatrix, against the reference encoder", () => {
    it.each(REFERENCE)("version %i (%i bytes) is the reference symbol, mask %i", (version, len, mask, sha) => {
        const m = qrMatrix(text(len, version))!;
        expect(m.length).toBe(version * 4 + 17);
        expect(readFormat(m)).toEqual([0, mask]);
        expect(hash(m)).toBe(sha);
    });

    it("one byte over a version's capacity moves to the next version", () => {
        for (const [version, len] of REFERENCE.slice(0, 39)) {
            expect(qrMatrix(text(len + 1, version))!.length).toBe((version + 1) * 4 + 17);
        }
    });

    it("a checkout link, and text that is not ASCII (UTF-8 bytes)", () => {
        expect(hash(qrMatrix("https://checkout.dodopayments.com/session/cks_0NofMhZ4QRA71V9lJw6K7abcdef")!)).toBe("04e719a890e11045f9c89faec5ebe25069fd8ce9996ebbae89798913e1f8d310");
        expect(hash(qrMatrix("héllo 王小明 Дмитрий 🙂")!)).toBe("fc5298c346ceff7915cc3d5485b2b4f3014d8d7979c0a82a9a45e62d7df0ab6a");
    });

    it("more than 2331 bytes does not fit: null, never a broken symbol", () => {
        expect(qrMatrix("A".repeat(2331))).not.toBeNull();
        expect(qrMatrix("A".repeat(2332))).toBeNull();
        // 2331 bytes, but fewer characters: the limit is in bytes.
        expect(qrMatrix("é".repeat(1166))).toBeNull();
    });

    it("the empty text is still a valid version 1 symbol", () => {
        const m = qrMatrix("")!;
        expect(m.length).toBe(21);
        expect(readFormat(m)?.[0]).toBe(0);
    });
});

describe("the parts", () => {
    it("a forced mask is used, and written in the format bits", () => {
        for (let mask = 0; mask < 8; mask++) expect(readFormat(qrMatrix("subline", mask)!)).toEqual([0, mask]);
    });

    it("the automatic mask is the lowest penalty, the lowest number on a tie", () => {
        const scores = Array.from({ length: 8 }, (_, mask) => penalty(qrMatrix("https://subline.page/", mask)!));
        const best = scores.indexOf(Math.min(...scores));
        expect(readFormat(qrMatrix("https://subline.page/")!)![1]).toBe(best);
    });

    it("maskBit follows the standard's eight formulas, and refuses a ninth", () => {
        expect(maskBit(0, 1, 1)).toBe(true);
        expect(maskBit(1, 3, 2)).toBe(true);
        expect(maskBit(2, 3, 1)).toBe(true);
        expect(maskBit(3, 1, 2)).toBe(true);
        expect(maskBit(4, 3, 2)).toBe(true);
        expect(maskBit(4, 3, 0)).toBe(false);
        expect(maskBit(5, 2, 3)).toBe(true);
        expect(maskBit(6, 1, 1)).toBe(true);
        expect(maskBit(6, 1, 3)).toBe(false);
        expect(maskBit(7, 1, 0)).toBe(false);
        expect(() => maskBit(8, 0, 0)).toThrow();
    });

    it("the SVG path draws exactly the dark modules, inside the quiet margin", () => {
        const m = qrMatrix("hi")!;
        const path = qrSvgPath(m);
        const dark = m.flat().filter(Boolean).length;
        expect(path.match(/M/g)!.length).toBe(dark);
        expect(qrViewSize(m)).toBe(21 + 8);
        // The top-left finder's corner module, offset by the 4-module margin.
        expect(path.startsWith("M4 4h1v1h-1z")).toBe(true);
        expect(qrSvgPath(m, 0).startsWith("M0 0h1v1h-1z")).toBe(true);
    });
});
