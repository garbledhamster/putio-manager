const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture(verify, save) {
  const source = fs.readFileSync('dist/ui/renderer.js', 'utf8');
  const start = source.indexOf('function clearProviderButton(');
  const end = source.indexOf('async function selectSettingsEngine(', start);
  assert.ok(start >= 0 && end > start);
  const notices = [];
  const context = {
    state: {target:{mode:'remote',status:'connected'},providerVerificationSupported:true,mediaProviders:{metadata:true,subtitles:true}},
    engineGeneration: 1, providerCheckRevision: 0, providerSavePending: false, providerChecks: {}, current:'settings', settingsTab:'connections',
    api: {verifyMediaProvider:verify, saveMediaProviders:save},
    node(tag, text='') { return {tag,textContent:text,children:[],setAttribute(){},append(...items){this.children.push(...items);}}; },
    button(label,id,click) { return {label,id,click,disabled:false}; },
    refreshSettings(){}, showNotice(value){notices.push(value);},
    run: async fn => fn(),
  };
  vm.runInNewContext(source.slice(start,end) + '\nglobalThis.controls = {providerStatus,clearProviderButton};', context);
  return {...context.controls,context,notices};
}
const settle = () => new Promise(resolve => setImmediate(resolve));
test('provider checks distinguish saved, verified, failed and offline without displaying diagnostics', async () => {
  let calls = 0;
  const ui = fixture(async () => ++calls === 1 ? {verified:true,message:'SECRET_DIAGNOSTIC'} : {verified:false,message:'SECRET_DIAGNOSTIC'}, async () => ({}));
  let row = ui.providerStatus('tmdb','TMDB',true);
  assert.match(row.children[0].textContent,/Saved/); row.children[1].click(); await settle();
  row = ui.providerStatus('tmdb','TMDB',true); assert.match(row.children[0].textContent,/Live verified/);
  row.children[1].click(); await settle();
  row = ui.providerStatus('tmdb','TMDB',true); assert.match(row.children[0].textContent,/Check failed/); assert.match(row.children[1].label,/Retry/);
  assert.ok(!JSON.stringify(row).includes('SECRET_DIAGNOSTIC'));
  ui.context.state.target.status='error'; assert.equal(ui.providerStatus('tmdb','TMDB',true).children[1].disabled,true);
});
test('clear targets only the chosen credential and acknowledges an active engine credential', async () => {
  const calls = [];
  const ui = fixture(async () => ({}), async input => {calls.push(input); return {mediaProviders:{metadata:true,subtitles:true}};});
  ui.clearProviderButton('tmdb').click(); await settle();
  assert.equal(JSON.stringify(calls), JSON.stringify([{tmdbToken:''}]));
  assert.match(ui.notices[0],/engine-configured credential is still active/);
});

test('provider checks remain unavailable until an in-flight credential save completes', () => {
  const ui = fixture(async () => ({verified:true}), async () => ({}));
  ui.context.providerSavePending = true;
  assert.equal(ui.providerStatus('tmdb','TMDB',true).children[1].disabled,true);
  assert.equal(ui.clearProviderButton('tmdb').disabled,true);
  ui.context.providerSavePending = false;
  assert.equal(ui.providerStatus('tmdb','TMDB',true).children[1].disabled,false);
});
