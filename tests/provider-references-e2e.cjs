const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { readFileSync, mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

// Real reference libraries and provider requests. Guard attachment order, clipping,
// image formats, disabled descriptions, context priority and text-only models.
const root = path.resolve(__dirname, '..');
const prefix = '/scripts/extensions/third-party/sillyimages/';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6JQAAAABJRU5ErkJggg==';
const host = `<!doctype html><link rel="stylesheet" href="${prefix}style.css">
<style>*{box-sizing:border-box}.menu_button{padding:7px}.text_pole,select{min-width:0}.flex-row{display:flex;gap:8px;align-items:center}.flex1{flex:1}.inline-drawer-content{display:block}</style>
<div id="extensions_settings"></div><script type="module">
window.toastr={error(){},warning(){},info(){},success(){}};
window.context={extensionSettings:{},saveSettingsDebounced(){},characters:[{name:'Fixture',avatar:'char.png'}],characterId:0,chat:[{mes:${JSON.stringify('<img data-iig-instruction=\'{}\' src="/context.png">')}}],getRequestHeaders:()=>({'Content-Type':'application/json'})};
window.SillyTavern={getContext:()=>context};
const realFetch=fetch.bind(window);window.requests=[];
window.fetch=async(url,init={})=>{
 const u=String(url);
 if(u.startsWith('https://')){
  let body=init.body;
  if(body instanceof FormData)body=await Promise.all([...body.entries()].map(async([key,value])=>[key,value instanceof Blob?{type:value.type,bytes:[...new Uint8Array(await value.arrayBuffer())]}:value]));
  else if(typeof body==='string')body=JSON.parse(body);
  if(u.includes('/v1beta/models?'))return Response.json({models:catalog.map(id=>({name:'models/'+id}))});
  if(u.includes('/models?input_modalities='))return Response.json({data:catalog.map(id=>({id}))});
  requests.push({url:u,body,googleKey:Boolean(init.headers?.['x-goog-api-key']),bearer:Boolean(init.headers?.Authorization),attribution:Boolean(init.headers?.['X-Title'])});
  if(u.endsWith('/api/models'))return Response.json({models:[{id:'banana',references:true},{id:'novelai-v5',references:false,negative_prompt:true}]});
  const parts=[{thought:true,inlineData:{mimeType:'image/png',data:'AQ=='}},{inlineData:{mimeType:'image/png',data:'${png}'}}];
  return Response.json({data:[{b64_json:'${png}'}],data_url:'data:image/png;base64,${png}',candidates:[{content:{parts}}],choices:[{message:{images:[{image_url:{url:'data:image/png;base64,${png}'}}]}}]});
 }
 if(u.endsWith('.jpg'))return new Response(new Uint8Array([255,216,255]),{headers:{'Content-Type':'image/jpeg'}});
 if(u.endsWith('.webp'))return new Response('RIFF',{headers:{'Content-Type':'image/webp'}});
 if(u.endsWith('.png')||u.startsWith('/characters/')||u.startsWith('/User Avatars/')||u.startsWith('/thumbnail'))return new Response(Uint8Array.from(atob('${png}'),c=>c.charCodeAt(0)),{headers:{'Content-Type':'image/png'}});
 if(u.startsWith('/api/'))return Response.json([]);
 return realFetch(url,init);
};
const settingsModule=await import('${prefix}src/settings.js'),references=await import('${prefix}src/references.js'),providers=await import('${prefix}src/providers.js');
const settings=settingsModule.getSettings();Object.assign(settings,{endpoint:'https://provider.invalid',apiKey:'fixture',userAvatarFile:'user.png',useActiveUserPersonaAvatar:false,sendCharAvatar:true,sendUserAvatar:true,naisteraSendCharAvatar:true,naisteraSendUserAvatar:true,imageContextEnabled:true,imageContextCount:1,naisteraPolling:false,naisteraCharacterDescriptionsMode:'as-is'});
for(const kind of ['char','user']){
 const key=kind==='char'?references.getCurrentCharacterReferenceKey():await references.getCurrentUserReferenceKey(settings);
 const entry=references.getCharacterLibraryEntry(kind,key,settings);
 entry.primary={enabled:true,imagePath:'/'+kind+'.png',description:kind+' primary'};
 entry.appearanceItems=[{id:kind+'-extra',type:'image',enabled:true,imagePath:'/'+kind+'-extra.png',description:kind+' extra'}];
}
window.app={settings,providers,references,settingsModule};window.ready=true;
</script>`;
const server = createServer((req, res) => {
    let body, type = 'application/javascript';
    if (req.url === '/') { body = host; type = 'text/html'; }
    else if (req.url === '/scripts/i18n.js') body = 'export const t=(s,...v)=>String.raw({raw:s},...v);export const translate=s=>s;';
    else if (req.url === '/scripts/popup.js') body = 'export class Popup {static show={input:async()=>"Fixture",confirm:async()=>true};}';
    else if (req.url.startsWith(prefix)) {
        const file = path.resolve(root, req.url.slice(prefix.length));
        if (!file.startsWith(root + path.sep)) return res.writeHead(403).end();
        if (file.endsWith('.css')) type = 'text/css';
        try { body = readFileSync(file); } catch { return res.writeHead(404).end(); }
    } else return res.writeHead(404).end();
    res.writeHead(200, {'Content-Type': type}); res.end(body);
});

async function refreshCatalog(page, models) {
    await page.evaluate(ids => { window.catalog = ids; }, models);
    await page.locator('#iig_refresh_models').click({timeout:5000});
    await page.waitForFunction(() => !document.querySelector('#iig_refresh_models.loading'));
}

async function checkModelPicker(page, checks, contracts) {
    const id = 'gemini-3-pro-image-preview';
    await page.evaluate(async ({prefix, id}) => {
        Object.assign(app.settings, {apiType:'gemini', model:'', rawEndpoint:false, maxRetries:0});
        window.catalog = [id];
        app.pipeline = await import(prefix+'src/pipeline.js');
        const ui = await import(prefix+'src/ui.js');
        ui.createSettingsUI();
    }, {prefix, id});
    const picker = page.locator('#iig_model_select');
    await page.locator('[data-section-id="iig_api_section"] > summary').click();
    await page.locator('#iig_api_section .iig-settings-group').evaluateAll(groups => groups.forEach(g => g.open = true));
    await picker.locator('option[value="'+id+'"]').waitFor({state:'attached'});
    assert.equal(await picker.inputValue(), id);
    assert.equal(await page.evaluate(() => app.settings.model), id);
    assert.equal(await page.locator('#iig_model').inputValue(), id);
    const request = await page.evaluate(async () => {
        await app.pipeline.generateImageWithRetry('landscape','',null);
        return requests.at(-1);
    });
    assert.ok(request.url.endsWith('/'+id+':generateContent'));
    contracts.push({id:'single-model', request});
    checks.push('A sole model is ready for generation without touching the picker');

    await refreshCatalog(page, ['gemini-2.5-flash-image']);
    assert.equal(await picker.inputValue(), id);
    assert.equal(await page.evaluate(() => app.settings.model), id);
    await page.evaluate(() => { app.settings.model = ''; });
    await refreshCatalog(page, [id, 'gemini-2.5-flash-image']);
    assert.equal(await picker.inputValue(), '');
    assert.equal(await picker.locator('option:checked').isDisabled(), true);
    await refreshCatalog(page, []);
    assert.equal(await picker.inputValue(), '');
    assert.equal(await page.evaluate(() => app.settings.model), '');
    checks.push('A refresh keeps custom IDs and never silently chooses between multiple models');
}

async function checkGeminiReferenceLayout(page, checks, contracts) {
    const toggle = page.locator('#iig_gemini_images_first');
    const profiles = page.locator('#iig_profile_select');
    const original = await profiles.inputValue();
    assert.ok(await toggle.isVisible());
    assert.equal(await toggle.isChecked(), false);
    await page.evaluate(() => {
        app.settings.lorebooks = [{id:'book', name:'Book', enabled:true, refs:[
            {id:'note', name:'Map', description:'old parchment', matchMode:'always'},
            {id:'missing', name:'Hat', description:'red felt', imagePath:'/missing', matchMode:'always'},
            {id:'coat', name:'Coat', description:'dark wool', imagePath:'/coat.webp', matchMode:'always'},
        ]}];
    });
    const generate = async (overrides = {}, model) => page.evaluate(async ({overrides, model}) => {
        const {settings, pipeline, settingsModule} = app;
        const saved = {...settings};
        Object.assign(settings, {refInstruction:'Keep the details.'}, overrides);
        try {
            await pipeline.generateImageWithRetry('fixture scene', 'ink', null, {messageId:1, model});
            const snapshot = settingsModule.getLastRequestSnapshot();
            return {parts:requests.at(-1).body.contents[0].parts, prompt:snapshot.prompt, sources:snapshot.references.map(r=>r.source)};
        } finally { Object.assign(settings, saved); }
    }, {overrides, model});
    const standard = await generate();
    assert.deepEqual(standard.parts.slice(0,-1).map(p=>p.text || 'image'), [
        'IMAGE_1: user primary','image','IMAGE_2: char primary','image',
        'IMAGE_3: user extra','image','IMAGE_4: char extra','image','IMAGE_5: dark wool','image','image',
    ]);
    assert.equal(standard.parts.at(-1).text, standard.prompt);

    await toggle.check();
    await page.locator('#iig_profile_save_as').click();
    const imagesFirst = await profiles.inputValue();
    await profiles.selectOption(original);
    assert.equal(await toggle.isChecked(), false);
    await profiles.selectOption(imagesFirst);
    assert.ok(await toggle.isChecked());
    const grouped = await generate();
    assert.deepEqual(grouped.sources, ['user','char','user','char','additional','context']);
    assert.deepEqual(grouped.parts, [...standard.parts.filter(p=>p.inlineData), {text:grouped.prompt}]);
    assert.match(grouped.prompt, /^Keep the details\.\n\nIMAGE_1: user primary\nIMAGE_2: char primary\nIMAGE_3: user extra\nIMAGE_4: char extra\nIMAGE_5: Coat: dark wool/);
    assert.match(grouped.prompt, /\[STYLE: ink\][\s\S]*fixture scene[\s\S]*Map: old parchment[\s\S]*Hat: red felt/);
    assert.equal(grouped.prompt.split('dark wool').length, 2);
    const clipped = await generate({refInstructionEnabled:false}, 'gemini-2.5-flash-image');
    assert.equal(clipped.parts.length, 4);
    assert.equal(clipped.parts.at(-1).text, clipped.prompt);
    assert.match(clipped.prompt, /^IMAGE_1:[\s\S]*IMAGE_3: user extra[\s\S]*Coat: dark wool/);
    assert.doesNotMatch(clipped.prompt, /Keep the details|IMAGE_4|char extra/);
    const muted = await generate({sendRefDescriptions:false});
    assert.doesNotMatch(muted.parts.at(-1).text, /Map|Hat|Coat|dark wool|IMAGE_5/);
    const plain = await generate({sendUserAvatar:false,sendCharAvatar:false,lorebooks:[],imageContextEnabled:false});
    assert.deepEqual(plain.parts, [{text:plain.prompt}]);
    assert.doesNotMatch(plain.prompt, /Keep the details|IMAGE_/);
    contracts.push({id:'gemini-reference-layout',standard,grouped,clipped,muted,plain});
    checks.push('Gemini profile switches between interleaved and images-first requests with matching Debug prompts');
    await profiles.selectOption(original);
    await page.evaluate(() => { app.settings.lorebooks = []; });
}

async function checkModelRouting(page, checks, contracts) {
    const submit = (apiType, endpoint, model) => page.evaluate(async settings => {
        Object.assign(app.settings, settings);
        await app.pipeline.generateImageWithRetry('landscape', '', null, {imageSize:'4K', aspectRatio:'1:8'});
        return {request: requests.at(-1), debug: app.settingsModule.getLastRequestSnapshot().metadata};
    }, {apiType, endpoint, model});
    const google = 'https://generativelanguage.googleapis.com';
    const router = 'https://openrouter.ai/api/v1';
    const proxy = 'https://provider.invalid';
    for (const [model, size] of [['gemini-3.1-flash-lite-image', '1K'], ['gemini-nano-banana-2.1', '4K']]) {
        for (const prefix of ['models/', 'google/']) {
            const result = await submit('gemini', google, prefix + model);
            assert.equal(result.request.url, google + '/v1beta/models/' + model + ':generateContent');
            assert.equal(result.debug.model, model);
            assert.deepEqual(result.request.body.generationConfig.imageConfig, {imageSize:size, aspectRatio:'1:8'});
            contracts.push({id:prefix + model, ...result});
        }
        const result = await submit('openrouter', router, model);
        assert.equal(result.request.body.model, 'google/' + model);
        assert.equal(result.debug.model, result.request.body.model);
        assert.deepEqual(result.request.body.image_config, {image_size:size, aspect_ratio:'1:8'});
        contracts.push({id:model, ...result});
    }
    const alias = await submit('openrouter', proxy, 'nano-banana-2-lite');
    assert.equal(alias.request.body.model, 'nano-banana-2-lite');
    assert.equal(alias.request.body.image_config.image_size, '1K');
    const flux = await submit('openrouter', proxy, 'nano-banana-proxy/flux');
    assert.equal(flux.request.body.model, 'nano-banana-proxy/flux');
    assert.deepEqual(flux.request.body.modalities, ['image']);
    assert.equal(flux.request.body.messages[0].content.filter(p=>p.type==='image_url').length, 4);
    contracts.push({id:'lite-alias', ...alias}, {id:'proxy-flux', ...flux});
    checks.push('Native model prefixes follow the endpoint; proxy IDs and unrelated models stay intact');
}

async function checkOpenAIOverrides(page, checks, contracts) {
    const flux = 'flux-1-kontext-pro';
    for (const apiType of ['openai', 'electronhub']) {
        for (const [model, override, count] of [
            [flux, 'gpt-image-1', 4],
            ['gpt-image-1', flux, 1],
            [flux, 'dall-e-3', 0],
            ['gpt-image-1', 'unknown-image', 0],
        ]) {
            const result = await page.evaluate(async ({apiType, model, override}) => {
                Object.assign(app.settings, {apiType, model, endpoint:'https://provider.invalid'});
                await app.pipeline.generateImageWithRetry('landscape', '', null, {model:override});
                const snapshot = app.settingsModule.getLastRequestSnapshot();
                return {request:requests.at(-1), saved:app.settings.model, debugModel:snapshot.metadata.model,
                    debugRefs:snapshot.references.length};
            }, {apiType, model, override});
            const {url, body} = result.request;
            assert.equal(result.saved, model);
            assert.equal(result.debugModel, override);
            assert.equal(result.debugRefs, count);
            if (count) {
                assert.ok(url.endsWith('/images/edits'));
                assert.equal(Object.fromEntries(body).model, override);
                assert.equal(body.filter(([key]) => key === 'image' || key === 'image[]').length, count);
            } else {
                assert.ok(url.endsWith('/images/generations'));
                assert.equal(body.model, override);
                assert.ok(!('image' in body) && !('images' in body));
                assert.ok(!body.prompt.includes('char primary'));
            }
            contracts.push({id:apiType+'-override', ...result});
        }
        checks.push(apiType+': request-only model determines attachments, route and debug snapshot');
    }
}

async function checkBananaModels(page, checks, contracts) {
    const picker = page.locator('#iig_model_select');
    const size = page.locator('#iig_image_size');
    const ratio = page.locator('#iig_aspect_ratio');
    const proxyId = '[Vertex]nano-banana-3';
    const routerId = 'google/gemini-nano-banana-3';
    const generate = async (options = {}) => page.evaluate(async options => {
        const image = await app.pipeline.generateImageWithRetry('landscape','',null,options);
        return {image, request:requests.at(-1), debug:app.settingsModule.getLastRequestSnapshot().metadata};
    }, options);
    await page.setViewportSize({width:390, height:844});
    await refreshCatalog(page, [proxyId]);
    assert.deepEqual(await picker.locator('option').evaluateAll(opts => opts.map(o => o.value)), [proxyId]);
    assert.equal(await page.evaluate(() => app.providers.getActiveProviderMaxReferences()), 14);
    await size.selectOption('8K', {timeout:3000});
    await ratio.selectOption('1:8');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const proxy = await generate();
    assert.ok(proxy.request.url.endsWith('/%5BVertex%5Dnano-banana-3:generateContent'));
    assert.ok(proxy.request.bearer && !proxy.request.googleKey);
    assert.deepEqual(proxy.request.body.generationConfig.imageConfig, {imageSize:'8K',aspectRatio:'1:8'});
    assert.equal(proxy.image, 'data:image/png;base64,'+png);
    contracts.push({id:'gemini-proxy',...proxy});
    checks.push('Gemini keeps the proxy catalog and encoded ID, renders 8K on mobile and skips thought images');

    const profilesPicker = page.locator('#iig_profile_select');
    await page.locator('#iig_profile_save_as').click();
    const geminiProfile = await profilesPicker.inputValue();
    await page.evaluate(id => {window.catalog=[id,'google/gemini-3-pro-image'];},routerId);
    await page.locator('#iig_api_type').selectOption('openrouter');
    assert.ok(await page.locator('#iig_gemini_images_first').isHidden());
    await picker.selectOption(routerId);
    assert.equal(await size.locator('option[value="8K"]').count(), 0);
    assert.equal(await size.inputValue(), '1K');
    const router = await generate();
    assert.deepEqual(router.request.body.image_config,{image_size:'1K',aspect_ratio:'1:8'});
    assert.equal(router.debug.imageSize, '1K');
    assert.deepEqual(router.request.body.modalities, ['image','text']);
    await picker.selectOption('google/gemini-3-pro-image');
    assert.equal(await ratio.inputValue(), '1:1');
    const pro = await generate({imageSize:'8K',aspectRatio:'1:8'});
    assert.deepEqual(pro.request.body.image_config,{image_size:'1K',aspect_ratio:'1:1'});
    assert.deepEqual([pro.debug.imageSize,pro.debug.aspectRatio], ['1K','1:1']);
    await page.locator('#iig_profile_save_as').click();
    const profiles = await page.evaluate(id => {
        const {settings,settingsModule}=app;
        const created=settingsModule.getActiveConnectionProfile(settings);
        const original=settings.connectionProfiles.find(p=>p.id===id);
        return [created.imageSize,created.aspectRatio,original.imageSize,original.aspectRatio];
    }, geminiProfile);
    assert.deepEqual(profiles,['1K','1:1','8K','1:8']);
    await refreshCatalog(page, ['google/gemini-3-pro-image']);
    assert.equal(await picker.locator('option').count(),1);
    await page.evaluate(id => {window.catalog=[id];},proxyId);
    await profilesPicker.selectOption(geminiProfile);
    assert.equal(await size.inputValue(), '8K');
    assert.equal(await ratio.inputValue(), '1:8');
    assert.equal(await picker.inputValue(), proxyId);
    contracts.push({id:'openrouter-nb3',...router},{id:'openrouter-pro',...pro,profiles});
    checks.push('OpenRouter picker, profile, snapshot and HTTP use the same supported dimensions');

    const raw = await page.evaluate(async () => {
        const {settings,providers} = app;
        const submit = async (apiType, endpoint) => {
            const requestSettings={...settings,apiType,endpoint,rawEndpoint:true,model:'nano-banana-3'};
            const refs=apiType==='gemini' ? ['/9j/', 'UklGRg==', 'AA=='] : [];
            await providers.resolveActiveProvider(requestSettings).generate({prompt:'test',settings:requestSettings,references:refs});
            return requests.at(-1);
        };
        return [
            await submit('gemini','https://notgoogleapis.com/exact'),
            await submit('openrouter','https://notopenrouter.ai/exact'),
            providers.getGeminiCapabilities('nano-banana-30').imageSizes,
        ];
    });
    assert.equal(raw[0].url,'https://notgoogleapis.com/exact');
    assert.ok(raw[0].bearer && !raw[0].googleKey);
    assert.deepEqual(raw[0].body.contents[0].parts.slice(0,3).map(p=>p.inlineData.mimeType),['image/jpeg','image/webp','image/png']);
    assert.equal(raw[1].url,'https://notopenrouter.ai/exact');
    assert.ok(!raw[1].attribution);
    assert.equal(raw[1].body.model,'nano-banana-3');
    assert.ok(!raw[2]?.includes('8K'));
    checks.push('Raw endpoints and similar hostnames keep proxy IDs and headers; NB30 is not NB3');

    for (const apiType of ['gemini','openrouter']) {
        const result = await page.evaluate(async apiType => {
            const {providers,settings}=app;
            const owned={...settings,apiType,model:'nano-banana',endpoint:apiType==='gemini'
                ? 'https://generativelanguage.googleapis.com' : 'https://openrouter.ai/api/v1'};
            const provider=providers.resolveActiveProvider(owned);
            const options={model:'nano-banana-3',imageSize:'4K',aspectRatio:'8:1'};
            const matchedAdditionalRefs=Array.from({length:16},(_,i)=>({name:'ref'+i,imagePath:'/ref'+i+['.jpg','.webp','.png'][i%3]}));
            const refs=await provider.collectReferences({settings:owned,providerOptions:options,matchedAdditionalRefs});
            await provider.generate({prompt:'portrait',settings:owned,references:refs,options});
            return {count:refs.length,model:owned.model,request:requests.at(-1)};
        },apiType);
        const {request}=result;
        assert.equal(result.model,'nano-banana');
        assert.equal(result.count,14);
        if (apiType==='gemini') {
            assert.ok(request.url.endsWith('/gemini-nano-banana-3:generateContent'));
            assert.ok(request.googleKey && !request.bearer);
            const images=request.body.contents[0].parts.filter(p=>p.inlineData).map(p=>p.inlineData);
            assert.equal(images.length,14);
            assert.deepEqual(images.slice(4,6),[{mimeType:'image/jpeg',data:'/9j/'},{mimeType:'image/webp',data:'UklGRg=='}]);
        } else {
            assert.ok(request.attribution);
            assert.equal(request.body.model,routerId);
            assert.equal(request.body.messages[0].content.filter(p=>p.type==='image_url').length,14);
        }
        contracts.push({id:apiType+'-override',...result});
        checks.push(apiType+': native IDs, request-only overrides and 14 reference slots');
    }
}

(async () => {
    const engine = process.env.IIG_BROWSER_ENGINE || 'chromium';
    const artifacts = path.join(__dirname, 'artifacts', 'provider-references-' + engine);
    mkdirSync(artifacts, {recursive: true});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const browser = await (engine === 'webkit' ? webkit : chromium).launch({headless: true, ...(engine === 'chromium' && process.env.IIG_BROWSER_CHANNEL ? {channel: process.env.IIG_BROWSER_CHANNEL} : {})});
    const page = await browser.newPage();
    const checks = [], errors = [], contracts = [];
    page.on('pageerror', e => errors.push(e.message));
    try {
        await page.goto('http://127.0.0.1:' + server.address().port);
        await page.waitForFunction(() => window.ready);
        for (const [id, model, limit, order] of [
            ['openai', 'gpt-image-1', 5, ['char','user']],
            ['electronhub', 'flux-1-kontext-pro', 1, ['char','user']],
            ['xai', 'grok-imagine-image-2.0', 3, ['char','user']],
            ['gemini', 'gemini-3-pro-image-preview', 11, ['user','char']],
            ['gemini', 'gemini-nano-banana-3', 14, ['user','char']],
            ['openrouter', 'google/gemini-3-pro-image-preview', 11, ['user','char']],
            ['openrouter', 'google/gemini-nano-banana-3', 14, ['user','char']],
            ['naistera', 'banana', Infinity, ['user','char']],
        ]) {
            const result = await page.evaluate(async ({id,model}) => {
                const {settings,providers,references} = app;
                Object.assign(settings,{apiType:id,model,naisteraModel:model,sendRefDescriptions:true});
                const provider=providers.resolveActiveProvider(settings);
                const matchedAdditionalRefs=[{id:'extra',name:'Fixture',imagePath:'/additional.png',description:'additional description'}];
                const refs=await provider.collectReferences({messageId:1,matchedAdditionalRefs});
                const image=await provider.generate({prompt:'fixture scene',style:'fixture style',references:refs,options:{matchedAdditionalRefs}});
                return {refs:refs.map(ref=>({source:references.getReferenceSource(ref),description:references.getReferenceDescription(ref),dataUrl:references.getReferenceImage(ref).startsWith('data:')})),image,request:requests.at(-1)};
            }, {id,model});
            const sources = [...order,...order,'additional','context'].slice(0,limit);
            assert.deepEqual(result.refs.map(ref=>ref.source),sources,id+': attachment priority');
            assert.ok(result.refs.every(ref=>ref.dataUrl===['gemini','xai','openrouter','naistera'].includes(id)),id+': image format');
            assert.match(result.image,/^data:image\/(png|jpeg);base64,/,id+': decoded response');
            contracts.push({id,...result});
            checks.push(id+' '+model+': reference priority, limit, format and generation request');
        }
        const textOnly = await page.evaluate(async()=>{
            Object.assign(app.settings,{apiType:'naistera',naisteraModel:'novelai-v5'});
            return app.providers.resolveActiveProvider().collectReferences({messageId:1,matchedAdditionalRefs:[{imagePath:'/additional.png'}]});
        });
        assert.deepEqual(textOnly,[]);checks.push('Naistera text-only models do not collect images');
        for (const mode of ['none','character-prompt','as-is']) {
            const descriptions = await page.evaluate(async mode=>{
                Object.assign(app.settings,{apiType:'naistera',naisteraModel:'banana',naisteraCharacterDescriptionsMode:mode});
                const refs=await app.providers.resolveActiveProvider().collectReferences({messageId:1});
                return refs.filter(ref=>['char','user'].includes(app.references.getReferenceSource(ref))).map(app.references.getReferenceDescription);
            },mode);
            assert.ok(descriptions.every(text=>mode==='as-is'?text.length>0:text===''));
            checks.push('Naistera '+mode+': avatar description policy');
        }
        await checkModelPicker(page, checks, contracts);
        await checkBananaModels(page, checks, contracts);
        await checkGeminiReferenceLayout(page, checks, contracts);
        await checkModelRouting(page, checks, contracts);
        await checkOpenAIOverrides(page, checks, contracts);
        assert.deepEqual(errors,[]);
        writeFileSync(path.join(artifacts,'report.json'),JSON.stringify({passed:true,engine,checks,errors,contracts},null,2));
        console.log(JSON.stringify({passed:true,engine,checks,artifacts},null,2));
    } catch(error) {
        writeFileSync(path.join(artifacts,'report.json'),JSON.stringify({passed:false,engine,checks,errors,error:String(error)},null,2));
        throw error;
    } finally { await browser.close(); await new Promise(resolve=>server.close(resolve)); }
})().catch(error=>{console.error(error);process.exitCode=1;});
