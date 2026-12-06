const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { readFileSync, mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

// Real library, viewer and deletion service with an in-memory image API.
// Failure cases: accidental viewer opening during selection, canceled deletion,
// wrong character scope, truncated history, duplicate paths, lost failures,
// reference deletion, unsafe URLs, repeated submits, folder discovery failure,
// and refresh completion after chat edits, switches or library/history replacement.
const root = path.resolve(__dirname, '..');
const prefix = '/scripts/extensions/third-party/sillyimages/';
const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180"><rect width="180" height="180" fill="#557383"/><circle cx="90" cy="70" r="40" fill="#dcc299"/></svg>';
const host = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="${prefix}style.css"><style>
:root{--SmartThemeQuoteColor:#c7b89f;--SmartThemeBodyColor:#eee;--SmartThemeBorderColor:#666;--SmartThemeBlurTintColor:#302c35}*{box-sizing:border-box}body{margin:12px;background:#302c35;color:#eee;font:16px sans-serif}.menu_button{background:#444;color:#eee;border:1px solid #666;padding:7px;border-radius:5px;cursor:pointer}.redWarningBG{background:#733737}.text_pole{background:#27232c;color:#eee;border:1px solid #666;padding:6px;border-radius:5px;min-width:0}button,input,textarea{font:inherit}.checkbox_label{display:flex;align-items:center}dialog{max-width:90vw;background:#302c35;color:#eee;border:1px solid #888;border-radius:8px}dialog::backdrop{background:#0009}dialog button{padding:10px;margin:6px}#iig_characters_section{max-width:1100px;margin:auto}
</style></head><body><div id="extensions_settings"></div><script type="module">
window.notes=[];window.toastr=Object.fromEntries(['info','warning','success','error'].map(k=>[k,(...v)=>notes.push([k,...v])]));
window.context={extensionSettings:{},characters:[{name:'Alpha & One',avatar:'a.png'},{name:'Beta',avatar:'b.png'}],characterId:0,chat:[],powerUserSettings:{personas:{'user.png':'User'}},getRequestHeaders:()=>({'Content-Type':'application/json'}),saveSettingsDebounced(){window.saves=(window.saves||0)+1;}};window.SillyTavern={getContext:()=>context};
window.requests=[];window.deleteCalls=[];window.failures=[];window.delay=0;window.folderFailure=false;window.invalidListing=false;window.activeDeletes=0;window.peakDeletes=0;
window.files={'Alpha & One':['iig_a #1.png','iig_missing.png','iig_fail.png','iig_primary.png','iig_appearance.png',...Array.from({length:52},(_,i)=>'iig_old_'+i+'.png'),'unrelated.png'],Beta:['iig_beta.png','iig_lore.png','iig_persona.png'],Orphan:['iig_orphan.png','other.png']};
const realFetch=fetch.bind(window);window.fetch=async(url,init={})=>{
 const u=String(url);if(!u.startsWith('/api/'))return realFetch(url,init);const body=init.body?JSON.parse(init.body):{};requests.push({url:u,body});
 if(u==='/api/characters/avatars')return Response.json([]);
 if(u==='/api/avatars/get')return Response.json(['user.png']);
 if(u==='/api/files/sanitize-filename')return Response.json({fileName:body.fileName});
 if(u==='/api/images/folders')return folderFailure?new Response('unavailable',{status:503}):Response.json(Object.keys(files));
 if(u==='/api/images/list')return folderFailure?new Response('unavailable',{status:503}):Response.json(invalidListing?{}:files[body.folder]||[]);
 if(u==='/api/images/delete'){
  activeDeletes++;peakDeletes=Math.max(peakDeletes,activeDeletes);try{
  deleteCalls.push(body.path);if(delay)await new Promise(r=>setTimeout(r,delay));
  if(failures.includes(body.path))return new Response('locked',{status:500});
  const parts=body.path.split('/'),name=parts.pop(),folder=parts.pop();
  if(name==='iig_missing.png')files[folder]=files[folder].filter(f=>f!==name);
  if(!files[folder]?.includes(name))return new Response('missing',{status:404});
  files[folder]=files[folder].filter(f=>f!==name);return Response.json({});
  }finally{activeDeletes--;}
 }
 return Response.json([]);
};
window.confirmDeletion=(header,text,options={})=>new Promise(resolve=>{
 const dlg=document.createElement('dialog');dlg.id='confirm-delete';dlg.innerHTML='<h3></h3><div class="message"></div><button id="confirm-no">Cancel</button><button id="confirm-yes">Delete</button>';
 dlg.querySelector('h3').textContent=header;dlg.querySelector('.message').innerHTML=text;
 const finish=v=>{dlg.close();dlg.remove();resolve(v);};dlg.querySelector('#confirm-no').onclick=()=>finish(false);dlg.querySelector('#confirm-yes').onclick=()=>finish(true);dlg.oncancel=e=>{e.preventDefault();finish(false);};dlg.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();finish(Boolean(options.defaultResult));}};document.body.append(dlg);dlg.showModal();
});
const settingsModule=await import('${prefix}src/settings.js');const settings=settingsModule.getSettings();
const url=(folder,file)=>'/user/images/'+encodeURIComponent(folder)+'/'+encodeURIComponent(file);
const entry=(generations,primary='',appearanceItems=[])=>({displayName:'',primary:{enabled:true,imagePath:primary,description:'keep description'},appearanceItems,generations});
const gen=(id,file,folder='Alpha & One')=>({id,imagePath:url(folder,file),prompt:id,createdAt:Date.now()});
settings.characterReferenceLibrary={characters:{'avatar:a.png':entry([gen('a','iig_a #1.png'),gen('missing','iig_missing.png'),gen('fail','iig_fail.png')],url('Alpha & One','iig_primary.png'),[{id:'ref',type:'image',enabled:false,imagePath:url('Alpha & One','iig_appearance.png'),description:'keep appearance'}]),'avatar:b.png':entry([gen('b','iig_beta.png','Beta'),gen('shared','iig_a #1.png')])},users:{'avatar:user.png':entry([],url('Beta','iig_persona.png'))}};
settings.lorebooks=[{id:'book',name:'Book',enabled:false,refs:[{id:'ref',imagePath:url('Beta','iig_lore.png'),description:'keep lore'}]}];
const library=await import('${prefix}src/characterLibraryUi.js');const ui=await import('${prefix}src/ui.js');ui.createSettingsUI();
for(const id of location.hash==='#debug-only'?['iig_debug_section']:['iig_characters_section','iig_debug_section'])document.getElementById(id).closest('details').open=true;
document.querySelectorAll('#iig_debug_section details').forEach(details=>details.open=true);
if(location.hash!=='#debug-only')await library.renderCharacterLibrary(settings);
const viewer=await import('${prefix}src/lightbox.js');viewer.initLightbox();window.app={settings,library,settingsModule};window.ready=true;
</script></body></html>`;

const server=createServer((req,res)=>{
    let body,type='application/javascript';
    if(req.url==='/'){body=host;type='text/html';}
    else if(req.url.startsWith('/user/images/')||req.url.startsWith('/thumbnail')){body=picture;type='image/svg+xml';}
    else if(req.url==='/scripts/i18n.js')body='export const t=(s,...v)=>String.raw({raw:s},...v);export const translate=s=>s;';
    else if(req.url==='/scripts/popup.js')body='export class Popup {static show={confirm:(...args)=>window.confirmDeletion(...args)};}';
    else if(req.url.startsWith(prefix)){
        const file=path.resolve(root,decodeURIComponent(req.url.slice(prefix.length)));
        if(!file.startsWith(root+path.sep)){res.writeHead(403).end();return;}
        try{body=readFileSync(file);}catch{res.writeHead(404).end();return;}
        if(file.endsWith('.css'))type='text/css';
    }else{res.writeHead(404).end();return;}
    res.writeHead(200,{'Content-Type':type});res.end(body);
});

(async()=>{
    const engine=process.env.IIG_BROWSER_ENGINE||'chromium';
    const artifacts=path.join(__dirname,'artifacts','generation-library-'+engine);mkdirSync(artifacts,{recursive:true});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const browser=await(engine==='webkit'?webkit:chromium).launch({headless:true,...(engine==='chromium'&&process.env.IIG_BROWSER_CHANNEL?{channel:process.env.IIG_BROWSER_CHANNEL}:{})});
    const checks=[],errors=[],benchmarks=[];let page;
    try{
        for(const [mode,width]of[['desktop',1100],['mobile',320]]){
            const context=await browser.newContext({viewport:{width,height:950},isMobile:mode==='mobile',hasTouch:true});page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
            const reset=async()=>{await page.goto('http://127.0.0.1:'+server.address().port);await page.waitForFunction(()=>window.ready);};
            const click=async selector=>{if(mode==='mobile')await page.locator(selector).tap();else await page.locator(selector).click();};
            const ids=()=>page.evaluate(()=>app.settings.characterReferenceLibrary.characters['avatar:a.png'].generations.map(g=>g.id));
            const idle=()=>page.waitForFunction(()=>!document.querySelector('.iig-library-generations-clear-all').disabled&&!document.querySelector('#confirm-delete'));
            await reset();
            await page.evaluate(()=>{
                const tag=name=>'<img data-iig-instruction="{}" src="/user/images/Chat/'+name+'.png">';
                context.chat=[{mes:tag('active'),swipe_id:1,swipes:[tag('inactive'),tag('active')],
                    swipe_info:[{extra:{extblocks:tag('block'),display_text:tag('display')+tag('inactive')}},{}]}];
            });
            await click('.iig-library-generations-refresh');
            await page.waitForFunction(()=>notes.some(note=>note[0]==='success'));
            const discovered=await page.locator('.iig-library-generation-item img').evaluateAll(images=>images.map(img=>img.dataset.iigFullSrc));
            for(const name of ['active','inactive','block','display'])assert.ok(discovered.includes('/user/images/Chat/'+name+'.png'),'Discover '+name);
            assert.equal(discovered.length,61); // 57 generated folder files and four distinct chat images.
            assert.equal(new Set(discovered).size,61);
            const restored=await page.evaluate(async prefix=>{
                const refs=await import(prefix+'src/references.js'),key='avatar:a.png',settings=app.settings;
                const saved=settings.characterReferenceLibrary.characters[key];
                settings.characterReferenceLibrary.characters[key]=JSON.parse(JSON.stringify(saved));
                refs.recordCharacterGeneration('/user/images/Chat/new.png','new',settings,key);
                return refs.getCharacterLibraryEntry('char',key,settings).generations.length;
            },prefix);
            assert.equal(restored,62,'Reading saved history and recording another generation retain the whole library');
            checks.push(mode+': discovery includes all swipe variants and retains more than 48 generations across saves');
            for(const scenario of ['leave-owner','enter-owner','edit-chat','delete-owner','replace-owner','new-generation','edit-current-editor','edit-other-editor']){
                await reset();
                if(scenario==='enter-owner')await click('[data-library-key="avatar:b.png"].iig-library-entity');
                await page.evaluate(()=>{
                    context.chat=[{mes:'<img data-iig-instruction=\'{}\' src="/user/images/Chat/iig_snapshot.png">'}];
                    window.refreshButton=document.querySelector('.iig-library-generations-refresh');
                    const originalFetch=fetch;
                    window.fetch=(url,init)=>String(url)==='/api/images/list'
                        ?new Promise(resolve=>{window.releaseListing=()=>resolve(originalFetch(url,init));})
                        :originalFetch(url,init);
                });
                await click('.iig-library-generations-refresh');
                await page.waitForFunction(()=>typeof window.releaseListing==='function');
                if(scenario==='delete-owner'){
                    await click('.iig-library-entry-delete');await click('#confirm-yes');
                }else if(scenario.startsWith('edit-')&&scenario!=='edit-chat'){
                    if(scenario==='edit-other-editor')await click('[data-library-key="avatar:b.png"].iig-library-entity');
                    await page.locator('.iig-library-primary-description').fill('Editing while discovery completes');
                    await page.evaluate(()=>window.focusedDescription=document.activeElement);
                }else await page.evaluate(async({scenario,prefix})=>{
                    if(scenario==='leave-owner'||scenario==='enter-owner')window.context={...context,characterId:1,chat:[]};
                    if(scenario==='edit-chat')context.chat[0].mes='<img data-iig-instruction=\'{}\' src="/user/images/Chat/iig_edited.png">';
                    const references=await import(prefix+'src/references.js');
                    if(scenario==='replace-owner'){
                        references.deleteCharacterLibraryEntry('char','avatar:a.png',app.settings);
                        references.recordCharacterGeneration('/user/images/Chat/iig_replacement.png','replacement',app.settings,'avatar:a.png');
                    }
                    if(scenario==='new-generation')references.recordCharacterGeneration('/user/images/Chat/iig_new.png','new',app.settings,'avatar:a.png');
                },{scenario,prefix});
                await page.evaluate(()=>releaseListing());
                await page.waitForFunction(()=>!refreshButton.disabled);
                const key=scenario==='enter-owner'?'avatar:b.png':'avatar:a.png';
                const paths=await page.evaluate(key=>app.settings.characterReferenceLibrary.characters[key]?.generations.map(item=>item.imagePath),key);
                if(scenario==='delete-owner')assert.equal(paths,undefined,'Refresh must not recreate a deleted entry');
                else if(scenario==='replace-owner')assert.deepEqual(paths,['/user/images/Chat/iig_replacement.png'],'Refresh must not overwrite a replaced entry');
                else if(scenario==='new-generation')assert.ok(paths.includes('/user/images/Chat/iig_new.png'),'A pending refresh must preserve a newer generation');
                else{
                    assert.equal(paths.includes('/user/images/Chat/iig_snapshot.png'),scenario!=='enter-owner','Chat images belong to the character active at refresh start');
                    assert.equal(paths.includes('/user/images/Chat/iig_edited.png'),false,'A refresh uses its captured chat, not later edits');
                    assert.ok(paths.some(path=>path.includes(scenario==='enter-owner'?'/Beta/':'/Alpha%20%26%20One/')),'Folder discovery remains available');
                }
                if(scenario==='edit-current-editor'||scenario==='edit-other-editor'){
                    assert.equal(await page.evaluate(()=>focusedDescription.isConnected&&document.activeElement===focusedDescription),true,'Discovery must preserve the active editor and focus');
                    assert.equal(await page.locator('.iig-library-primary-description').inputValue(),'Editing while discovery completes');
                    if(scenario==='edit-current-editor')assert.equal(await page.locator('.iig-library-generation-item').count(),paths.length,'The refreshed gallery must update without replacing description fields');
                }
                checks.push(mode+': generation refresh preserves ownership on '+scenario);
            }
            await reset();
            await page.locator('.iig-library-generation-item').first().evaluate(element=>element.scrollIntoView({block:'center'}));
            await page.waitForFunction(()=>{const image=document.querySelector('.iig-library-generation-item img');return image?.src.startsWith('blob:')&&image.complete&&image.naturalWidth>0;});
            const preview=await page.locator('.iig-library-generation-item img').first().evaluate(image=>({width:image.naturalWidth,source:image.getAttribute('src'),original:image.getAttribute('data-iig-full-src')}));
            assert.ok(preview.width<=512);assert.ok(preview.original.startsWith('/user/images/'));
            await page.locator('.iig-library-generation-item img').first().evaluate(image=>image.click());
            await page.waitForFunction(()=>document.querySelector('.iig-lightbox-img')?.getAttribute('src')===document.querySelector('.iig-library-generation-item img')?.getAttribute('data-iig-full-src'));
            await page.locator('.iig-lightbox-close').evaluate(button=>button.click());
            await page.locator('#iig_characters_section').evaluate(section=>new Promise(resolve=>{
                document.addEventListener('iig-library-images-released',()=>resolve(),{once:true});
                section.closest('details').open=false;
            }));
            const retained=await page.evaluate(()=>{
                const previews=new Map();let originalSources=0;
                for(const image of document.querySelectorAll('#iig_characters_section img[data-iig-full-src][src]')){
                    if(!image.src.startsWith('blob:'))originalSources++;
                    else previews.set(image.src,image.naturalWidth*image.naturalHeight);
                }
                return {originalSources,pixels:[...previews.values()].reduce((sum,pixels)=>sum+pixels,0)};
            });
            assert.equal(retained.originalSources,0,'Collapsed cards must not retain full-size original sources');
            assert.ok(retained.pixels<=4*1024*1024,'Retained previews must fit the pixel budget');
            await page.locator('#iig_characters_section').evaluate(section=>section.closest('details').open=true);
            await page.locator('.iig-library-generation-item').first().evaluate(element=>element.scrollIntoView({block:'center'}));
            await page.waitForFunction(()=>{const image=document.querySelector('.iig-library-generation-item img');return image?.src.startsWith('blob:')&&image.complete&&image.naturalWidth>0;});
            assert.equal(await page.locator('.iig-library-generation-item img').first().getAttribute('src'),preview.source);
            checks.push(mode+': bounded previews survive collapse without retaining original sources');
            assert.equal(await page.locator('#iig_characters_section .iig-library-generations-clear-all').count(),0);
            assert.equal(await page.locator('#iig_debug_section .iig-library-generations-clear-all').count(),1);
            await page.locator('#iig_debug_section').screenshot({path:path.join(artifacts,mode+'-debug.png')});
            await page.evaluate(()=>window.initialThumb=document.querySelector('[data-iig-generation-id="a"]'));
            await click('.iig-library-generations-select');await click('[data-iig-generation-id="a"]');
            assert.equal(await page.locator('#iig_lightbox').evaluate(e=>e.open),false);
            assert.equal(await page.locator('.iig-library-generation-item[aria-pressed="true"]').count(),1);
            await click('.iig-library-generations-select-all');assert.equal(await page.locator('.iig-library-generation-item[aria-pressed="true"]').count(),3);
            await click('.iig-library-generations-delete-selected');await page.locator('#confirm-delete').waitFor();
            assert.match(await page.locator('#confirm-delete').innerText(),/3/);
            await page.screenshot({path:path.join(artifacts,mode+'-confirm.png')});await click('#confirm-no');await idle();
            assert.equal(await page.evaluate(()=>deleteCalls.length),0);assert.deepEqual(await ids(),['a','missing','fail']);
            assert.equal(await page.evaluate(()=>initialThumb===document.querySelector('[data-iig-generation-id="a"]')),true);
            checks.push(mode+': selection stays out of viewer; select all and cancellation preserve files and history');

            await page.screenshot({path:path.join(artifacts,mode+'-selection.png')});
            assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
            await click('.iig-library-generations-select');await click('[data-iig-generation-id="a"]');
            await page.waitForFunction(()=>document.querySelector('#iig_lightbox').open);
            await click('.iig-lightbox-close');await page.waitForFunction(()=>!document.querySelector('#iig_lightbox').open);
            await click('[data-library-key="avatar:b.png"].iig-library-entity');
            assert.equal(await page.locator('.iig-library-generation-item[aria-pressed="true"]').count(),0);
            await click('[data-library-key="avatar:a.png"].iig-library-entity');
            await click('.iig-library-generations-select');await click('[data-iig-generation-id="a"]');
            await click('.iig-library-generations-delete-selected');await click('#confirm-yes');await idle();
            assert.deepEqual(await ids(),['missing','fail']);
            assert.deepEqual(await page.evaluate(()=>deleteCalls),['/user/images/Alpha & One/iig_a #1.png']);
            assert.deepEqual(await page.evaluate(()=>app.settings.characterReferenceLibrary.characters['avatar:b.png'].generations.map(g=>g.id)),['b']);
            checks.push(mode+': selection resets between characters; deletion decodes paths once and removes duplicate history links');

            await reset();await page.evaluate(()=>failures=['/user/images/Alpha & One/iig_fail.png']);
            await click('.iig-library-generations-select');await click('.iig-library-generations-select-all');await click('.iig-library-generations-delete-selected');await click('#confirm-yes');await idle();
            assert.deepEqual(await ids(),['fail']);assert.equal(await page.locator('.iig-library-generation-item').count(),1);
            assert.equal(await page.locator('.iig-library-generation-item[aria-pressed="true"]').count(),1);
            assert.ok(await page.evaluate(()=>notes.some(n=>n[0]==='warning')));
            checks.push(mode+': missing files are removed from history; failed files stay visible and selected');
            await page.evaluate(()=>failures=[]);await click('.iig-library-generations-delete-selected');await click('#confirm-yes');await idle();
            assert.equal(await page.locator('.iig-library-generation-item').count(),0);
            assert.equal(await page.locator('.iig-library-generation-actions').isVisible(),false);
            assert.equal(await page.locator('.iig-library-generations-select').isDisabled(),true);
            checks.push(mode+': retry removes failed files and exits selection after the last image');

            await reset();await click('.iig-library-generations-clear');await page.locator('#confirm-delete').waitFor();
            assert.match(await page.locator('#confirm-delete').innerText(),/Alpha & One/);
            assert.match(await page.locator('#confirm-delete').innerText(),/55/);
            await click('#confirm-yes');await idle();
            assert.deepEqual(await ids(),[]);
            assert.deepEqual(await page.evaluate(()=>files['Alpha & One']),['iig_primary.png','iig_appearance.png','unrelated.png']);
            assert.ok(await page.evaluate(()=>files.Beta.includes('iig_beta.png')));
            assert.equal(await page.evaluate(()=>app.settings.characterReferenceLibrary.characters['avatar:a.png'].primary.description),'keep description');
            checks.push(mode+': character cleanup includes files outside saved history and keeps other characters and references');

            await reset();await page.evaluate(()=>invalidListing=true);await click('.iig-library-generations-clear-all');await idle();
            assert.equal(await page.evaluate(()=>deleteCalls.length),0);assert.equal(await page.locator('#confirm-delete').count(),0);
            assert.ok(await page.evaluate(()=>notes.some(n=>n[0]==='error')));
            checks.push(mode+': malformed folder listings abort the cleanup without deleting known files');

            await reset();await click('.iig-library-generations-clear-all');await page.locator('#confirm-delete').waitFor();
            assert.match(await page.locator('#confirm-delete').innerText(),/57/);
            await click('#confirm-no');await idle();assert.equal(await page.evaluate(()=>deleteCalls.length),0);
            await click('.iig-library-generations-clear-all');await click('#confirm-yes');await idle();
            assert.deepEqual(await page.evaluate(()=>files.Orphan),['other.png']);
            assert.deepEqual(await page.evaluate(()=>files.Beta),['iig_lore.png','iig_persona.png']);
            assert.equal(await page.evaluate(()=>new Set(deleteCalls).size===deleteCalls.length),true);
            checks.push(mode+': global cleanup covers orphan folders, deduplicates files and protects disabled persona/lorebook references');

            await reset();await page.evaluate(()=>folderFailure=true);await click('.iig-library-generations-clear-all');await idle();
            assert.equal(await page.evaluate(()=>deleteCalls.length),0);assert.equal(await page.locator('#confirm-delete').count(),0);
            assert.ok(await page.evaluate(()=>notes.some(n=>n[0]==='error')));
            checks.push(mode+': discovery errors abort safely before confirmation or deletion');

            await reset();await click('.iig-library-generations-clear-all');await page.locator('#confirm-delete').waitFor();
            await page.keyboard.press('Enter');await idle();assert.equal(await page.evaluate(()=>deleteCalls.length),0);
            checks.push(mode+': Enter cancels the destructive confirmation');

            await reset();await click('.iig-library-generations-select');await click('[data-iig-generation-id="a"]');
            await click('.iig-library-generations-delete-selected');await page.locator('#confirm-delete').waitFor();
            await page.evaluate(()=>{const entry=app.settings.characterReferenceLibrary.characters['avatar:a.png'];entry.primary.imagePath=entry.generations[0].imagePath;});
            await click('#confirm-yes');await idle();assert.equal(await page.evaluate(()=>deleteCalls.length),0);assert.deepEqual(await ids(),['a','missing','fail']);
            checks.push(mode+': references assigned during confirmation are rechecked and preserved');

            await reset();await page.evaluate(()=>{
                app.settings.characterReferenceLibrary.characters['avatar:a.png'].generations=[
                    {id:'external',imagePath:'https://external.example/image.png'},
                    {id:'unsafe',imagePath:'/user/images/Alpha/%2e%2e/%2e%2e/private.png'},
                    {id:'encoded',imagePath:'/user/images/Alpha%20%26%20One/iig_%2520.png'}];
                files['Alpha & One'].push('iig_%20.png');return app.library.renderCharacterLibrary(app.settings);
            });
            await click('.iig-library-generations-select');await click('.iig-library-generations-select-all');await click('.iig-library-generations-delete-selected');await click('#confirm-yes');await idle();
            assert.deepEqual(await page.evaluate(()=>deleteCalls),['/user/images/Alpha & One/iig_%20.png']);
            assert.deepEqual(await ids(),['unsafe']);
            checks.push(mode+': remote images are unlinked without network deletion; unsafe paths are rejected and percent names decode once');

            await reset();await page.evaluate(()=>delay=80);await click('.iig-library-generations-clear');await click('#confirm-yes');
            await page.waitForFunction(()=>deleteCalls.length>0);
            assert.equal(await page.locator('.iig-library-generations-clear-all').isDisabled(),true);
            await page.evaluate(()=>{
                files['Alpha & One'].push('iig_new.png');
                app.settings.characterReferenceLibrary.characters['avatar:a.png'].generations.push({id:'new',imagePath:'/user/images/Alpha%20%26%20One/iig_new.png'});
            });
            await click('[data-library-key="avatar:b.png"].iig-library-entity');
            await page.waitForTimeout(100);await idle();assert.equal(await page.evaluate(()=>new Set(deleteCalls).size===deleteCalls.length),true);
            assert.deepEqual(await ids(),['new']);
            assert.equal(await page.locator('.iig-library-editor').getAttribute('data-library-key'),'avatar:b.png');
            assert.ok(await page.evaluate(()=>peakDeletes<=3&&peakDeletes>1));
            checks.push(mode+': batch controls stay locked; new generations and character selection survive completion');

            await page.goto('http://127.0.0.1:'+server.address().port+'/#debug-only');await page.reload();await page.waitForFunction(()=>window.ready);
            assert.equal(await page.locator('.iig-library-generation-item').count(),0);
            await click('.iig-library-generations-clear-all');await click('#confirm-yes');await idle();
            assert.deepEqual(await ids(),[]);
            assert.equal(await page.locator('[data-section-id="iig_characters_section"]').evaluate(e=>e.open),false);
            assert.deepEqual(await page.evaluate(()=>files.Orphan),['other.png']);
            checks.push(mode+': Debug cleanup works before opening the character library and leaves it collapsed');
            for(const kind of ['char','user']){
                await reset();
                if(kind==='user'){
                    await click('[data-library-tab="user"]');
                    await page.waitForFunction(()=>document.querySelector('.iig-library-editor')?.getAttribute('data-library-kind')==='user');
                }
                await page.evaluate(kind=>{
                    window.historyReads=0;
                    const bucket=app.settings.characterReferenceLibrary[kind==='user'?'users':'characters'];
                    for(let i=0;i<300;i++){
                        const key='avatar:fixture-'+i+'.png';
                        bucket[key]={displayName:'  Fixture '+i+'  ',primary:{enabled:true,imagePath:'',description:'fixture description'},appearanceItems:[],
                            generations:new Proxy(Array.from({length:48},(_,g)=>({id:'g'+g,imagePath:'/user/images/Fixture/iig_'+g+'.png',prompt:'fixture',createdAt:1})),{
                                get(target,key){if(/^\d+$/.test(String(key)))historyReads++;return Reflect.get(target,key);}
                            })};
                    }
                },kind);
                const search=page.locator('#iig_library_search');
                await search.fill('Fixture 249');
                await page.waitForFunction(()=>document.querySelectorAll('.iig-library-entity').length===1&&document.querySelector('.iig-library-entity')?.textContent.includes('Fixture 249'));
                const work=await page.evaluate(()=>historyReads);
                benchmarks.push({mode,kind,entries:300,generationsPerEntry:48,historyReadsDuringSearch:work});
                assert.equal(work,0,kind+': searching names must not traverse generation histories');
                assert.equal(await search.evaluate(element=>document.activeElement===element),true);
                assert.equal(await page.locator('.iig-library-entity strong').textContent(),'Fixture 249');
                await click('.iig-library-entity');
                const description=page.locator('.iig-library-primary-description');await description.fill('edited fixture');
                assert.equal(await description.evaluate(element=>document.activeElement===element),true);
                assert.equal(await page.evaluate(kind=>app.settings.characterReferenceLibrary[kind==='user'?'users':'characters']['avatar:fixture-249.png'].primary.description,kind),'edited fixture');
                assert.equal(await page.evaluate(()=>context.characterId),0);
                if(mode==='desktop'&&kind==='char'){
                    await page.locator('.iig-library-generation-gallery').scrollIntoViewIfNeeded();
                    await page.waitForFunction(()=>[...document.querySelectorAll('.iig-library-generation-item img')].every(image=>image.src.startsWith('blob:')&&image.complete&&image.naturalWidth));
                    const created=await page.evaluate(async()=>{
                        const original=URL.createObjectURL;let count=0;URL.createObjectURL=function(...args){count++;return original.apply(this,args);};
                        try{for(let i=0;i<5;i++){document.querySelector('.iig-library-generation-item img').click();await new Promise(r=>setTimeout(r,100));document.querySelector('.iig-lightbox-close').click();await new Promise(r=>setTimeout(r,150));}return count;}
                        finally{URL.createObjectURL=original;}
                    });
                    assert.ok(created<=4,'viewing must reuse the 48 visible previews');
                    checks.push('desktop: gallery previews survive repeated viewer sessions without re-encoding');
                }
                checks.push(mode+': '+kind+' search reads metadata only; selected editor stays editable without switching chat');
            }
            await page.locator('#iig_characters_section').evaluate(section=>section.closest('details').open=false);
            await page.waitForTimeout(100);
            assert.deepEqual(errors,[]);
            await context.close();
        }
        assert.deepEqual(errors,[]);writeFileSync(path.join(artifacts,'report.json'),JSON.stringify({passed:true,engine,checks,errors,benchmarks},null,2));console.log(JSON.stringify({passed:true,checks,artifacts},null,2));
    }catch(error){if(page&&!page.isClosed())await page.screenshot({path:path.join(artifacts,'failure.png')});writeFileSync(path.join(artifacts,'report.json'),JSON.stringify({passed:false,checks,errors,benchmarks,error:String(error)},null,2));throw error;}
    finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
