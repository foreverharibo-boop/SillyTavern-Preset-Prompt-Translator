import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const code = (await readFile(new URL('../index.js', import.meta.url), 'utf8'))
    .replace("import { extractMessageFromData } from '../../../../script.js';", 'const extractMessageFromData = data => data.choices?.[0]?.message?.content;')
    .replace("'./translation-core.mjs'", JSON.stringify(new URL('../translation-core.mjs', import.meta.url).href));
let serial = 0;
async function setup() {
    const module = await import('data:text/javascript;base64,' + Buffer.from(code + `
export { translatePrompt, translateText };
export function setupForTest(ctx, config) { context = ctx; settings = config; }
export function cachedForTest() { return storeCache; }
//# sourceURL=ppt-under-test-${serial++}.mjs
`).toString('base64'));
    const state = { preset: 'A', writes: [], saved: { version: 1, items: { test: { translation: '이전 번역' } } } };
    const config = { targetLanguage: 'ko', connectionProfileId: 'profile', vertexAuthMode: 'inherit' };
    const ctx = {
        getPresetManager: () => ({ getSelectedPresetName: () => state.preset }),
        getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-csrf' }),
        ConnectionManagerRequestService: {
            getSupportedProfiles: () => [{ id: 'profile', api: 'openai', model: 'test-model' }],
        },
        CONNECT_API_MAP: { openai: { selected: 'openai' } },
    };
    globalThis.SillyTavern = { libs: { localforage: {
        getItem: async () => structuredClone(state.saved),
        setItem: async (key, value) => { state.writes.push({ key, value: structuredClone(value) }); },
    } } };
    module.setupForTest(ctx, config);
    return { module, state, config, ctx };
}
const prompt = { identifier: 'test', content: 'Preserve the full emotional intensity in this scene.' };
const response = text => ({ ok: true, text: async () => text });

test('Google uses the existing server route and preserves the saved record on bad output', async () => {
    const { module, state } = await setup();
    globalThis.fetch = async (url, options) => {
        assert.equal(url, '/api/translate/google');
        assert.equal(options.headers['X-CSRF-Token'], 'test-csrf');
        const body = JSON.parse(options.body);
        assert.equal(body.lang, 'ko');
        return response(body.text);
    };
    await assert.rejects(module.translatePrompt(prompt, 'google', undefined, { quiet: true }), /번역되지/);
    assert.equal(state.writes.length, 0);
    assert.equal(state.saved.items.test.translation, '이전 번역');
});

test('request language and saved metadata use one snapshot even if settings change mid-job', async () => {
    const { module, state, config } = await setup();
    const languages = [];
    globalThis.fetch = async (url, options) => {
        languages.push(JSON.parse(options.body).lang);
        config.targetLanguage = 'en';
        return response('정상 번역문입니다.');
    };
    await module.translatePrompt({ ...prompt, content: prompt.content + '\nAnother scene follows these emotional changes.' }, 'google', undefined, { quiet: true });
    assert.deepEqual(languages, ['ko', 'ko']);
    assert.equal(state.writes[0].value.items.test.targetLanguage, 'ko');
});

test('preset switch while reading storage cannot save into the other preset', async () => {
    const { module, state } = await setup();
    globalThis.fetch = async () => response('정상 번역문입니다.');
    globalThis.SillyTavern.libs.localforage.getItem = async () => { state.preset = 'B'; return structuredClone(state.saved); };
    await assert.rejects(module.translatePrompt(prompt, 'google', undefined, { quiet: true }), { name: 'AbortError' });
    assert.equal(state.writes.length, 0);
    assert.equal(module.cachedForTest(), null);
});

test('cancellation during storage read does not overwrite the previous translation', async () => {
    const { module, state } = await setup();
    const controller = new AbortController();
    globalThis.fetch = async () => response('정상 번역문입니다.');
    globalThis.SillyTavern.libs.localforage.getItem = async () => { controller.abort(); return structuredClone(state.saved); };
    await assert.rejects(module.translatePrompt(prompt, 'google', controller.signal, { quiet: true }), { name: 'AbortError' });
    assert.equal(state.writes.length, 0);
    assert.equal(module.cachedForTest().items.test.translation, '이전 번역');
});

test('failed persistence leaves the previous cached translation intact', async t => {
    t.mock.method(console, 'warn', () => {});
    const { module } = await setup();
    globalThis.fetch = async () => response('정상 번역문입니다.');
    globalThis.SillyTavern.libs.localforage.setItem = async () => { throw new Error('storage quota'); };
    await assert.rejects(module.translatePrompt(prompt, 'google', undefined, { quiet: true }), /storage quota/);
    assert.equal(module.cachedForTest().items.test.translation, '이전 번역');
});

test('profile translation preserves macros and formatting and rejects copied English', async () => {
    const { module, state, ctx } = await setup();
    const source = '{{if {{.weave_mode == full}} }}\n## EMOTIONAL_CONTINUITY\n' + prompt.content + '\n{{/if}}';
    ctx.ConnectionManagerRequestService.sendRequest = async (id, messages, tokens, options) => {
        assert.equal(options.includePreset, false);
        assert.equal(options.stream, false);
        assert.equal(id, 'profile');
        return { choices: [{ finish_reason: 'stop', message: { content: messages[1].content + '\n__PPT_TRANSLATION_COMPLETE__' } }] };
    };
    await assert.rejects(module.translatePrompt({ ...prompt, content: source }, 'profile', undefined, { quiet: true }), /번역되지/);
    assert.equal(state.writes.length, 0);
    ctx.ConnectionManagerRequestService.sendRequest = async (id, messages) => ({ choices: [{ finish_reason: 'stop', message: {
        content: messages[1].content.replace(prompt.content, '정상 번역문입니다.') + '\n__PPT_TRANSLATION_COMPLETE__',
    } }] });
    const output = await module.translatePrompt({ ...prompt, content: source }, 'profile', undefined, { quiet: true });
    assert.equal(output, source.replace(prompt.content, '정상 번역문입니다.'));
    assert.equal(state.writes.length, 1);
});

test('profile missing completion markers, token loss and length termination never save', async () => {
    const { module, state, ctx } = await setup();
    for (const [reason, text] of [['stop', '정상 번역문입니다.'], ['length', '__PPT_TRANSLATION_COMPLETE__'], ['stop', '정상 번역문입니다.\n__PPT_TRANSLATION_COMPLETE__']]) {
        ctx.ConnectionManagerRequestService.sendRequest = async () => ({ choices: [{ finish_reason: reason, message: { content: text } }] });
        await assert.rejects(module.translatePrompt({ ...prompt, content: prompt.content + ' {{char}}' }, 'profile', undefined, { quiet: true }));
    }
    assert.equal(state.writes.length, 0);
});
