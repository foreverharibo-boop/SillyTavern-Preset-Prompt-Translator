import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { protectTokens, translateGoogle, assertCoverage } from '../translation-core.mjs';

const fixture = await readFile(new URL('./emotional-continuity.txt', import.meta.url), 'utf8');
const markerPattern = /__PPT_TOKEN_\d+_\d+__/g;
const koreanResponse = text => text.split(/(__PPT_TOKEN_\d+_\d+__)/).map(part =>
    /^__PPT_TOKEN_/.test(part) || !part.trim() ? part : '번역된 문장입니다.').join('');

test('synthetic prompt round-trips nested conditions, variables and all layout exactly', () => {
    const p = protectTokens(fixture);
    assert.equal(p.restore(p.text), fixture);
    assert.ok(!p.text.includes('weave_mode'));
    assert.ok(!p.text.includes('USER_CONTROL'));
    assert.ok(!p.text.includes('PACING'));
    assert.ok(p.text.includes('NEVER leave'));
    assert.ok(p.text.includes('실험실의 온도'));
});

test('all three branches reach Google; headings, conditions and blank lines stay local', async () => {
    const sent = [];
    const result = await translateGoogle(fixture, 'ko', async text => { sent.push(text); return koreanResponse(text); });
    assert.ok(sent.some(text => text.includes('NEVER leave a sample tray')));
    assert.ok(sent.some(text => text.includes('Do not stack glass')));
    assert.ok(sent.some(text => text.includes('Place the completed notebook')));
    assert.ok(sent.every(text => !text.includes('{{') && !text.includes('\n')));
    assert.deepEqual(result.match(/\r\n|\r|\n/g), fixture.match(/\r\n|\r|\n/g));
    assert.deepEqual(result.split('\n').map(line => line === ''), fixture.split('\n').map(line => line === ''));
    assert.match(result, /## SAMPLE_HANDOFF\n\n/);
    assert.match(result, /\{\{if \{\{\.weave_mode == lite\}\} \}\}/);
    assert.match(result, /\{\{if \{\{\.weave_mode == full\}\} \}\}/);
    assert.match(result, /\{\{if \{\{\.weave_sr == off\}\} \}\}/);
    assert.equal(result.includes('__PPT_TOKEN_'), false);
    assert.equal(result.includes('USER_Control'), false);
});

test('comment and variable prose is translated without translating variable keys', async () => {
    const source = '{{// Explain the emotion in this scene.}}{{setvar::scene_note::Keep emotional continuity in the next scene.}}{{getvar::scene_note}}';
    const result = await translateGoogle(source, 'ko', koreanResponse);
    assert.match(result, /^\{\{\/\/ /);
    assert.match(result, /\{\{setvar::scene_note::/);
    assert.ok(result.endsWith('{{getvar::scene_note}}'));
    assert.ok(!result.includes('Explain the emotion'));
    assert.ok(!result.includes('Keep emotional continuity'));
});

test('nested macros, tags, placeholders and preexisting marker examples round-trip', () => {
    const source = '{{setvar::이름::Hello {{char}} :: world}}\r\n<div data-user="{{user}}">Read this text.</div> ${value} {0} %NAME% @name __PPT_TOKEN_0_0__';
    const p = protectTokens(source);
    assert.equal(p.restore(p.text), source);
    assert.match(p.text, /__PPT_TOKEN_1_/);
    assert.ok(p.text.includes('Hello'));
    assert.ok(p.text.includes('world'));
    assert.ok(!p.text.includes('data-user'));
});

test('tags containing macros or quoted greater-than signs stay exact during translation', async () => {
    const source = '<div title="a > b" data-user="{{user}}">Preserve the full emotional intensity.</div>';
    const result = await translateGoogle(source, 'ko', koreanResponse);
    assert.equal(result, '<div title="a > b" data-user="{{user}}">번역된 문장입니다.</div>');
});

test('copied English tails and other-script paragraphs are caught in partially translated output', () => {
    assert.throws(() => assertCoverage('Always preserve emotional intensity including the consequences of earlier choices.', '항상 emotional intensity including the consequences of earlier choices.', 'ko'));
    assert.throws(() => assertCoverage('이 문장은 반드시 영어로 번역되어야 하는 긴 설명입니다.', '이 문장은 반드시 영어로 번역되어야 하는 긴 설명입니다.', 'en'));
});

test('missing, duplicate, reordered, invented and malformed markers fail closed', () => {
    const p = protectTokens('Hello {{char}} and {{user}}.\nNext line.');
    const ids = p.text.match(p.pattern());
    for (const text of [p.text.replace(ids[0], ''), p.text + ids[0],
        p.text.replace(ids[0], 'SWAP').replace(ids[1], ids[0]).replace('SWAP', ids[1]),
        p.text + '__PPT_TOKEN_0_999999__', p.text.replace(ids[0], '__PPT_TOKEN_0_broken__')]) {
        assert.throws(() => p.restore(text), /보호 표시/);
    }
});

test('Google marker damage recovers once with tokens kept outside the request', async () => {
    let calls = 0;
    const result = await translateGoogle('The character greets {{user}} and remembers their shared past.', 'ko', text => {
        calls += 1;
        return /__PPT_TOKEN_/.test(text) ? '번역문 __PPT_TOKEN_0_broken__' : '정상 번역문';
    });
    assert.equal(result, '정상 번역문 {{user}} 정상 번역문');
    assert.equal(calls, 3);
});

test('empty, identity and partial identity translations are rejected, including mixed-language output', async () => {
    const source = 'Preserve the full emotional intensity in this scene. New events should follow earlier choices.';
    for (const response of ['', source, '첫 문장 번역. New events should follow earlier choices.']) {
        assert.throws(() => assertCoverage(source, response, 'ko'));
    }
    let calls = 0;
    await assert.rejects(translateGoogle(source, 'ko', text => { calls += 1; return text; }), /번역되지/);
    assert.equal(calls, 2);
});

test('an untranslated paragraph recovers through a bounded sentence retry', async () => {
    const source = 'Preserve the full emotional intensity in this scene. New events should follow earlier choices.';
    let calls = 0;
    const result = await translateGoogle(source, 'ko', text => { calls += 1; return text === source ? text : '정상 번역문.'; });
    assert.equal(result, '정상 번역문. 정상 번역문.');
    assert.equal(calls, 3);
});

test('already-target prose, short names, acronyms and syntax-only prompts are allowed', async () => {
    assert.doesNotThrow(() => assertCoverage('이미 한국어인 문장이야.', '이미 한국어인 문장이야.', 'ko'));
    assert.doesNotThrow(() => assertCoverage('NPC', 'NPC', 'ko'));
    assert.doesNotThrow(() => assertCoverage('New York', 'New York', 'ko'));
    for (const language of ['en', 'ja', 'zh-CN', 'zh-TW']) {
        const source = { en: 'Keep the original English text.', ja: '日本語の文章です。', 'zh-CN': '已经是中文的句子。', 'zh-TW': '已經是中文的句子。' }[language];
        assert.doesNotThrow(() => assertCoverage(source, source, language));
    }
    const syntax = '{{if {{.weave_mode == full}} }}\n## USER_CONTROL\n{{/if}}{{trim}}';
    assert.equal(await translateGoogle(syntax, 'ko', () => assert.fail('syntax must stay local')), syntax);
});

test('whitespace, CRLF, indentation, markdown headings and lists survive Google trimming', async () => {
    const source = '  ### Emotional Scale\r\n\r\n\t- Keep emotional intensity grounded.  \r\n1. Follow USER_CONTROL and PACING.\r\n';
    const result = await translateGoogle(source, 'ko', koreanResponse);
    assert.ok(result.startsWith('  ### '));
    assert.ok(result.includes('\r\n\r\n\t- '));
    assert.ok(result.includes('  \r\n1. '));
    assert.ok(result.endsWith('\r\n'));
    assert.ok(result.includes('USER_CONTROL'));
    assert.ok(result.includes('PACING'));
});

test('long paragraphs never split a marker, lose join whitespace, or exceed the bound', async () => {
    const source = ('Please remember {{user}} and keep events grounded. ').repeat(120);
    const sent = [];
    const result = await translateGoogle(source, 'en', text => { sent.push(text); return text; });
    assert.equal(result, source);
    assert.ok(sent.every(text => text.length <= 1800));
    for (const text of sent) assert.equal(text.replace(markerPattern, '').includes('__PPT_TOKEN_'), false);
});

test('same text is cached only inside one translation job', async () => {
    let calls = 0;
    const request = () => { calls += 1; return '정상 번역문'; };
    const source = 'Preserve the full emotional intensity.\n\nPreserve the full emotional intensity.';
    await translateGoogle(source, 'ko', request);
    assert.equal(calls, 1);
    await translateGoogle(source, 'ko', request);
    assert.equal(calls, 2);
});

test('abort before a request or after a late response cannot finish or retry', async () => {
    const before = new AbortController(); before.abort();
    await assert.rejects(translateGoogle('Translate this sentence now.', 'ko', () => assert.fail(), before.signal), { name: 'AbortError' });
    const during = new AbortController();
    let calls = 0;
    await assert.rejects(translateGoogle('Translate this sentence now.', 'ko', () => {
        calls += 1; during.abort(); return '정상 번역문';
    }, during.signal), { name: 'AbortError' });
    assert.equal(calls, 1);
});

test('HTTP/network errors are not retried as translation quality failures', async () => {
    let calls = 0;
    await assert.rejects(translateGoogle('Translate this sentence now.', 'ko', () => { calls += 1; throw new Error('HTTP 429'); }), /429/);
    assert.equal(calls, 1);
});
