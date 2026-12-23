const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

// Run the extension modules with an in-memory Tavern context and HTTP transport.
async function loadExtension({ respond } = {}) {
    const requests = [];
    const tavern = { extensionSettings: {}, saveSettingsDebounced() {}, getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) };
    const context = vm.createContext({
        console, URL, Blob, FormData, AbortController, setTimeout, clearTimeout,
        structuredClone, atob, btoa,
        window: { location: { origin: 'https://tavern.test' } },
        SillyTavern: { getContext: () => tavern },
        fetch: async (url, init = {}) => {
            requests.push({ url, ...init });
            if (respond) return respond(url, init);
            if (init.method === 'POST') {
                return Response.json({ data_url: 'data:image/png;base64,AA==', data: [{ b64_json: 'AA==' }] });
            }
            return new Response(new Uint8Array([0]), { headers: { 'Content-Type': 'image/png' } });
        },
        FileReader: class {
            async readAsDataURL(blob) {
                this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`;
                this.onloadend();
            }
        },
    });
    const modules = new Map();
    function moduleFor(filename) {
        if (modules.has(filename)) return modules.get(filename);
        const module = filename.endsWith(`${path.sep}src${path.sep}i18n.js`)
            ? new vm.SyntheticModule(['t', 'translate'], function () {
                this.setExport('t', (parts, ...values) => String.raw({ raw: parts }, ...values));
                this.setExport('translate', (value) => value);
            }, { context, identifier: filename })
            : new vm.SourceTextModule(readFileSync(filename, 'utf8'), { context, identifier: filename });
        modules.set(filename, module);
        return module;
    }
    const sourceDir = path.resolve(__dirname, '../src');
    const providers = moduleFor(path.join(sourceDir, 'providers.js'));
    await providers.link((specifier, parent) => moduleFor(path.resolve(path.dirname(parent.identifier), specifier)));
    await providers.evaluate();
    const settingsModule = moduleFor(path.join(sourceDir, 'settings.js')).namespace;
    const settings = settingsModule.getSettings();
    Object.assign(settings, { apiType: 'naistera', endpoint: 'https://example.test', apiKey: 'test', naisteraModel: 'image-model', novelaiNeverSpendAnlas: false });
    return {
        tavern, requests, settings, settingsModule, providers: providers.namespace,
        parser: moduleFor(path.join(sourceDir, 'parser.js')).namespace,
        references: moduleFor(path.join(sourceDir, 'references.js')).namespace,
        utils: moduleFor(path.join(sourceDir, 'utils.js')).namespace,
    };
}

function setReferences(settings, refs) {
    settings.lorebooks = [{ id: 'book', name: 'Book', enabled: true, refs }];
}

test('media paths encode filenames and round-trip through URL decoding', async () => {
    const { utils } = await loadExtension();
    for (const raw of [
        '/user/images/Nora Ashford #1/image 01.png',
        '/user/images/Демьян & friends/iig_100%.png',
        '/user/images/Literal %20/iig_%23.png',
        '/user/images/Aria/iig_what?x=1&y=2.png',
    ]) {
        const encoded = utils.encodeLocalMediaPath(raw);
        const parsed = new URL(encoded, 'https://example.test');
        assert.equal(parsed.search, '');
        assert.equal(parsed.hash, '');
        assert.equal(decodeURIComponent(parsed.pathname), raw);
        assert.equal(utils.normalizeStoredImagePath(encoded), encoded);
    }
    assert.equal(utils.encodeLocalMediaPath('/user/images/Nora Ashford #1/image 01.png'),
        '/user/images/Nora%20Ashford%20%231/image%2001.png');
    assert.equal(utils.encodeLocalMediaPath('user/images/Literal %20/iig_%23.png'),
        '/user/images/Literal%20%2520/iig_%2523.png');
    assert.throws(() => utils.encodeLocalMediaPath(undefined), /No path/);
});

test('stored URLs preserve query parameters, fragments and existing escapes', async () => {
    const { utils } = await loadExtension();
    for (const url of [
        '/thumbnail?type=avatar&file=Nora%20Ashford%20%231.png',
        'https://example.test/a%20b.png?signature=a%2Fb%3D#preview',
        '//example.test/a%20b.png?size=80',
        'data:image/png;base64,AA==',
    ]) assert.equal(utils.normalizeStoredImagePath(url), url);
});

test('image uploads return encoded URLs for prompt tags and references', async () => {
    const { utils, requests } = await loadExtension({
        respond: () => Response.json({ path: '/user/images/Nora #1 100%/iig_01.png' }),
    });
    const stored = await utils.saveImageToFile('data:image/png;base64,AA==');
    assert.equal(stored, '/user/images/Nora%20%231%20100%25/iig_01.png');
    assert.equal(utils.normalizeStoredImagePath(stored), stored);
    assert.equal(requests[0].url, '/api/images/upload');
});

test('gallery uses the server-sanitized folder and encodes raw filenames', async () => {
    const { utils, requests } = await loadExtension({
        respond: (url) => url === '/api/files/sanitize-filename'
            ? Response.json({ fileName: 'NoraAshford #1 %20' })
            : Response.json(['iig_image #1 %.png', 'unrelated.png']),
    });
    const paths = await utils.listCharacterGenerationPaths('Nora/Ashford?: #1 %20');
    assert.equal(JSON.parse(requests[0].body).fileName, 'Nora/Ashford?: #1 %20');
    assert.equal(JSON.parse(requests[1].body).folder, 'NoraAshford #1 %20');
    assert.deepEqual(Array.from(paths), ['/user/images/NoraAshford%20%231%20%2520/iig_image%20%231%20%25.png']);
});

test('gallery stops when the server cannot resolve its folder', async () => {
    const { utils, requests } = await loadExtension({ respond: () => new Response('Unavailable', { status: 503 }) });
    await assert.rejects(utils.listCharacterGenerationPaths('Nora'), /Unavailable/);
    assert.equal(requests.length, 1);
});

test('literal names, aliases, Unicode and word boundaries', async () => {
    const { parser } = await loadExtension();
    for (const [prompt, name, expected] of [
        ['LENORE, standing by a desk', 'Lenore', true],
        ['A portrait of Демьян.', 'Демьян', true],
        ['Aria draws', 'Lenore, Aria', true],
        ['Mary   Jane smiles', 'Mary Jane', true],
        ['Ｌｅｎｏｒｅ smiles', 'Lenore', true],
        ['Ariadne smiles', 'Aria', false],
        ['An unrelated scene', 'Lenore', false],
    ]) {
        assert.equal(Boolean(parser.findPrimaryKeyMatch(prompt, name, false)), expected, `${prompt} / ${name}`);
    }
});

test('enabled books, secondary conditions, regex, priority and always mode', async () => {
    const { settings, parser } = await loadExtension();
    settings.additionalReferencesMode = 'power';
    const ref = { name: 'Lenore', imagePath: '/ref.png' };
    setReferences(settings, [
        { ...ref, id: 'match', secondaryKeys: 'desk, candle' },
        { ...ref, id: 'disabled', name: 'desk', enabled: false },
        { ...ref, id: 'secondary-miss', name: 'candle', secondaryKeys: 'night' },
        { ...ref, id: 'regex', name: '/lenore/i', useRegex: true, priority: 10 },
        { ...ref, id: 'always', name: 'Background', matchMode: 'always' },
    ]);
    settings.lorebooks.push({ id: 'off', enabled: false, refs: [{ ...ref, id: 'off' }] });
    const matched = parser.getMatchedAdditionalReferences('Lenore at a desk with a candle');
    assert.deepEqual(Array.from(matched, (ref) => ref.id), ['regex', 'match', 'always']);
});

test('simple mode sends Daniel by alias despite stored power-mode conditions', async () => {
    const { settings, parser, providers, requests, references: referenceModule } = await loadExtension();
    setReferences(settings, [{
        id: 'daniel', name: 'Daniel Mercer, Daniel, Dan', imagePath: '/daniel.png',
        description: 'Dark blond hair', enabled: true, useRegex: true,
        secondaryKeys: 'night, outdoors', priority: 50,
    }, { id: 'off', name: 'Daniel', description: 'disabled description', enabled: false }]);
    settings.lorebooks[0].enabled = false;
    const prompt = 'Attractively well-built and handsome Daniel in a dark denim jacket, slouching back into the booth corner, looking away toward the noisy bar.';
    const matchedAdditionalRefs = parser.getMatchedAdditionalReferences(prompt);
    assert.equal(matchedAdditionalRefs.length, 1);
    assert.equal(matchedAdditionalRefs[0]._matchReason.detail, 'daniel');
    assert.match(referenceModule.renderIigBookMacro(settings), /Daniel Mercer/);
    const provider = new providers.NaisteraProvider();
    provider.modelCatalog.set('image-model', { references: true });
    const references = await provider.collectReferences({ matchedAdditionalRefs });
    await provider.generate({ prompt, references, options: { matchedAdditionalRefs, characterDescriptionPromptBlock: '' } });
    const body = JSON.parse(requests.find((request) => request.method === 'POST').body);
    assert.equal(body.reference_objects.length, 1);
    assert.match(body.prompt, /Dark blond hair/);
    assert.doesNotMatch(body.prompt, /disabled description/);
    settings.additionalReferencesMode = 'power';
    assert.equal(parser.getMatchedAdditionalReferences(prompt).length, 0);
    assert.equal(referenceModule.renderIigBookMacro(settings), '');
    settings.lorebooks[0].enabled = true;
    assert.equal(parser.getMatchedAdditionalReferences(prompt).length, 0);
    const ref = settings.lorebooks[0].refs[0];
    ref.useRegex = false;
    ref.secondaryKeys = '';
    assert.equal(parser.getMatchedAdditionalReferences(prompt).length, 1);
});

test('simple mode uses library order; power mode uses priority', async () => {
    const { settings, parser } = await loadExtension();
    setReferences(settings, [
        { id: 'first', name: 'Daniel', description: 'dark blond hair', priority: 0 },
        { id: 'second', name: 'Daniel', description: 'denim jacket', priority: 100 },
    ]);
    assert.deepEqual(Array.from(parser.getMatchedAdditionalReferences('Daniel'), (ref) => ref.id), ['first', 'second']);
    settings.additionalReferencesMode = 'power';
    assert.deepEqual(Array.from(parser.getMatchedAdditionalReferences('Daniel'), (ref) => ref.id), ['second', 'first']);
});

test('description-only references reach the final prompt', async () => {
    const { settings, parser } = await loadExtension();
    setReferences(settings, [
        { id: 'text', name: 'Lenore', description: 'silver ring' },
        { id: 'outfit', name: 'Lenore', description: 'linen shirt' },
        { id: 'duplicate', name: 'Lenore', description: 'silver ring' },
        { id: 'empty', name: 'Lenore' },
    ]);
    const matched = parser.getMatchedAdditionalReferences('Lenore at a desk');
    assert.deepEqual(Array.from(matched, (ref) => ref.id), ['text', 'outfit']);
    assert.match(parser.buildFinalGenerationPrompt('Lenore at a desk', '', matched, settings), /Lenore: silver ring/);
    settings.sendRefDescriptions = false;
    assert.equal(parser.buildFinalGenerationPrompt('Lenore at a desk', '', matched, settings), 'Lenore at a desk');
});

test('switching Naistera to NovelAI keeps descriptions without image attachments', async () => {
    const { settings, providers, requests } = await loadExtension();
    const provider = new providers.NaisteraProvider();
    provider.modelCatalog.set('image-model', { references: true });
    provider.modelCatalog.set('novelai-v5', { references: false, negativePrompt: true });
    const matchedAdditionalRefs = [
        { name: 'Lenore', imagePath: '/lenore.png', description: 'image-bound outfit' },
        { name: 'Lenore', description: 'text-only silver ring' },
        { name: 'empty-description image', imagePath: '/empty.png', description: ' ' },
    ];
    const generate = () => provider.generate({ prompt: 'Lenore', options: { matchedAdditionalRefs, characterDescriptionPromptBlock: '' } });
    await generate();
    assert.match(JSON.parse(requests.at(-1).body).prompt, /image-bound outfit/);
    settings.naisteraModel = 'novelai-v5';
    await generate();
    const body = JSON.parse(requests.at(-1).body);
    assert.match(body.prompt, /image-bound outfit/);
    assert.match(body.prompt, /text-only silver ring/);
    assert.doesNotMatch(body.prompt, /empty-description image/);
    assert.equal(matchedAdditionalRefs[0].imagePath, '/lenore.png');
    assert.equal(body.reference_objects, undefined);
    settings.naisteraModel = 'image-model';
    await generate();
    assert.match(JSON.parse(requests.at(-1).body).prompt, /image-bound outfit/);
});

test('negative library overrides fallback only for NovelAI; explicit request override wins', async () => {
    const { settings, settingsModule, providers, requests } = await loadExtension();
    const negative = settingsModule.createStyle('Anatomy', 'negativePrompts');
    settingsModule.updateStyle(negative.id, { value: 'bad anatomy' }, 'negativePrompts');
    settings.activeNegativePromptId = negative.id;
    settings.naisteraNegativePrompt = 'fallback';
    const style = settingsModule.createStyle('Painting');
    settingsModule.updateStyle(style.id, { value: 'oil painting' });
    settings.activeStyleId = style.id;
    assert.equal(settingsModule.getActiveStyle(settings).value, 'oil painting');
    const provider = new providers.NaisteraProvider();
    provider.modelCatalog.set('image-model', { references: true, negativePrompt: true });
    provider.modelCatalog.set('novelai-v5', { references: false, negativePrompt: true });
    const generate = (options = {}) => provider.generate({ prompt: 'scene', options: { characterDescriptionPromptBlock: '', ...options } });
    await generate();
    assert.equal(JSON.parse(requests.at(-1).body).negative_prompt, 'fallback');
    settings.naisteraModel = 'novelai-v5';
    await generate();
    assert.equal(JSON.parse(requests.at(-1).body).negative_prompt, 'bad anatomy');
    await generate({ negativePrompt: 'request override' });
    assert.equal(JSON.parse(requests.at(-1).body).negative_prompt, 'request override');
    settingsModule.removeStyle(negative.id, 'negativePrompts');
    await generate();
    assert.equal(JSON.parse(requests.at(-1).body).negative_prompt, 'fallback');
    assert.equal(settings.activeStyleId, style.id);
});

test('native NovelAI sends JSON, structured character captions and configurable parameters', async () => {
    const { settings, providers, requests } = await loadExtension({ respond: () => Response.json({ images: [{ image: 'AA==', seed: 42 }] }, { status: 201 }) });
    Object.assign(settings, {
        apiType: 'novelai', endpoint: '', model: 'nai-diffusion-4-5-full', novelaiNeverSpendAnlas: false,
        novelaiSteps: 28, novelaiCfgScale: 7, novelaiCfgRescale: 0.25,
        novelaiResolution: 'normal', novelaiAspectRatio: '2:3', novelaiSeed: 42,
        novelaiSampler: 'k_euler_ancestral', novelaiNoiseSchedule: 'karras', novelaiSkipCfgAboveSigma: 19,
        novelaiNegativePrompt: 'bad anatomy | bad hands', novelaiCharacterDescriptionsMode: 'none',
    });
    const provider = providers.resolveActiveProvider(settings);
    assert.ok(provider);
    assert.equal(provider.validate(settings).length, 0);
    assert.equal(provider.supportsReferences(settings), false);
    const result = await provider.generate({ prompt: 'bedroom | 1boy \\| 1girl', style: 'painting', options: { characterDescriptionPromptBlock: '' } });
    assert.equal(result, 'data:image/png;base64,AA==');
    const request = requests.at(-1);
    assert.equal(request.url, 'https://image.novelai.net/ai/generate-image');
    assert.equal(request.headers.Accept, 'application/json');
    assert.equal(request.headers.Authorization, 'Bearer test');
    const body = JSON.parse(request.body);
    assert.equal(body.action, 'generate');
    assert.equal(body.model, settings.model);
    assert.equal(body.input, 'painting\n\nbedroom');
    const p = body.parameters;
    assert.equal(p.steps, 28);
    assert.equal(p.scale, 7);
    assert.equal(p.cfg_rescale, 0.25);
    assert.equal(p.skip_cfg_above_sigma, 19);
    assert.equal(p.seed, 42);
    assert.equal(p.width, 832);
    assert.equal(p.height, 1216);
    assert.equal(p.n_samples, 1);
    assert.equal(p.v4_prompt.caption.base_caption, body.input);
    assert.deepEqual(Array.from(p.v4_prompt.caption.char_captions, c => c.char_caption), ['1boy', '1girl']);
    assert.equal(p.v4_negative_prompt.caption.base_caption, 'bad anatomy');
    assert.equal(p.v4_negative_prompt.caption.char_captions[0].char_caption, 'bad hands');
    assert.equal(p.v4_negative_prompt.caption.char_captions[1].char_caption, '');
    settings.rawEndpoint = true;
    settings.endpoint = 'https://example.test/custom';
    await provider.generate({ prompt: 'scene', options: { characterDescriptionPromptBlock: '' } });
    assert.equal(requests.at(-1).url, settings.endpoint);
});

test('native NovelAI rejects invalid inputs without HTTP requests', async () => {
    const { settings, providers, requests } = await loadExtension();
    Object.assign(settings, { apiType: 'novelai', endpoint: '', model: 'nai-diffusion-4-5-full', novelaiCharacterDescriptionsMode: 'none', novelaiNeverSpendAnlas: false });
    const provider = providers.resolveActiveProvider(settings);
    assert.ok(provider);
    for (const [key, value] of [
        ['novelaiResolution', 'invalid'], ['novelaiAspectRatio', 'invalid'], ['novelaiSteps', 0], ['novelaiSteps', 51],
        ['novelaiCfgScale', NaN], ['novelaiCfgRescale', 2], ['novelaiSeed', -2],
        ['novelaiSampler', 'invalid'], ['novelaiNoiseSchedule', 'invalid'], ['novelaiSkipCfgAboveSigma', -1],
    ]) {
        const saved = settings[key];
        settings[key] = value;
        assert.ok(provider.validate(settings).length > 0, key);
        await assert.rejects(provider.generate({ prompt: 'scene' }), undefined, key);
        settings[key] = saved;
    }
    await assert.rejects(provider.generate({ prompt: `scene${' | boy'.repeat(7)}` }), /character/i);
    assert.equal(requests.length, 0);
});

test('native NovelAI reports API errors and empty responses', async () => {
    for (const [response, pattern] of [
        [Response.json({ message: 'Invalid access token' }, { status: 401 }), /401.*Invalid access token/],
        [Response.json({ images: [] }), /image/i],
        [new Response('not JSON'), /JSON|response/i],
    ]) {
        const { settings, providers } = await loadExtension({ respond: () => response });
        Object.assign(settings, { apiType: 'novelai', endpoint: '', model: 'nai-diffusion-5-full', novelaiCharacterDescriptionsMode: 'none' });
        await assert.rejects(providers.resolveActiveProvider(settings).generate({ prompt: 'scene' }), pattern);
    }
});

test('Nano Banana 3 IDs do not inherit the original Nano Banana limits', async () => {
    const { providers, settings } = await loadExtension();
    for (const id of ['gemini-nano-banana-3', '[Vertex]nano-banana-3', 'Nano Banana 3', 'google/gemini-nano-banana-3']) {
        assert.ok(providers.isImageModel(id) && providers.isGeminiModel(id));
        assert.equal(providers.classifyGeminiModel(id), 'gemini-nano-banana-3');
        for (const apiType of ['gemini', 'openrouter']) {
            assert.equal(providers.getActiveProviderMaxReferences({ ...settings, apiType, model: id }), 14);
        }
    }
    assert.notEqual(providers.classifyGeminiModel('nano-banana-30'), 'gemini-nano-banana-3');
    assert.equal(providers.getGeminiCapabilities('nano-banana').maxReferences, 3);
    assert.equal(providers.getGeminiCapabilities('nano-banana').imageSizes, null);
    assert.equal(providers.getGeminiCapabilities('nano-banana-pro').maxReferences, 11);
    assert.equal(providers.getGeminiCapabilities('nano-banana-2').imageSizes.includes('8K'), false);
});

test('Gemini NB3 keeps both avatars and correct MIME types within 14 slots, then returns the final image', async () => {
    const { tavern, settings, requests, providers } = await loadExtension({ respond(url, init) {
        if (init.method === 'POST') return Response.json({ candidates: [{ content: { parts: [
            { thought: true, inlineData: { mimeType: 'image/png', data: 'AQ==' } },
            { inline_data: { mime_type: 'image/png', data: 'Ag==' } },
        ] } }] });
        const type = url.endsWith('.jpg') ? 'image/jpeg' : url.endsWith('.webp') ? 'image/webp' : 'image/png';
        return new Response(new Uint8Array([0]), { headers: { 'Content-Type': type } });
    } });
    Object.assign(tavern, { characterId: 0, characters: [{ name: 'Ethan', avatar: 'Ethan.webp' }] });
    Object.assign(settings, {
        apiType: 'gemini', endpoint: 'https://generativelanguage.googleapis.com', model: 'nano-banana-3',
        sendUserAvatar: true, sendCharAvatar: true, userAvatarFile: 'Zach.jpg', useActiveUserPersonaAvatar: false,
        imageSize: '8K', aspectRatio: '1:8',
    });
    const provider = new providers.GeminiProvider();
    const matchedAdditionalRefs = Array.from({ length: 16 }, (_, i) => ({ name: 'ref' + i, imagePath: '/ref' + i + '.png' }));
    const references = await provider.collectReferences({ matchedAdditionalRefs });
    assert.equal(references.length, 14);
    assert.equal(requests.length, 14);
    assert.equal(await provider.generate({ prompt: 'portrait', references }), 'data:image/png;base64,Ag==');
    const req = requests.at(-1);
    assert.equal(req.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent');
    assert.equal(req.headers['x-goog-api-key'], 'test');
    const body = JSON.parse(req.body);
    assert.deepEqual(body.generationConfig.imageConfig, { aspectRatio: '1:8', imageSize: '8K' });
    const images = body.contents[0].parts.filter(p => p.inlineData).map(p => p.inlineData);
    assert.equal(images.length, 14);
    assert.deepEqual(images.slice(0, 3).map(p => p.mimeType), ['image/jpeg', 'image/webp', 'image/png']);
    assert.ok(images.every(p => p.data === 'AA=='));
});

test('Gemini proxy keeps its NB3 ID, raw endpoint and request-only model override', async () => {
    const { settings, requests, providers } = await loadExtension({ respond(url, init) {
        if (url.includes('/v1beta/models?')) return Response.json({ models: [{ name: 'models/[Vertex]nano-banana-3' }] });
        if (init.method !== 'POST') return new Response(new Uint8Array([0]), { headers: { 'Content-Type': 'image/png' } });
        return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] } }] });
    } });
    Object.assign(settings, { apiType: 'gemini', model: 'nano-banana', sendCharAvatar: false, sendUserAvatar: false });
    const provider = new providers.GeminiProvider();
    const options = { model: '[Vertex]nano-banana-3', imageSize: '2K' };
    assert.deepEqual(Array.from(await provider.fetchModels()), [options.model]);
    const matchedAdditionalRefs = Array.from({ length: 5 }, (_, i) => ({ name: 'ref' + i, imagePath: '/ref' + i + '.png' }));
    const references = await provider.collectReferences({ providerOptions: options, matchedAdditionalRefs });
    await provider.generate({ prompt: 'portrait', references, options });
    const req = requests.at(-1);
    assert.equal(req.url, 'https://example.test/v1beta/models/%5BVertex%5Dnano-banana-3:generateContent');
    assert.equal(req.headers.Authorization, 'Bearer test');
    const body = JSON.parse(req.body);
    assert.equal(body.contents[0].parts.filter(p => p.inlineData).length, 5);
    assert.equal(body.generationConfig.imageConfig.imageSize, '2K');
    assert.equal(settings.model, 'nano-banana');
    settings.rawEndpoint = true;
    await provider.generate({ prompt: 'portrait', references: ['AA=='], options });
    assert.equal(requests.at(-1).url, settings.endpoint);
    assert.equal(JSON.parse(requests.at(-1).body).contents[0].parts.find(p => p.inlineData).inlineData.data, 'AA==');
});

test('OpenRouter NB3 uses multimodal content and rejects a saved Gemini-only 8K size', async () => {
    const { settings, requests, providers } = await loadExtension({ respond() {
        return Response.json({ choices: [{ message: { images: [{ image_url: { url: 'data:image/png;base64,AA==' } }] } }] });
    } });
    Object.assign(settings, {
        apiType: 'openrouter', endpoint: 'https://openrouter.ai/api/v1', model: 'gemini-nano-banana-3',
        imageSize: '8K', aspectRatio: '4:1',
    });
    const provider = new providers.OpenRouterProvider();
    const references = Array(16).fill('data:image/webp;base64,AA==');
    await provider.generate({ prompt: 'forest', references });
    const body = JSON.parse(requests.at(-1).body);
    assert.equal(body.model, 'google/gemini-nano-banana-3');
    assert.deepEqual(body.modalities, ['image', 'text']);
    assert.deepEqual(body.image_config, { aspect_ratio: '4:1', image_size: '1K' });
    const refs = body.messages[0].content.filter(p => p.type === 'image_url');
    assert.equal(refs.length, 14);
    assert.ok(refs.every(p => p.image_url.url === references[0]));
    await provider.generate({ prompt: 'forest', options: { imageSize: '4K' } });
    const noRefs = JSON.parse(requests.at(-1).body);
    assert.equal(noRefs.image_config.image_size, '4K');
    assert.equal(typeof noRefs.messages[0].content, 'string');
});

test('Naistera resolves NB3 by catalog ID and respects its references flag', async () => {
    const { settings, requests, providers, parser } = await loadExtension({ respond(url, init) {
        if (url.endsWith('/api/models')) return Response.json({ models: [{ id: 'nano-banana-3', name: 'Nano Banana 3', references: true }] });
        if (init.method === 'POST') return Response.json({ data_url: 'data:image/png;base64,AA==' });
        return new Response(new Uint8Array([0]), { headers: { 'Content-Type': 'image/png' } });
    } });
    settings.naisteraModel = 'gemini-nano-banana-3';
    const provider = new providers.NaisteraProvider();
    setReferences(settings, [{ name: 'Zach', imagePath: '/ref.png', description: 'braid' }]);
    const matchedAdditionalRefs = parser.getMatchedAdditionalReferences('Zach and a cat');
    const references = await provider.collectReferences({ matchedAdditionalRefs });
    await provider.generate({ prompt: 'Zach and a cat', references, options: { matchedAdditionalRefs, characterDescriptionPromptBlock: '' } });
    const body = JSON.parse(requests.at(-1).body);
    assert.equal(body.model, 'nano-banana-3');
    assert.equal(body.reference_objects[0].image, 'data:image/png;base64,AA==');
    assert.equal(body.reference_objects.length, 1);
    provider.modelCatalog.set('nano-banana-3', { references: false });
    assert.equal((await provider.collectReferences({ matchedAdditionalRefs })).length, 0);
});

test('NB3 keeps request-owned settings and never copies encoded references into persisted settings', async () => {
    const { tavern, settings, requests, providers } = await loadExtension({ respond(url, init) {
        if (init.method === 'POST') return Response.json({ candidates: [{ content: { parts: [
            { inlineData: { mimeType: 'image/png', data: 'AA==' } },
        ] } }] });
        return new Response(new Uint8Array(1024), { headers: { 'Content-Type': 'image/jpeg' } });
    } });
    const owned = structuredClone(settings);
    Object.assign(owned, {
        apiType: 'gemini', model: 'gemini-nano-banana-3', endpoint: 'https://request.test', apiKey: 'request-key',
        imageSize: '4K', sendCharAvatar: false, sendUserAvatar: false, imageContextEnabled: false,
    });
    Object.assign(settings, { apiType: 'openai', model: 'gpt-image-1', endpoint: 'https://changed.test', apiKey: 'changed-key' });
    const persistedBefore = JSON.stringify(tavern.extensionSettings);
    const provider = new providers.GeminiProvider();
    const matchedAdditionalRefs = Array.from({ length: 16 }, (_, i) => ({ name: 'ref' + i, imagePath: '/ref' + i + '.jpg' }));
    const references = await provider.collectReferences({ settings: owned, matchedAdditionalRefs });
    assert.equal(references.length, 14);
    await provider.generate({ prompt: 'portrait', references, settings: owned });
    const request = requests.at(-1), body = JSON.parse(request.body);
    assert.equal(request.url, 'https://request.test/v1beta/models/gemini-nano-banana-3:generateContent');
    assert.equal(request.headers.Authorization, 'Bearer request-key');
    assert.equal(body.generationConfig.imageConfig.imageSize, '4K');
    assert.ok(body.contents[0].parts.filter(p => p.inlineData).every(p => p.inlineData.mimeType === 'image/jpeg'));
    assert.equal(JSON.stringify(tavern.extensionSettings), persistedBefore);
    assert.equal(persistedBefore.includes(';base64,'), false);
});

test('Naistera sends matching images and descriptions in the HTTP request', async () => {
    const { settings, parser, providers, requests } = await loadExtension();
    setReferences(settings, [{ name: 'Lenore', description: 'silver ring', imagePath: '/ref.png' }]);
    const provider = new providers.NaisteraProvider();
    provider.modelCatalog.set('image-model', { references: true });
    const matchedAdditionalRefs = parser.getMatchedAdditionalReferences('Lenore at a desk');
    const references = await provider.collectReferences({ matchedAdditionalRefs });
    await provider.generate({ prompt: 'Lenore at a desk', references, options: { matchedAdditionalRefs, characterDescriptionPromptBlock: '' } });
    const body = JSON.parse(requests.find((request) => request.method === 'POST').body);
    assert.equal(body.reference_objects.length, 1);
    assert.equal(body.reference_objects[0].image, 'data:image/png;base64,AA==');
    assert.match(body.prompt, /Lenore: silver ring/);
});

test('NovelAI includes matching text records without requesting reference images', async () => {
    const { settings, parser, providers, requests } = await loadExtension();
    settings.naisteraModel = 'novelai-v5';
    setReferences(settings, [{ name: 'Lenore', description: 'silver ring', imagePath: '/ref.png' }]);
    const provider = new providers.NaisteraProvider();
    provider.modelCatalog.set('novelai-v5', { references: false });
    const matchedAdditionalRefs = parser.getMatchedAdditionalReferences('Lenore at a desk');
    const references = await provider.collectReferences({ matchedAdditionalRefs });
    await provider.generate({ prompt: 'Lenore at a desk', references, options: { matchedAdditionalRefs, characterDescriptionPromptBlock: '' } });
    assert.equal(requests.length, 1);
    const body = JSON.parse(requests[0].body);
    assert.equal(body.reference_objects, undefined);
    assert.match(body.prompt, /Lenore: silver ring/);
});

test('OpenAI sends matching images as multipart attachments', async () => {
    const { settings, parser, providers, requests } = await loadExtension();
    Object.assign(settings, { apiType: 'openai', model: 'gpt-image-1' });
    setReferences(settings, [{ name: 'Lenore', description: 'silver ring', imagePath: '/ref.png' }]);
    const provider = new providers.OpenAIProvider();
    const matchedAdditionalRefs = parser.getMatchedAdditionalReferences('Lenore at a desk');
    const references = await provider.collectReferences({ matchedAdditionalRefs });
    await provider.generate({ prompt: 'Lenore at a desk', references, options: { matchedAdditionalRefs } });
    const request = requests.find((request) => request.method === 'POST');
    assert.match(request.url, /\/images\/edits$/);
    assert.equal(request.body.getAll('image').length, 1);
    assert.equal(request.body.get('image').size, 1);
    assert.match(request.body.get('prompt'), /Lenore: silver ring/);
});

test('a name absent from the prompt causes no reference fetch or attachment', async () => {
    const { settings, parser, providers, requests } = await loadExtension();
    setReferences(settings, [{ name: 'Lenore', description: 'silver ring', imagePath: '/ref.png' }]);
    const provider = new providers.NaisteraProvider();
    provider.modelCatalog.set('image-model', { references: true });
    const matchedAdditionalRefs = parser.getMatchedAdditionalReferences('An empty bedroom');
    const references = await provider.collectReferences({ matchedAdditionalRefs });
    await provider.generate({ prompt: 'An empty bedroom', references, options: { matchedAdditionalRefs, characterDescriptionPromptBlock: '' } });
    assert.equal(requests.length, 1);
    const body = JSON.parse(requests[0].body);
    assert.equal(body.reference_objects, undefined);
    assert.equal(body.prompt, 'An empty bedroom');
});
