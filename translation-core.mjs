// Pure translation transport helpers. No SillyTavern state or credentials here.
function failure(message, code = 'INVALID_TRANSLATION') {
    const error = new Error(`${message} 기존 번역을 유지했습니다.`);
    error.code = code;
    return error;
}

export function checkAbort(signal) {
    if (signal?.aborted) throw new DOMException('번역이 취소되었습니다.', 'AbortError');
}

// Locate one macro, including nested expressions, without evaluating any branch.
function macroEnd(text, start) {
    let depth = 0;
    for (let i = start; i < text.length - 1; i += 1) {
        if (text.startsWith('{{', i)) { depth += 1; i += 1; }
        else if (text.startsWith('}}', i)) {
            depth -= 1;
            i += 1;
            if (depth === 0) return i + 1;
        }
    }
    return -1;
}

export function protectTokens(source) {
    // A source prompt may itself contain examples of our transport markers.
    let nonce = 0;
    while (source.includes(`__PPT_TOKEN_${nonce}_`)) nonce += 1;
    const prefix = `__PPT_TOKEN_${nonce}_`;
    const pattern = () => new RegExp(`${prefix}\\d+__`, 'g');
    const values = [];
    const protect = value => `${prefix}${values.push(value) - 1}__`;
    const ruleNames = new Set(['PACING']);
    for (const match of source.matchAll(/^\s*#{1,6}\s+([A-Z][A-Z0-9_]*)\s*$/gm)) ruleNames.add(match[1]);

    function prose(text) {
        // Process in one pass: generated markers must never be protected again.
        return text.replace(/__PPT_TOKEN_[A-Za-z0-9_]+__|```[^\r\n`]*|~~~[^\r\n~]*|<\/?[A-Za-z][^>]*>|\$\{[^}]+\}|\{\d+\}|%[A-Za-z_][A-Za-z0-9_]*%|@[A-Za-z_][A-Za-z0-9_-]*|https?:\/\/[^\s<>]+|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\b[A-Z][A-Z0-9_]*\b|\r\n|[\r\n]|^[\t ]*(?:#{1,6}[\t ]+|[-*+][\t ]+|\d+[.)][\t ]+|>[\t ]*)/gm, match => {
            if (/^[A-Z][A-Z0-9]*$/.test(match) && !ruleNames.has(match)) return match;
            return protect(match);
        });
    }

    function scan(text) {
        let result = '';
        let cursor = 0;
        // Read a tag before looking for macros inside its quoted attributes.
        const nextSyntax = /{{|<\/?[A-Za-z](?:"[^"]*"|'[^']*'|[^'">])*>/g;
        while (cursor < text.length) {
            nextSyntax.lastIndex = cursor;
            const next = nextSyntax.exec(text);
            if (!next) { result += prose(text.slice(cursor)); break; }
            const start = next.index;
            result += prose(text.slice(cursor, start));
            if (next[0] !== '{{') {
                result += protect(next[0]);
                cursor = start + next[0].length;
                continue;
            }
            const end = macroEnd(text, start);
            if (end < 0) {
                // Keep the delimiter of incomplete templates, but translate prose.
                result += protect('{{');
                cursor = start + 2;
                continue;
            }
            const macro = text.slice(start, end);
            const inner = macro.slice(2, -2);
            const command = inner.match(/^\s*([\w/-]+)/)?.[1]?.toLowerCase();
            if (/^\s*\./.test(inner)
                || /^\s*\/[\w.-]+\s*$/.test(inner)
                || /^\s*[\w.-]+\s*$/.test(inner)
                || ['if', 'elseif', 'else', 'unless', 'while', 'each', 'for', 'getvar', 'getglobalvar', 'incvar', 'decvar'].includes(command)) {
                result += protect(macro);
            } else {
                // Preserve command and variable key, not a comment or prose value.
                const head = inner.match(/^\s*\/\/\s*/)
                    || inner.match(/^\s*(?:setvar|setglobalvar|addvar)\s*::\s*[^:{}\s]+\s*::\s*/i)
                    || inner.match(/^\s*[\w.-]+\s*::\s*/)
                    || inner.match(/^\s*[\w.-]+[\t ]+/);
                if (head) {
                    result += protect('{{' + head[0]);
                    result += scan(inner.slice(head[0].length)).replace(/::/g, protect);
                } else {
                    result += protect('{{') + scan(inner);
                }
                result += protect('}}');
            }
            cursor = end;
        }
        return result;
    }
    const text = scan(source);
    const tokens = value => value.match(pattern()) || [];
    function validate(translated, original = text) {
        if (typeof translated !== 'string') throw failure('번역 응답이 텍스트가 아닙니다.');
        const expected = tokens(original);
        const actual = tokens(translated);
        if (expected.length !== actual.length || expected.some((token, i) => token !== actual[i])
            || /__PPT_TOKEN_/i.test(translated.replace(pattern(), ''))) {
            throw failure('번역의 매크로·태그·줄바꿈 보호 표시가 누락되거나 손상되었습니다.', 'TOKEN_DAMAGE');
        }
    }
    return {
        text, pattern, validate,
        prose: value => value.replace(pattern(), ' '),
        value: token => values[Number(token.slice(prefix.length, -2))],
        restore(translated) {
            validate(translated);
            return translated.replace(pattern(), token => values[Number(token.slice(prefix.length, -2))]);
        },
    };
}

const scripts = {
    ko: /[\p{Script=Hangul}]/u,
    ja: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
    'zh-CN': /[\p{Script=Han}]/u,
    'zh-TW': /[\p{Script=Han}]/u,
    en: /[A-Za-z]/,
};

// Conservative guard, not a claim of semantic translation quality. Ignore short
// names/identifiers; reject copied sentences even inside an otherwise translated block.
export function assertCoverage(source, translated, language) {
    if (/\p{L}/u.test(source) && !/\p{L}/u.test(translated)) throw failure('번역 본문이 비어 있습니다.', 'UNTRANSLATED');
    const targetScript = scripts[language];
    if (!targetScript) return;
    const normalized = value => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
    const output = normalized(translated);
    const runs = source.match(/[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}][\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\s]{11,}/gu) || [];
    const wordWindows = value => {
        const windows = [];
        for (const run of value.match(/[A-Za-z]+(?:[\s,;:'’"()–—-]+[A-Za-z]+){5,}/g) || []) {
            const words = run.toLowerCase().match(/[a-z]+/g);
            for (let i = 0; i <= words.length - 6; i += 1) windows.push(words.slice(i, i + 6).join(' '));
        }
        return windows;
    };
    const outputWindows = new Set(wordWindows(translated));
    if (runs.some(run => !targetScript.test(run) && output.includes(normalized(run)))
        || (language !== 'en' && wordWindows(source).some(window => outputWindows.has(window)))) {
        throw failure('번역되지 않은 원문 문장이 남아 있습니다.', 'UNTRANSLATED');
    }
    const sourceWords = source.match(/[A-Za-z]+/g) || [];
    const foreignProse = language === 'en'
        ? /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{4}/u.test(source)
        : sourceWords.length >= 4;
    if (foreignProse && !targetScript.test(source) && !targetScript.test(translated)) {
        throw failure('요청한 언어로 번역되지 않은 문장이 있습니다.', 'UNTRANSLATED');
    }
}

// Bound requests without ever splitting a transport token or UTF-16 surrogate.
function splitLong(text, protectedValue, limit = 1800) {
    const output = [];
    while (text.length > limit) {
        let cut = text.lastIndexOf(' ', limit);
        if (cut < limit / 2) cut = limit;
        for (const match of text.matchAll(protectedValue.pattern())) {
            if (match.index < cut && match.index + match[0].length > cut) cut = match.index || match[0].length;
        }
        if (/[\uD800-\uDBFF]/.test(text[cut - 1])) cut -= 1;
        output.push(text.slice(0, cut));
        text = text.slice(cut);
    }
    if (text) output.push(text);
    return output;
}

export async function translateGoogle(source, language, request, signal) {
    const protectedValue = protectTokens(source);
    const cache = new Map();
    const tokenSource = protectedValue.pattern().source;
    // Newlines remain local. Macro-only lines and headings never reach Google.
    const lines = [];
    let cursor = 0;
    for (const match of protectedValue.text.matchAll(protectedValue.pattern())) {
        if (!/[\r\n]/.test(protectedValue.value(match[0]))) continue;
        lines.push({ text: protectedValue.text.slice(cursor, match.index), separator: match[0] });
        cursor = match.index + match[0].length;
    }
    lines.push({ text: protectedValue.text.slice(cursor), separator: '' });

    async function translateUnit(unit, retry = true) {
        checkAbort(signal);
        // Keep exact whitespace and syntax at segment edges, including title prefixes.
        const leading = unit.match(new RegExp(`^(?:\\s|${tokenSource})*`))[0];
        const rest = unit.slice(leading.length);
        const trailing = rest.match(new RegExp(`(?:\\s|${tokenSource})*$`))[0];
        const body = rest.slice(0, rest.length - trailing.length);
        if (!/\p{L}/u.test(protectedValue.prose(body))) return unit;
        if (cache.has(body)) return leading + cache.get(body) + trailing;
        try {
            const response = await request(body, language, signal);
            checkAbort(signal);
            if (typeof response !== 'string') throw failure('Google 번역 응답이 텍스트가 아닙니다.');
            const translated = response.trim();
            protectedValue.validate(translated, body);
            if (/[\r\n]/.test(translated)) throw failure('Google 번역이 문단 구조를 변경했습니다.', 'TOKEN_DAMAGE');
            assertCoverage(protectedValue.prose(body), protectedValue.prose(translated), language);
            cache.set(body, translated);
            return leading + translated + trailing;
        } catch (error) {
            checkAbort(signal);
            if (!retry || !['TOKEN_DAMAGE', 'UNTRANSLATED'].includes(error.code)) throw error;
            // One bounded recovery pass: take tokens out of the request entirely,
            // and retry natural-language sentences. Never silently accept bad output.
            const pieces = body.split(new RegExp(`(${tokenSource}|(?<=[.!?。！？])\\s+)`, 'g'));
            const output = [];
            for (const piece of pieces) {
                if (!piece) continue;
                if (new RegExp(`^${tokenSource}$`).test(piece) || !piece.trim()) output.push(piece);
                else output.push(await translateUnit(piece, false));
            }
            const translated = output.join('');
            protectedValue.validate(translated, body);
            assertCoverage(protectedValue.prose(body), protectedValue.prose(translated), language);
            cache.set(body, translated);
            return leading + translated + trailing;
        }
    }

    let result = '';
    for (const line of lines) {
        for (const chunk of splitLong(line.text, protectedValue)) result += await translateUnit(chunk);
        result += line.separator;
    }
    checkAbort(signal);
    return protectedValue.restore(result);
}
