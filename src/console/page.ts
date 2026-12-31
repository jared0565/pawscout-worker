// Subresource Integrity note:
// app-bridge.js is loaded WITHOUT SRI deliberately - it is EVERGREEN and Shopify
// ships updates continuously; an `integrity` hash would break it on the next update
// (Shopify's own guidance). App Bridge v4 exposes a global `shopify` and reads the
// API key from the <meta name="shopify-api-key"> tag, which MUST appear before the
// script. `host` is read from the URL by App Bridge itself - no createApp needed.
//
// Theme note: this renders inside Shopify admin's iframe, which is usually DARK (admin
// dark mode follows the OS color-scheme). The console must feel native, not alien - so
// it defaults to a DARK palette congruent with Polaris dark, and flips to LIGHT only
// when the environment prefers light (`@media (prefers-color-scheme: light)`). Colors
// are explicit in BOTH modes - never inherit, or text washes out. Keep both palettes in
// sync: every --token defined in :root must have a light counterpart in the media query.
//
// Feedback note: this app renders inside Shopify admin's cross-origin iframe, where
// window.alert()/confirm() are silently blocked. ALL user feedback must be inline
// (writing into DOM elements) - never alert(). Do not reintroduce alert() here.
//
// Structure note (Phase 1 shell / Phase 2 inbox / Phase 3 glance): this file is
// the COMPOSER - the shared <style> block and the single inline <script> live
// here, while the card markup lives in ./views/*.ts fragments, the rail/router
// in ./shell.ts, and the view-specific browser JS + CSS in ./inbox-js.ts +
// ./views/inbox.ts and ./glance-js.ts + ./views/glance.ts (composed below:
// inboxCss then glanceCss after shellCss; inboxJs then glanceJs before the init
// calls). All six views exist in the DOM at once; the hash router only toggles
// .active, so every getElementById below works regardless of the active view.

import { inboxView, inboxCss } from './views/inbox';
import { inboxJs } from './inbox-js';
import { answersView, answersCss } from './views/answers';
import { answersJs } from './answers-js';
import { glanceView, glanceCss } from './views/glance';
import { glanceJs } from './glance-js';
import { auditJs } from './audit-js';
import { partnersJs } from './partners-js';
import { catalogView } from './views/catalog';
import { opsView } from './views/ops';
import { auditView, auditCss } from './views/audit';
import { partnersView, partnersCss } from './views/partners';
import { campaignsJs } from './campaigns-js';
import { campaignsView, campaignsCss } from './views/campaigns';
import { eventsView, eventsCss } from './views/events';
import { eventsJs } from './events-js';
import { trafficJs } from './traffic-js';
import { trafficView, trafficCss } from './views/traffic';
import { profitJs } from './profit-js';
import { profitView, profitCss } from './views/profit';
import { blogJs } from './blog-js';
import { blogView, blogCss } from './views/blog';
import { settingsView, settingsCss } from './views/settings';
import { helpView, helpCss } from './views/help';
import { railHtml, routerJs, shellCss } from './shell';
export function consolePage(apiKey: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="shopify-api-key" content="${apiKey}">
<meta name="color-scheme" content="dark light">
<script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>
<style>
  /* DARK always - forced regardless of OS preference. The merchant reported light
     sensitivity ("having problem looking at bright screens"), so the old
     prefers-color-scheme:light palette (white --surface was the glare source) was
     removed; the console never renders the bright theme now. */
  :root{
    color-scheme:dark;
    --bg:#1a1a1a; --surface:#2a2a2b; --ink:#e3e3e3; --subdued:#a8abb0;
    --border:#444748; --accent:#e3e3e3; --accent-ink:#1a1a1a;
    --ok-bg:#11331f; --ok-ink:#8fe0a6; --no-bg:#3a1714; --no-ink:#f4a39c;
    --field:#1a1a1a; --field-border:#6a6e73; --code-bg:#1a1a1a; --shadow:rgba(0,0,0,.3);
  }
  *{box-sizing:border-box}
  body{
    margin:0; padding:24px; background:var(--bg); color:var(--ink);
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
    font-size:14px; line-height:1.5; -webkit-font-smoothing:antialiased;
  }
  .wrap{max-width:680px;margin:0 auto}
  header{margin-bottom:20px}
  h1{font-size:22px;margin:0 0 4px;color:var(--ink);font-weight:650}
  .sub{color:var(--subdued);margin:0;font-size:13px}
  .card{
    background:var(--surface); border:1px solid var(--border); border-radius:12px;
    padding:20px; margin-bottom:16px; box-shadow:0 1px 2px var(--shadow);
  }
  .card h2{font-size:15px;margin:0 0 14px;color:var(--ink);font-weight:600;display:flex;align-items:center;gap:8px}
  .step{
    display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;
    border-radius:50%;background:var(--accent);color:var(--accent-ink);font-size:12px;font-weight:600;flex:0 0 auto;
  }
  label{display:block;font-weight:550;color:var(--ink);margin:0 0 6px}
  input[type=text],input[type=number],select{
    width:100%; padding:9px 11px; border:1px solid var(--field-border); border-radius:8px;
    background:var(--field); color:var(--ink); font-size:14px; font-family:inherit;
  }
  input::placeholder{color:#8a8d91}
  input:focus,select:focus{outline:2px solid var(--accent);outline-offset:1px;border-color:var(--accent)}
  .combo{position:relative}
  .combo-menu{
    position:absolute; left:0; right:0; top:calc(100% + 4px); z-index:30;
    max-height:240px; overflow-y:auto; display:none;
    background:var(--field); border:1px solid var(--field-border); border-radius:8px;
    box-shadow:0 8px 24px rgba(0,0,0,.18);
  }
  .combo-menu.on{display:block}
  .combo-grp{padding:7px 11px 2px;font-size:11px;font-weight:600;color:var(--subdued);text-transform:uppercase;letter-spacing:.04em}
  .combo-opt{display:flex;justify-content:space-between;gap:10px;padding:7px 11px;font-size:14px;color:var(--ink);cursor:pointer}
  .combo-opt:hover,.combo-opt.active{background:var(--code-bg)}
  .combo-opt .cc{color:var(--subdued);font-size:12px}
  .combo-empty{padding:9px 11px;font-size:13px;color:var(--subdued)}
  .row{display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap}
  .row .grow{flex:1 1 160px}
  .row+.row{margin-top:10px}
  button{
    padding:9px 16px; border:0; border-radius:8px; background:var(--accent); color:var(--accent-ink);
    font-size:14px; font-weight:600; cursor:pointer; font-family:inherit; white-space:nowrap;
  }
  button:hover{filter:brightness(.94)}
  button:disabled{opacity:.55;cursor:default}
  button.ghost{background:transparent;color:var(--ink);border:1px solid var(--field-border)}
  button.ghost:hover{filter:none;background:var(--code-bg)}
  .msg{margin:10px 0 0;font-size:13px;min-height:18px}
  .bar{height:6px;background:var(--code-bg);border:1px solid var(--border);border-radius:999px;overflow:hidden;margin-top:10px;display:none}
  .bar.on{display:block}
  .bar i{display:block;height:100%;width:0;background:var(--ok-ink);border-radius:999px;transition:width .4s ease}
  .bar.pulse i{width:100%;animation:barpulse 1.2s ease-in-out infinite}
  @keyframes barpulse{0%,100%{opacity:.35}50%{opacity:1}}
  .badge{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600}
  .badge.ok{background:var(--ok-bg);color:var(--ok-ink)}
  .badge.no{background:var(--no-bg);color:var(--no-ink)}
  .msg.ok{color:var(--ok-ink)} .msg.no{color:var(--no-ink)} .msg.muted{color:var(--subdued)}
  .kv{display:grid;grid-template-columns:160px 1fr;gap:8px 16px;margin:0}
  .kv dt{color:var(--subdued)} .kv dd{margin:0;color:var(--ink);font-weight:550}
  ul.cols{list-style:none;padding:0;margin:8px 0 0}
  ul.cols li{padding:6px 0;border-top:1px solid var(--border)}
  ul.cols li:first-child{border-top:0}
  .muted{color:var(--subdued)}
  code{background:var(--code-bg);padding:1px 6px;border-radius:5px;font-size:12px;color:var(--ink)}
  hr{border:0;border-top:1px solid var(--border);margin:16px 0}
  .inbox-settings textarea{width:100%;min-height:80px;padding:9px 11px;border:1px solid var(--field-border);border-radius:8px;background:var(--field);color:var(--ink);font-size:13px;font-family:inherit;resize:vertical}
  .inbox-settings textarea:focus{outline:2px solid var(--accent);outline-offset:1px;border-color:var(--accent)}
  .toggle-wrap{display:flex;align-items:center;gap:8px;padding:8px 0}
  .toggle-wrap input[type=checkbox]{width:auto;cursor:pointer}
  .reply-mode{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;padding:12px 14px;margin:0 0 14px;border:1px solid var(--border);border-radius:10px;background:var(--code-bg)}
  .reply-mode.is-auto{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}
  .reply-mode__text{flex:1 1 240px;min-width:0}
  .reply-mode__state{font-weight:650}
  .reply-mode.is-auto .reply-mode__state{color:var(--accent)}
  .reply-mode__sw{display:flex;align-items:center;gap:8px;margin:0;cursor:pointer;white-space:nowrap}
  .reply-mode__sw input[type=checkbox]{width:auto;cursor:pointer}
  .agents-panel{margin:0 0 14px;padding:12px 14px;border:1px solid var(--border);border-radius:10px}
  .agents-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 0;border-top:1px solid var(--border)}
  .agents-row:first-of-type{border-top:0}
  .agents-row.is-disabled{opacity:.5}
${shellCss}
${inboxCss}
  .ibx-sup-table{width:100%;border-collapse:collapse;font-size:12px}
  .ibx-sup-table th,.ibx-sup-table td{border-bottom:1px solid var(--border);padding:6px;text-align:left;vertical-align:top}
  .ibx-sup-table input{width:100%;min-width:120px}
${answersCss}
${glanceCss}
${auditCss}
${partnersCss}
${campaignsCss}
${eventsCss}
${trafficCss}
${profitCss}
${blogCss}
${settingsCss}
${helpCss}</style>
</head><body>
${railHtml}
<main class="view" id="view-glance">
${glanceView}
</main>
<main class="view" id="view-inbox">
${inboxView}
</main>
<main class="view" id="view-answers">
${answersView}
</main>
<main class="view" id="view-catalog">
${catalogView}
</main>
<main class="view" id="view-ops">
${opsView}
</main>
<main class="view" id="view-audit">
${auditView}
</main>
<main class="view" id="view-partners">
${partnersView}
</main>
<main class="view" id="view-campaigns">
${campaignsView}
</main>
<main class="view" id="view-events">
${eventsView}
</main>
<main class="view" id="view-traffic">
${trafficView}
</main>
<main class="view" id="view-content">
${blogView}
</main>
<main class="view" id="view-profitability">
${profitView}
</main>
<main class="view" id="view-settings">
${settingsView}
</main>
<main class="view" id="view-help">
${helpView}
</main>

<script>
function el(id){ return document.getElementById(id); }
function setMsg(id,t,kind){ var n=el(id); if(!n) return; n.textContent=t; n.className='msg '+(kind||'muted'); }
function errText(e){ return e&&e.message?e.message:String(e); }
function esc(s){ return String(s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];}); }
async function token(){ return await shopify.idToken(); }
async function api(path,body,method){
  var t=await token();
  var m=method||'POST';
  var opts={method:m,headers:{'Authorization':'Bearer '+t}};
  if(m!=='GET'){ opts.headers['Content-Type']='application/json'; opts.body=JSON.stringify(body||{}); }
  var r=await fetch('/api'+path,opts);
  return r.json();
}
// AI models card. GET /api/models gives the menu built from OpenRouter's live
// feed (newest model per family, grouped by provider), the owner's menu
// settings, and the status of each saved slot. Fetched once and cached; a menu
// save invalidates it. A failed fetch resolves to an empty, unavailable menu, so
// the selects still show the saved models as "(current)" and nothing changes.
var modelMenuPromise=null;
function loadModelMenu(){
  if(!modelMenuPromise){
    modelMenuPromise=Promise.resolve().then(function(){ return api('/models',null,'GET'); }).then(function(r){
      if(!r||!r.ok) throw new Error('model list unavailable');
      return { groups:r.groups||[], feedAvailable:!!r.feedAvailable, feedStaleSince:r.feedStaleSince||null, selectedStatus:r.selectedStatus||{}, menu:r.menu||null };
    }).catch(function(){ modelMenuPromise=null; return { groups:[], feedAvailable:false, selectedStatus:{} }; });
  }
  return modelMenuPromise;
}
function invalidateModelMenu(){ modelMenuPromise=null; }
function providerLabel(id){
  var names={ 'anthropic':'Anthropic', 'openai':'OpenAI', 'google':'Google', 'x-ai':'xAI', 'deepseek':'DeepSeek', 'qwen':'Qwen',
    'moonshotai':'Moonshot (Kimi)', 'z-ai':'Z.ai', 'minimax':'MiniMax', 'mistralai':'Mistral' };
  return names[id]||id;
}
function fmtPrice(n){ return '$'+Number(n); }
// One optgroup per provider. The image and fallback selects pass vision=true, so
// a text-only model can never be chosen where an image must be read. A pinned
// model OpenRouter no longer offers is listed but cannot be newly selected.
function modelOptionsHtml(groups,vision){
  return (groups||[]).map(function(g){
    var opts=(g.entries||[]).filter(function(m){ return !vision||m.vision; }).map(function(m){
      if(!m.available) return '<option value="'+esc(m.slug)+'" disabled>'+esc(m.name)+' - pinned, unavailable on OpenRouter</option>';
      var price=(m.promptPriceM==null||m.completionPriceM==null)?'price n/a':(fmtPrice(m.promptPriceM)+'/M in · '+fmtPrice(m.completionPriceM)+'/M out');
      return '<option value="'+esc(m.slug)+'">'+esc(m.name)+' - '+price+(m.vision?' · 👁':'')+(m.retiresOn?' · retires '+esc(m.retiresOn):'')+(m.pinned?' · pinned':'')+'</option>';
    }).join('');
    return opts?'<optgroup label="'+esc(providerLabel(g.provider))+'">'+opts+'</optgroup>':'';
  }).join('');
}
// The effort levels a slot can run: the model's, intersected with the
// fallback's (the fallback runs at the effort of the slot it backs), in a fixed
// order. "Model default" sends nothing. fallbackEfforts is null with no fallback.
function effortOptionsHtml(efforts,defaultEffort,fallbackEfforts){
  var order=['max','xhigh','high','medium','low','minimal','none'];
  var html='<option value="">Model default'+(order.indexOf(defaultEffort)>=0?' ('+defaultEffort+')':'')+'</option>';
  order.forEach(function(e){
    if((efforts||[]).indexOf(e)<0) return;
    if(fallbackEfforts&&fallbackEfforts.indexOf(e)<0) return;
    html+='<option value="'+e+'">'+(e==='none'?'Off':e)+'</option>';
  });
  return html;
}
// A held save, in words. A cleared slot runs the system default model, which
// is the model held (h.cleared); a fallback set where none was is priced
// against the system default, since there is no current fallback (h.newFallback).
function heldMessage(h,slotLabel){
  // An effort raise (spec 5.11): the slot will think more than it did, and
  // thinking is billed as output tokens. from is null when the old level is unknown.
  if(h.kind==='effort'){
    var ef=h.effort||{}, lv=function(x){ return x==='none'?'off':x; };
    var to=lv(ef.to)+(ef.toDefault?' (the model default)':'');
    var tail=', and thinking is billed as output tokens'+(h.completionPriceM!=null?' ('+fmtPrice(h.completionPriceM)+'/M out)':'')+'. Save anyway?';
    if(ef.from) return 'Raising the '+slotLabel+' effort on '+h.name+' from '+lv(ef.from)+(ef.fromDefault?' (the model default)':'')+' to '+to+' makes each call think longer'+tail;
    return 'Setting the '+slotLabel+' effort on '+h.name+' to '+to+' can make each call think longer'+tail;
  }
  var known=h.promptPriceM!=null&&h.completionPriceM!=null;
  var prices=known?fmtPrice(h.promptPriceM)+'/M in, '+fmtPrice(h.completionPriceM)+'/M out':'';
  var x=h.ratio==null?null:(h.ratio>=10?Math.round(h.ratio):Math.round(h.ratio*10)/10);
  var who=h.cleared?'Clearing the '+slotLabel+' slot makes it run the system default model, '+h.name+', which':h.name;
  // Spec 5.11: a ratio weighted by the shop's own input/output mix says so.
  var use=h.basis==='usage'?' at your last 30 days of usage':'';
  if(!known) return who+' has no listed price on OpenRouter. Save anyway?';
  if(h.newFallback){
    return 'No fallback model is set now, so '+h.name+' ('+prices+') is compared with the system default model'
      +(x!=null?': it costs about '+x+'x that'+use+'.':', which has no known price.')+' Save anyway?';
  }
  if(x!=null) return who+' costs about '+x+'x your current '+slotLabel+' model'+use+' ('+prices+'). Save anyway?';
  return who+' costs '+prices+', and the current '+slotLabel+' model has no known price to compare. Save anyway?';
}
// Preserve a saved slug not in the curated list as a selected option, so
// converting free-text → dropdown never silently changes a tenant's config.
function setSelectValue(id,slug){
  if(!slug) return;
  var s=el(id); if(!s) return;
  var has=false; for(var i=0;i<s.options.length;i++){ if(s.options[i].value===slug){ has=true; break; } }
  if(!has){ var o=document.createElement('option'); o.value=slug; o.textContent=slug+' (current)'; s.insertBefore(o,s.options[0]||null); }
  s.value=slug;
}
async function setModelSelect(id,slug,opts,m){
  opts=opts||{};
  m=m||await loadModelMenu();
  var e=el(id); if(!e) return;
  var html=modelOptionsHtml(m.groups,!!opts.vision);
  if(opts.blank) html='<option value="">'+esc(opts.blank)+'</option>'+html;
  e.innerHTML=html;
  setSelectValue(id,slug);
}
// The saved selection (from /api/status), and whether the selects have been
// filled. Until they are, a save sends the saved selection, so a Catalog
// "Save AI" made early can never read as clearing the models.
var storedModels={image:'',text:'',fallback:'',imageEffort:'',textEffort:''};
var modelsReady=false;
var currentMenu=null;
function selVal(id){ return (el(id)&&el(id).value)||''; }
function currentModelVals(){
  return { image:selVal('mdl-image'), text:selVal('mdl-text'), fallback:selVal('mdl-fallback'), imageEffort:selVal('mdl-image-effort'), textEffort:selVal('mdl-text-effort') };
}
// A model's efforts: from its menu entry, else from the saved slot status (an
// off-menu "(current)" model). null when unknown.
function effortInfo(m,slug){
  if(!slug) return null;
  for(var i=0;i<(m.groups||[]).length;i++){
    var es=m.groups[i].entries||[];
    for(var j=0;j<es.length;j++){ if(es[j].slug===slug) return { efforts:es[j].efforts||[], defaultEffort:es[j].defaultEffort||null }; }
  }
  var st=m.selectedStatus||{};
  var slots=['image','text','fallback'];
  for(var k=0;k<slots.length;k++){ var s=st[slots[k]]; if(s&&s.slug===slug) return { efforts:s.efforts||[], defaultEffort:s.defaultEffort||null }; }
  return null;
}
// Rebuild one effort select. A saved effort the model no longer offers stays
// selected, marked "(not offered)", while the slot and fallback are unchanged,
// so a save that does not touch it keeps it; after a model change it resets to
// the model default. With the model list down nothing is known about efforts,
// so a kept effort is marked "(saved)" instead. m is the menu fillModels read.
async function fillEffort(slot,keep,m){
  m=m||await loadModelMenu();
  var sel=el('mdl-'+slot+'-effort'); if(!sel) return;
  var slug=selVal('mdl-'+slot), fb=selVal('mdl-fallback');
  var own=effortInfo(m,slug), fbi=fb?effortInfo(m,fb):null;
  var want=(keep!==undefined)?keep:sel.value;
  sel.innerHTML=effortOptionsHtml(own?own.efforts:[], own?own.defaultEffort:null, fbi?fbi.efforts:null);
  if(!want) return;
  var has=false; for(var i=0;i<sel.options.length;i++){ if(sel.options[i].value===want){ has=true; break; } }
  if(!has){
    var unchanged=slug===storedModels[slot]&&fb===storedModels.fallback&&want===storedModels[slot+'Effort'];
    if(!unchanged) return;
    var o=document.createElement('option'); o.value=want; o.textContent=want+(m.feedAvailable?' (not offered)':' (saved)'); sel.appendChild(o);
  }
  sel.value=want;
}
function renderFallbackHint(){
  var n=el('llm-fallback-hint'); if(!n) return;
  var fb=selVal('mdl-fallback'), same=!!fb&&fb===selVal('mdl-text');
  n.textContent=same?'Fallback is the same as the text model, so there is no second model to switch to.':'';
  n.style.display=same?'':'none';
}
function renderModelsWarn(m){
  var n=el('llm-models-warn'); if(!n) return;
  var lines=[], labels={image:'Image',text:'Text',fallback:'Fallback'};
  if(!m.feedAvailable) lines.push('Model list unavailable right now. Saved models stay as they are; a changed model can be saved once the list is back.');
  else if(m.feedStaleSince) lines.push('The live model list from OpenRouter is unavailable right now, so this is the last good copy, from '+m.feedStaleSince+'. Saved models stay as they are, and a changed model is still live-tested before it saves.');
  ['image','text','fallback'].forEach(function(s){
    var st=(m.selectedStatus||{})[s]; if(!st) return;
    // A blank slot runs the system default model: say so, since the owner
    // never chose that model by name.
    var who=st.systemDefault?labels[s]+' (blank, runs the system default)':labels[s];
    var act=st.systemDefault?' Pick a model for this slot.':' Pick a replacement.';
    if(st.state==='delisted') lines.push(who+': '+st.slug+' is no longer offered by OpenRouter.'+act);
    else if(st.state==='retiring') lines.push(who+': '+st.slug+' retires on '+st.retiresOn+'.'+act);
    if(st.effortSupported===false) lines.push(who+': the saved effort is no longer offered by this model or its fallback, and OpenRouter may refuse these calls. Pick another effort.');
  });
  n.innerHTML=lines.map(function(t){ return '<div>'+esc(t)+'</div>'; }).join('');
  n.style.display=lines.length?'':'none';
}
function menuButton(act,v,label){
  return '<button type="button" class="ghost mdl-mini" data-act="'+act+'" data-v="'+esc(v)+'" onclick="menuAct(this)">'+label+'</button>';
}
function renderMenuPanel(m){
  var body=el('mdl-menu-body'); if(!body) return;
  currentMenu=m.menu||null;
  if(!currentMenu){ body.innerHTML='<p class="muted">Model list unavailable right now, so the menu cannot be changed.</p>'; return; }
  var chips=currentMenu.providers.map(function(p){ return '<span class="mdl-chip">'+esc(providerLabel(p))+' '+menuButton('rmprov',p,'Remove')+'</span>'; }).join('');
  var groups=(m.groups||[]).map(function(g){
    return '<div class="mdl-group"><div class="mdl-head">'+esc(providerLabel(g.provider))+'</div>'+(g.entries||[]).map(function(e){
      return '<div class="mdl-entry"><span>'+esc(e.name)+' <span class="muted">'+esc(e.slug)+'</span></span>'+(e.pinned?'<span class="muted">pinned</span>':menuButton('hide',e.slug,'Hide'))+'</div>';
    }).join('')+'</div>';
  }).join('');
  function list(items,act,label){
    return items.length?items.map(function(s){ return '<div class="mdl-entry"><span>'+esc(s)+'</span>'+menuButton(act,s,label)+'</div>'; }).join(''):'<div class="muted">None</div>';
  }
  body.innerHTML='<div class="mdl-head">Providers</div><div>'+chips+'</div>'
    +'<div class="mdl-head">On the menu</div>'+(groups||'<div class="muted">Nothing listed.</div>')
    +'<div class="mdl-head">Hidden</div>'+list(currentMenu.hides,'unhide','Unhide')
    +'<div class="mdl-head">Pinned</div>'+list(currentMenu.pins,'unpin','Unpin');
}
// Fill the three model selects, then the effort selects, the fallback hint, the
// status lines and the menu panel, all from ONE menu read: a failed read resets
// the cached promise, so a second read in the same fill could refetch and mix
// an empty select with a full panel.
async function fillModels(v){
  var m=await loadModelMenu();
  await Promise.all([
    setModelSelect('mdl-image', v.image, {vision:true, blank:'- system default'}, m),
    setModelSelect('mdl-text', v.text, {blank:'- system default'}, m),
    setModelSelect('mdl-fallback', v.fallback, {vision:true, blank:'- none'}, m)
  ]);
  await fillEffort('image', v.imageEffort||'', m);
  await fillEffort('text', v.textEffort||'', m);
  modelsReady=true;
  renderFallbackHint();
  renderModelsWarn(m);
  renderMenuPanel(m);
}
function onModelChange(which){
  if(heldSave){ heldSave=null; setMsg('llm-models-msg','','muted'); }
  if(which!=='text') fillEffort('image');
  if(which!=='image') fillEffort('text');
  renderFallbackHint();
}
// Every menu change POSTs the whole block, then reloads the menu and refills the
// selects with what is currently chosen in them.
async function menuSave(next){
  setMsg('mdl-menu-msg','Saving…','muted');
  try{
    var r=await api('/models/menu',next);
    if(!r.ok){ setMsg('mdl-menu-msg','Failed: '+(r.error||'unknown error'),'no'); return; }
    setMsg('mdl-menu-msg','Saved ✓','ok');
    invalidateModelMenu();
    await fillModels(currentModelVals());
  }catch(e){ setMsg('mdl-menu-msg','Failed: '+errText(e),'no'); }
}
function menuCopy(){ return { providers:currentMenu.providers.slice(), pins:currentMenu.pins.slice(), hides:currentMenu.hides.slice() }; }
function menuAct(b){
  if(!currentMenu){ setMsg('mdl-menu-msg','Menu settings are unavailable right now.','no'); return; }
  var a=b.getAttribute('data-act'), v=b.getAttribute('data-v'), n=menuCopy();
  function drop(arr){ return arr.filter(function(x){ return x!==v; }); }
  if(a==='rmprov') n.providers=drop(n.providers);
  else if(a==='hide'){ if(n.hides.indexOf(v)<0) n.hides.push(v); }
  else if(a==='unhide') n.hides=drop(n.hides);
  else if(a==='unpin') n.pins=drop(n.pins);
  menuSave(n);
}
function menuAddProvider(){
  if(!currentMenu){ setMsg('mdl-menu-msg','Menu settings are unavailable right now.','no'); return; }
  var v=selVal('mdl-provider-add').trim().toLowerCase(); if(!v) return;
  var n=menuCopy(); if(n.providers.indexOf(v)<0) n.providers.push(v);
  el('mdl-provider-add').value='';
  menuSave(n);
}
function menuPin(){
  if(!currentMenu){ setMsg('mdl-menu-msg','Menu settings are unavailable right now.','no'); return; }
  var v=selVal('mdl-pin').trim(); if(!v) return;
  var n=menuCopy(); if(n.pins.indexOf(v)<0) n.pins.push(v);
  el('mdl-pin').value='';
  menuSave(n);
}
function renderStatus(s){
  var g=s.gates||{}; var p=s.pricing||{};
  var rows=''
    +'<dt>CJ supplier</dt><dd><span class="badge '+(s.cjConnected?'ok':'no')+'">'+(s.cjConnected?'Connected':'Not connected')+'</span></dd>'
    +'<dt>Popularity floor</dt><dd>'+esc(g.popularityFloor)+'</dd>'
    +'<dt>Price range</dt><dd>$'+esc(g.priceMin)+' - $'+esc(g.priceMax)+'</dd>'
    +'<dt>Relevance</dt><dd>'+esc(g.relevance)+'</dd>'
    +'<dt>Target count</dt><dd>'+esc(s.target)+'</dd>'
    +'<dt>Pricing</dt><dd>'+esc(p.multiplier)+'× (floor '+esc(p.floor)+'×, min £'+esc(p.minMarginGbp)+(p.maxMarginGbp!=null?', cap £'+esc(p.maxMarginGbp):'')+')</dd>'
    +(function(){ var a=s.addons||{}; return '<dt>Add-on lane</dt><dd>'+(a.enabled?('$'+esc(a.priceMinUsd)+' - $'+esc(a.priceMaxUsd)+' · pool '+esc(a.poolSize)+' · '+(a.suppressFromBrowse?'hidden':'visible')):'Off')+'</dd>'; })();
  var cm=s.collectionMap||{}; var keys=Object.keys(cm);
  var cols = keys.length
    ? keys.map(function(k){ var v=cm[k]||{}; return '<li><strong>'+esc(v.handle||k)+'</strong> <span class="muted">← tag</span> <code>'+esc(v.tag)+'</code></li>'; }).join('')
    : '<li class="muted">No collections mapped</li>';
  el('status').innerHTML='<dl class="kv">'+rows+'</dl><hr><div class="muted" style="font-weight:550;color:var(--ink)">Collection map</div><ul class="cols">'+cols+'</ul>';
}
// Forms are populated from the server exactly once - refresh() after a save
// must not clobber fields the merchant is still editing.
var formsPopulated=false;
function populateForms(s){
  if(formsPopulated) return; formsPopulated=true;
  var g=s.gates||{};
  if(g.popularityFloor!=null) el('pf').value=g.popularityFloor;
  if(g.priceMin!=null) el('pmin').value=g.priceMin;
  if(g.priceMax!=null) el('pmax').value=g.priceMax;
  if(g.relevance) el('rel').value=g.relevance;
  if(s.target!=null) el('tgt').value=s.target;
  var p=s.pricing||{};
  if(p.multiplier!=null) el('pmult').value=p.multiplier;
  if(p.floor!=null) el('pfloor').value=p.floor;
  if(p.minMarginGbp!=null) el('pmm').value=p.minMarginGbp;
  if(p.maxMarginGbp!=null) el('pmaxm').value=p.maxMarginGbp;
  if(p.fxUsdToGbp!=null) el('pfx').value=p.fxUsdToGbp;
  if(p.fxBufferPct!=null) el('pfxb').value=p.fxBufferPct;
  var l=s.llm||{};
  var mm=(l.models||{});
  storedModels={ image:mm.image||'', text:mm.text||'', fallback:mm.fallback||'', imageEffort:mm.imageEffort||'', textEffort:mm.textEffort||'' };
  fillModels(storedModels);
  if(l.scoreThreshold!=null) el('llmthresh').value=l.scoreThreshold;
  if(l.enabled!=null) el('llmon').value=String(l.enabled);
  var a=s.addons||{};
  if(a.priceMinUsd!=null) el('addmin').value=a.priceMinUsd;
  if(a.priceMaxUsd!=null) el('addmax').value=a.priceMaxUsd;
  if(a.poolSize!=null) el('addpool').value=a.poolSize;
  if(a.enabled!=null) el('addon').value=String(a.enabled);
  if(a.suppressFromBrowse!=null) el('addvis').value=String(a.suppressFromBrowse);
  if(s.gbFreeUkLive!=null) el('gb-free-uk-chk').checked=!!s.gbFreeUkLive;
  setGbStatus(s.gbWarehousedCount, s.gbFreeUkLive);
  var cm=s.collectionMap||{};
  el('maprows').textContent='';
  Object.keys(cm).forEach(function(k){ var v=cm[k]||{}; addMapRow(v.handle||k, v.tag||''); });
}
function addMapRow(handle,tag){
  var row=document.createElement('div'); row.className='row maprow';
  function field(ph,val){
    var d=document.createElement('div'); d.className='grow';
    var i=document.createElement('input'); i.type='text'; i.placeholder=ph; i.value=val;
    i.spellcheck=false; i.autocomplete='off';
    d.appendChild(i); row.appendChild(d); return i;
  }
  field('collection handle (e.g. pet-toys)',handle);
  field('supplier tag (e.g. cj-pet-toys)',tag);
  var rm=document.createElement('button'); rm.className='ghost'; rm.type='button'; rm.textContent='Remove';
  rm.onclick=function(){ row.remove(); };
  row.appendChild(rm);
  el('maprows').appendChild(row);
}
async function refresh(){
  try{
    var s=await api('/status');
    renderStatus(s);
    populateForms(s);
    setMsg('cjstatus', s.cjConnected?'Connected ✓':'Not connected - enter your CJ API key above.', s.cjConnected?'ok':'muted');
  }catch(e){
    el('status').innerHTML='<p class="msg no">Could not load configuration: '+esc(errText(e))+'</p>';
    setMsg('cjstatus','Could not reach PawScout. Reload the page.','no');
  }
}
// --- System states register: live truth table of every switch (never a copy) ---
function sysChip(st){
  if(st.on===true) return '<span class="badge ok">'+esc(st.value)+'</span>';
  if(st.on===false) return '<span class="badge no">'+esc(st.value)+'</span>';
  return '<strong>'+esc(st.value)+'</strong>';
}
async function loadSystemStates(){
  var box=el('sys-states'); if(!box) return;
  box.innerHTML='<p class="muted">Reading live state…</p>';
  try{
    var r=await api('/system-states',{});
    if(!r.ok){ box.innerHTML='<p class="msg no">Could not load the register: '+esc(r.error||'unknown error')+'</p>'; return; }
    var h='';
    for(var g=0;g<r.groups.length;g++){
      var grp=r.groups[g];
      h+='<div class="sys-group">'+esc(grp.title)+'</div>';
      for(var i=0;i<grp.states.length;i++){
        var st=grp.states[i];
        h+='<div class="sys-row">'
          +'<span class="sys-label">'+esc(st.label)+'</span>'
          +'<span class="sys-val">'+sysChip(st)+'</span>'
          +'<span class="sys-detail">'+(st.detail?esc(st.detail):'')
          +'<code class="sys-src">'+esc(st.source)+'</code></span>'
          +'</div>';
      }
    }
    h+='<p class="muted" style="font-size:11.5px;margin:10px 0 0">Checked '+esc(String(r.checkedAt||'').replace('T',' ').slice(0,16))+' UTC, read live from the enforcing stores.</p>';
    box.innerHTML=h;
  }catch(e){ box.innerHTML='<p class="msg no">Could not load the register: '+esc(errText(e))+'</p>'; }
}
// --- AI spend ledger: the daily expense record of every AI call (task x model) ---
async function loadLlmUsage(){
  var box=el('llm-usage'); if(!box) return;
  box.innerHTML='<p class="muted">Loading…</p>';
  try{
    var r=await api('/llm/usage',{});
    if(!r.ok){ box.innerHTML='<p class="msg no">Could not load the ledger: '+esc(r.error||'unknown error')+'</p>'; return; }
    if(!r.rows||!r.rows.length){ box.innerHTML='<p class="muted">No AI calls in the last 14 days.</p>'; return; }
    var order=[]; var groups={};
    for(var i=0;i<r.rows.length;i++){
      var x=r.rows[i];
      if(!groups[x.day]){ groups[x.day]=[]; order.push(x.day); }
      groups[x.day].push(x);
    }
    var h=''; var grand=0;
    for(var g=0;g<order.length;g++){
      var d=order[g]; var rows=groups[d]; var total=0; var body='';
      for(var j=0;j<rows.length;j++){
        var row=rows[j]; total+=Number(row.cost_usd)||0;
        body+='<div class="spend-row"><span class="spend-task">'+esc(row.task)+'</span><span class="spend-model">'+esc(row.model)+'</span><span class="spend-num">'+esc(row.calls)+'</span><span class="spend-num">$'+esc(Number(row.cost_usd).toFixed(4))+'</span></div>';
      }
      grand+=total;
      h+='<div class="spend-day"><span>'+esc(d)+'</span><span class="spend-total">$'+esc(total.toFixed(4))+'</span></div>'
        +'<div class="spend-row spend-head"><span>function</span><span>model</span><span class="spend-num">calls</span><span class="spend-num">cost</span></div>'
        +body;
    }
    h+='<p class="muted" style="margin-top:10px">14-day total: <strong>$'+esc(grand.toFixed(2))+'</strong></p>';
    box.innerHTML=h;
  }catch(e){ box.innerHTML='<p class="msg no">Could not load the ledger: '+esc(errText(e))+'</p>'; }
}
async function loadInsights(){
  try{
    var r=await api('/insights');
    var html='';
    var cats=(r&&r.categories)||[];
    if(cats.length){
      html+='<div class="muted" style="font-weight:550;color:var(--ink)">Category fill (store / warehouse)</div><ul class="cols">'
        +cats.map(function(c){
          var low=Number(c.imported)<Number(c.floor);
          return '<li><strong>'+esc(c.key)+'</strong> <span class="badge '+(low?'no':'ok')+'">'+esc(c.imported)+' / '+esc(c.target)+' listed</span> <span class="muted">· floor '+esc(c.floor)+' · warehouse '+esc(c.warehouse)+'</span></li>';
        }).join('')+'</ul><hr>';
    }
    var ks=(r&&r.keywords)||[];
    if(ks.length){
      html+='<div class="muted" style="font-weight:550;color:var(--ink)">Top searches - 30 days</div><ul class="cols">'
        +ks.map(function(k){
          var fill=(Number(k.avg_store_hits)+Number(k.avg_ghost_hits)).toFixed(1);
          return '<li><strong>'+esc(k.keyword_norm)+'</strong> <span class="muted">· '+esc(k.searches)+' searches · avg fill</span> <code>'+esc(fill)+'</code></li>';
        }).join('')+'</ul>';
    }
    if(r&&r.llmSpend&&r.llmSpend.calls>0){
      html+='<p class="muted" style="margin-top:10px">AI curation: '+esc(r.llmSpend.calls)+' calls · $'+esc(Number(r.llmSpend.costUsd).toFixed(4))+' (30 days)</p>';
    }
    el('insights').innerHTML=html||'<p class="muted">No storefront searches hit the backfill yet.</p>';
  }catch(e){
    el('insights').innerHTML='<p class="muted">Insights unavailable.</p>';
  }
}
async function connectCj(){
  var btn=el('cjbtn'); btn.disabled=true; setMsg('cjstatus','Connecting…','muted');
  try{
    var key=el('cj').value.trim();
    if(!key){ setMsg('cjstatus','Enter your CJ API key first.','no'); return; }
    var r=await api('/connect-cj',{apiKey:key});
    if(r.ok){ el('cj').value=''; setMsg('cjstatus','Connected ✓','ok'); refresh(); }
    else { setMsg('cjstatus','Failed: '+(r.error||'unknown error'),'no'); }
  }catch(e){ setMsg('cjstatus','Failed: '+errText(e),'no'); }
  finally{ btn.disabled=false; }
}
async function saveGates(){
  setMsg('gatesmsg','Saving…','muted');
  try{
    var r=await api('/gates',{
      popularityFloor:Number(el('pf').value),
      priceMin:Number(el('pmin').value),
      priceMax:Number(el('pmax').value),
      relevance:el('rel').value,
      target:Number(el('tgt').value)
    });
    if(r.ok){ setMsg('gatesmsg','Saved ✓','ok'); refresh(); }
    else setMsg('gatesmsg','Failed: '+(r.error||'unknown error'),'no');
  }catch(e){ setMsg('gatesmsg','Failed: '+errText(e),'no'); }
}
async function savePricing(){
  setMsg('pricingmsg','Saving…','muted');
  try{
    var body={
      multiplier:Number(el('pmult').value),
      floor:Number(el('pfloor').value),
      minMarginGbp:Number(el('pmm').value),
      fxUsdToGbp:Number(el('pfx').value),
      fxBufferPct:Number(el('pfxb').value)
    };
    // Optional margin cap: blank input = no cap (the field is omitted, and the
    // server clears any stored cap because the payload replaces pricing wholesale).
    var mx=el('pmaxm').value;
    if(mx!=='') body.maxMarginGbp=Number(mx);
    var r=await api('/pricing',body);
    if(r.ok){ setMsg('pricingmsg','Saved ✓','ok'); refresh(); }
    else setMsg('pricingmsg','Failed: '+(r.error||'unknown error'),'no');
  }catch(e){ setMsg('pricingmsg','Failed: '+errText(e),'no'); }
}
// saveLlm serves TWO buttons in different views (Catalog "Save AI" -> #llmmsg,
// Settings "Save AI models" -> #llm-models-msg), so the confirmation is written
// to both message slots - whichever view the merchant clicked in shows it.
function llmMsg(t,kind){ setMsg('llmmsg',t,kind); setMsg('llm-models-msg',t,kind); }
// confirm is true only from the "Save anyway" button: a change that makes a slot
// more than 3x as expensive comes back as a 409 listing the held slots, and is
// saved only once the owner confirms it (confirm() is blocked in the admin iframe).
// "Save anyway" re-sends exactly the save that was held, never the selects as
// they are now; changing a model drops the hold (onModelChange).
var heldSave=null;
async function saveLlm(confirm){
  var payload;
  if(confirm===true&&heldSave){
    payload={ enabled:heldSave.enabled, scoreThreshold:heldSave.scoreThreshold, models:heldSave.models, confirmCost:true };
  } else {
    var v=modelsReady?currentModelVals():storedModels;
    payload={
      enabled:el('llmon').value==='true',
      scoreThreshold:Number(el('llmthresh').value),
      models:{ image:v.image, text:v.text, fallback:v.fallback, imageEffort:v.imageEffort, textEffort:v.textEffort },
      confirmCost:false
    };
  }
  heldSave=null;
  var mv=payload.models;
  var changed=['image','text','fallback','imageEffort','textEffort'].some(function(k){ return (mv[k]||'')!==(storedModels[k]||''); });
  llmMsg(changed?'Testing the new model...':'Saving…','muted');
  try{
    var r=await api('/llm',payload);
    if(r.ok){
      llmMsg('Saved ✓','ok');
      storedModels={ image:mv.image, text:mv.text, fallback:mv.fallback, imageEffort:mv.imageEffort, textEffort:mv.textEffort };
      invalidateModelMenu(); fillModels(storedModels);
      refresh();
    } else if(r.held){
      heldSave={ enabled:payload.enabled, scoreThreshold:payload.scoreThreshold, models:mv };
      var lines=r.held.map(function(h){ return heldMessage(h,h.slot); });
      setMsg('llmmsg',lines.join(' ')+' Confirm in Settings, AI models.','no');
      var box=el('llm-models-msg');
      if(box){
        box.className='msg no';
        box.innerHTML=lines.map(function(t){ return '<div>'+esc(t)+'</div>'; }).join('')+'<button type="button" style="margin-top:6px" onclick="saveLlm(true)">Save anyway</button>';
      }
    }
    else llmMsg('Failed: '+(r.error||'unknown error'),'no');
  }catch(e){ llmMsg('Failed: '+errText(e),'no'); }
}
function syncBar(mode,frac){
  var b=el('syncbar'); if(!b) return;
  b.className='bar'+(mode==='off'?'':' on')+(mode==='pulse'?' pulse':'');
  if(mode==='frac') b.querySelector('i').style.width=Math.round((frac||0)*100)+'%';
}
async function heroImagesNow(){
  var btn=el('herobtn'); btn.disabled=true;
  try{
    setMsg('heromsg','Reviewing product images…','muted');
    syncBar('frac',0);
    var offset=0, fixed=0, scanned=0, total=0;
    for(;;){
      var r=await api('/hero-images',{offset:offset});
      if(!r.ok){ syncBar('off'); setMsg('heromsg','Failed: '+(r.error||'unknown error'),'no'); return; }
      fixed+=r.fixed; scanned+=r.scanned; total=r.total;
      var attempted=(r.next==null)?total:r.next;
      syncBar('frac',total?attempted/total:1);
      setMsg('heromsg','Reviewed '+Math.min(offset+r.scanned,total)+' of '+total+'… '+fixed+' default image'+(fixed===1?'':'s')+' fixed','muted');
      if(r.next==null) break;
      offset=r.next;
    }
    syncBar('off');
    setMsg('heromsg','Done ✓ '+fixed+' default image'+(fixed===1?'':'s')+' fixed across '+total+' product'+(total===1?'':'s')+'.','ok');
  }catch(e){ syncBar('off'); setMsg('heromsg','Failed: '+errText(e),'no'); }
  finally{ btn.disabled=false; }
}
async function catalogImagesNow(){
  var btn=el('reimgbtn'); btn.disabled=true;
  try{
    setMsg('reimgmsg','Scanning the whole catalog for Google image issues…','muted');
    syncBar('pulse');
    var cursor=null, scanned=0, titles=0, primaries=0, reimaged=0, worklist=0;
    for(;;){
      var r=await api('/catalog-images',{cursor:cursor});
      if(!r.ok){ syncBar('off'); setMsg('reimgmsg','Failed: '+(r.error||'unknown error'),'no'); return; }
      scanned+=r.scanned; titles+=r.titleFixed; primaries+=r.reordered; reimaged+=r.reimaged; worklist+=r.worklisted;
      setMsg('reimgmsg','Scanned '+scanned+'… '+reimaged+' re-imaged, '+primaries+' primary swaps, '+titles+' titles trimmed, '+worklist+' need a photo','muted');
      if(r.nextCursor==null) break;
      cursor=r.nextCursor;
    }
    syncBar('off');
    setMsg('reimgmsg','Done ✓ scanned '+scanned+' - '+reimaged+' re-imaged from supplier, '+primaries+' clean primaries set, '+titles+' titles trimmed, '+worklist+' still need a hand-sourced photo.','ok');
  }catch(e){ syncBar('off'); setMsg('reimgmsg','Failed: '+errText(e),'no'); }
  finally{ btn.disabled=false; }
}
async function rewriteDescsNow(){
  var btn=el('descbtn'); btn.disabled=true;
  try{
    setMsg('descmsg','Checking descriptions for raw supplier copy…','muted');
    syncBar('frac',0);
    var offset=0, rewritten=0, total=0;
    for(;;){
      var r=await api('/descriptions',{offset:offset});
      if(!r.ok){ syncBar('off'); setMsg('descmsg','Failed: '+(r.error||'unknown error'),'no'); return; }
      rewritten+=r.rewritten; total=r.total;
      var attempted=(r.next==null)?total:r.next;
      syncBar('frac',total?attempted/total:1);
      setMsg('descmsg','Scanned '+Math.min(offset+r.scanned,total)+' of '+total+'… '+rewritten+' rewritten','muted');
      if(r.next==null) break;
      offset=r.next;
    }
    syncBar('off');
    setMsg('descmsg','Done ✓ '+rewritten+' description'+(rewritten===1?'':'s')+' rewritten of '+total+' scanned.','ok');
  }catch(e){ syncBar('off'); setMsg('descmsg','Failed: '+errText(e),'no'); }
  finally{ btn.disabled=false; }
}
var currentMode='manual';
var settingsLoaded=false;
var currentCreateOnly=false;
var armPawscout=false;
function renderMode(){
  var l=el('modelabel'); if(!l) return;
  var base=({manual:'Manual (queue only)',cj:'CJ app (PawScout not managing)',pawscout:'PawScout auto (create + pay + track)'}[currentMode]||currentMode);
  l.textContent=base+((currentMode==='pawscout'&&currentCreateOnly)?' - create-only (you pay in CJ)':'');
  var cb=el('createonlybtn');
  if(cb){ cb.textContent='Create-only: '+(currentCreateOnly?'ON':'OFF'); cb.disabled=(currentMode!=='pawscout'); }
}
async function applyMode(mode){
  try{
    var r=await api('/fulfil',{mode:mode});
    if(!r.ok){ setMsg('ordmsg','Failed: '+(r.error||'unknown error'),'no'); return; }
    currentMode=r.mode; currentCreateOnly=!!r.createOnly; renderMode();
    setMsg('ordmsg','Fulfilment mode set to '+r.mode+'.',r.mode==='pawscout'?'ok':'muted');
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
}
async function toggleCreateOnly(){
  if(currentMode!=='pawscout'){ setMsg('ordmsg','Create-only only applies in PawScout auto mode.','muted'); return; }
  try{
    var next=!currentCreateOnly;
    var r=await api('/fulfil',{createOnly:next});
    if(!r.ok){ setMsg('ordmsg','Failed: '+(r.error||'unknown error'),'no'); return; }
    currentMode=r.mode; currentCreateOnly=!!r.createOnly; renderMode();
    setMsg('ordmsg',currentCreateOnly?'Create-only ON - PawScout will create CJ orders and leave them for you to pay in CJ.':'Create-only OFF - PawScout will pay CJ orders from the wallet balance.',currentCreateOnly?'muted':'ok');
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
}
async function setMode(mode){
  if(mode!=='pawscout'){ armPawscout=false; await applyMode(mode); return; }
  // PawScout mode spends money: inline two-click confirm (confirm() is blocked in the admin iframe)
  if(!armPawscout){
    armPawscout=true;
    setMsg('ordmsg','⚠ PawScout mode auto-CREATES and PAYS CJ orders from your wallet. First fund the CJ wallet AND turn OFF CJ native order-import (else duplicate orders). Click PawScout auto again within 8s to confirm.','no');
    setTimeout(function(){ if(armPawscout){ armPawscout=false; setMsg('ordmsg','Cancelled.','muted'); } },8000);
    return;
  }
  armPawscout=false; await applyMode('pawscout');
}
function alertEmailVal(){ return (el('alertemail')&&el('alertemail').value||'').trim(); }
async function sendTestEmail(){
  var b=el('testemailbtn'); var to=alertEmailVal();
  if(!to||to.indexOf('@')<0){ setMsg('ordmsg','Enter a valid email.','no'); return; }
  b.disabled=true; setMsg('ordmsg','Sending test email to '+to+'…','muted');
  try{
    var r=await api('/test-email',{to:to});
    if(!r.ok){ setMsg('ordmsg','Test email failed: '+(r.error||'unknown'),'no'); return; }
    setMsg('ordmsg','Test email sent ✓ (Resend id '+(r.id||'?')+'). Check '+to+' (and spam).','ok');
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
  finally{ b.disabled=false; }
}
async function saveAlertEmail(){
  var b=el('savealertbtn'); var to=alertEmailVal();
  if(!settingsLoaded){ setMsg('ordmsg','Press Refresh first, so the saved address is loaded before you change it.','no'); return; }
  if(to&&to.indexOf('@')<0){ setMsg('ordmsg','Enter a valid email (or clear it to disable alerts).','no'); return; }
  b.disabled=true;
  try{
    var r=await api('/fulfil',{alertEmail:to});
    if(!r.ok){ setMsg('ordmsg','Failed: '+(r.error||'unknown'),'no'); return; }
    currentMode=r.mode; currentCreateOnly=!!r.createOnly; renderMode();
    setMsg('ordmsg',to?('Alert email saved - PawScout will notify '+to+' on each CJ order awaiting payment.'):'Alert email cleared - no awaiting-payment emails will be sent.','ok');
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
  finally{ b.disabled=false; }
}
async function runFulfilNow(){
  var b=el('runbtn'); b.disabled=true;
  setMsg('ordmsg','Running fulfilment (create due CJ orders + poll tracking)…','muted');
  try{
    var r=await api('/fulfil-run',{});
    if(!r.ok){ setMsg('ordmsg','Fulfilment run failed: '+(r.error||'unknown'),'no'); return; }
    setMsg('ordmsg','Fulfilment run ✓ - created/awaiting '+(r.awaiting||0)+', submitted '+(r.submitted||0)+', errored '+(r.errored||0)+', tracking checked '+(r.checked||0)+', fulfilled '+(r.fulfilled||0)+'.',(r.errored?'no':'ok'));
    loadOrders();
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
  finally{ b.disabled=false; }
}
async function verifyCjOrders(){
  var b=el('cjdiagbtn'); b.disabled=true;
  setMsg('ordmsg','Checking CJ order API (read-only)…','muted');
  try{
    var r=await api('/cj-order-diag',{});
    if(!r.ok){ setMsg('ordmsg','CJ order API check failed: '+(r.error||'unknown'),'no'); return; }
    setMsg('ordmsg','CJ order API reachable ✓ (read-only list returned).','ok');
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
  finally{ b.disabled=false; }
}
// Which CJ login holds the supplier orders: the account part of the stored
// key (never the secret), plus the name and email CJ reports for it.
async function whichCjAccount(){
  var b=el('cjacctbtn'); b.disabled=true;
  setMsg('ordmsg','Asking which CJ account the stored key belongs to (read-only)…','muted');
  try{
    var r=await api('/cj-account',{});
    if(!r.ok){ setMsg('ordmsg','CJ account check failed: '+(r.error||'unknown'),'no'); return; }
    var parts=[];
    parts.push(r.keyAccountId?('user id '+r.keyAccountId):'the stored key does not show a user id');
    if(r.account&&r.account.name) parts.push('name '+r.account.name);
    if(r.account&&r.account.email) parts.push('email '+r.account.email);
    if(r.accountError) parts.push('CJ did not give the account details ('+r.accountError+')');
    setMsg('ordmsg','Supplier orders are in the CJ account with '+parts.join(', ')+'. Log in to CJ with that account to see and pay them.',(r.keyAccountId||(r.account&&r.account.email))?'ok':'no');
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
  finally{ b.disabled=false; }
}
// The "Order events" webhook status line (id="hookline") and its recheck
// button (id="hookbtn") are static markup in the ops card
// (src/console/views/ops.ts), right after the Fulfilment mode line. The
// functions below only fill the line's text/class and wire the button and
// the per-order timeline toggle - no markup is built here.
function renderHookLine(hooks){
  var n=el('hookline'); if(!n) return;
  if(!hooks){ n.textContent='Order events: not checked yet'; n.className='msg muted'; return; }
  if(hooks.error){
    n.textContent='Order events: the check failed ('+hooks.error+'), so nothing is known. Checked '+new Date(hooks.checkedAt).toLocaleString()+'.';
    n.className='msg no';
  } else if(hooks.ok){
    n.textContent='Order events: all 3 subscribed (checked '+new Date(hooks.checkedAt).toLocaleString()+')';
    n.className='msg ok';
  } else {
    n.textContent='Order events: MISSING '+esc((hooks.missing||[]).join(', '))+'. A cancel or refund can go unnoticed.';
    n.className='msg no';
  }
}
async function checkOrderHooks(){
  var b=el('hookbtn'); if(b) b.disabled=true;
  try{
    var r=await api('/ensure-webhooks',{});
    if(!r.ok){ setMsg('ordmsg','Failed: '+(r.error||'unknown error'),'no'); return; }
    renderHookLine(r.hooks);
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
  finally{ if(b) b.disabled=false; }
}
async function toggleOrderEvents(id,btn){
  var tr=btn.closest?btn.closest('tr'):null;
  if(!tr) return;
  var next=tr.nextSibling;
  if(next&&next.getAttribute&&next.getAttribute('data-ev-row')===id){ tr.parentNode.removeChild(next); return; }
  var row=document.createElement('tr'); row.setAttribute('data-ev-row',id);
  var td=document.createElement('td'); td.colSpan=4; td.textContent='Loading';
  row.appendChild(td);
  tr.parentNode.insertBefore(row,tr.nextSibling);
  try{
    var r=await api('/order-events',{id:id});
    if(!r.ok){ td.textContent='Failed: '+(r.error||'unknown error'); return; }
    if(!r.events.length){ td.textContent='No events yet.'; return; }
    td.innerHTML=r.events.map(function(e){
      return esc(new Date(e.at).toLocaleString())+' · '+esc(e.kind)+' · '+esc(e.detail||'')+'<br>';
    }).join('');
  }catch(e){ td.textContent='Failed: '+errText(e); }
}
async function loadOrders(){
  var btn=el('ordbtn'); btn.disabled=true;
  try{
    var r=await api('/orders',{});
    if(!r.ok){ setMsg('ordmsg','Failed: '+(r.error||'unknown error'),'no'); return; }
    currentMode=r.mode||'manual'; currentCreateOnly=!!r.createOnly; renderMode();
    renderHookLine(r.hooks||null);
    if(el('alertemail')) el('alertemail').value=r.alertEmail||'';
    var sel=r.invoiceSeller||null;
    if(sel&&el('invname')){ el('invname').value=sel.name||''; el('invemail').value=sel.email||''; el('invaddr').value=sel.address||''; }
    settingsLoaded=true;
    var list=el('ordlist');
    var awaiting=ordersAwaitingOwnerPayment(r.orders);
    var banner=el('awaitbanner');
    if(banner){
      if(awaiting.length){
        var ids=awaiting.map(function(o){return esc(o.cj||o.name||o.id);}).join(', ');
        banner.className='msg no'; banner.style.display='';
        banner.textContent='⚠ '+awaiting.length+' order(s) have a CJ order that PawScout has not paid: '+ids+'. Pay any you have not paid yet at CJ, then press I paid this next to it. PawScout cannot see a payment you make by hand until you tell it, so check its state at the supplier before you pay. Tracking will sync back automatically. ';
        var pay=document.createElement('a'); pay.href=CJ_PAY_URL; pay.target='_blank'; pay.rel='noopener'; pay.textContent='Open the CJ orders waiting for payment';
        banner.appendChild(pay);
      } else { banner.style.display='none'; banner.textContent=''; }
    }
    if(!r.orders.length){ list.innerHTML=''; setMsg('ordmsg','No orders yet.','muted'); return; }
    setMsg('ordmsg','','muted');
    var rows=r.orders.map(function(o){
      var holds=(o.holds&&o.holds.length)?(' · '+o.holds.join(', ')):'';
      var act=orderRowActions(o)+orderInvoiceActions(o);
      var tn=o.tracking?(' · '+esc(o.tracking)):'';
      var cjid=o.cj?(' · CJ '+esc(o.cj)):'';
      var inv=o.invoice?(' · invoice '+esc(o.invoice.number)+(o.invoice.sentAt?(' sent '+esc(new Date(o.invoice.sentAt).toLocaleDateString())):' not sent')):'';
      var money=o.moneyText?('<br><span class="muted">'+esc(o.moneyText)+'</span>'):'';
      return '<tr><td><button class="ghost" data-ev="'+esc(o.id)+'">'+esc(o.name||o.id)+'</button></td><td>'+esc((o.currency||'')+' '+(o.total!=null?o.total:''))+'</td><td><strong>'+esc(orderStatusLabel(o))+'</strong>'+esc(holds)+cjid+tn+inv+money+'</td><td>'+act+'</td></tr>';
    }).join('');
    list.innerHTML='<table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr><th style="text-align:left">Order</th><th style="text-align:left">Total</th><th style="text-align:left">Status</th><th></th></tr></thead><tbody>'+rows+'</tbody></table>';
    var bts=list.querySelectorAll('button[data-act]');
    for(var i=0;i<bts.length;i++){ bts[i].onclick=function(){ orderAction(this.getAttribute('data-id'), this.getAttribute('data-act')); }; }
    var invbts=list.querySelectorAll('button[data-inv]');
    for(var n=0;n<invbts.length;n++){ invbts[n].onclick=function(){ orderInvoice(this.getAttribute('data-id'), this.getAttribute('data-inv')); }; }
    var evbts=list.querySelectorAll('button[data-ev]');
    for(var k=0;k<evbts.length;k++){ evbts[k].onclick=function(){ toggleOrderEvents(this.getAttribute('data-ev'), this); }; }
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
  finally{ btn.disabled=false; }
}
// Awaiting-payment rows the owner has not marked "I paid this": the ones the
// banner still asks them to pay (aramid 87a8dc74).
function ordersAwaitingOwnerPayment(orders){
  return (orders||[]).filter(function(o){return o.status==='awaiting-payment'&&!o.ownerPaidAt;});
}
// The mark outlives the wait (shipping, a cancellation or a hold leave it on
// the row), so it only labels a row that is still waiting. A cancelled row
// whose supplier order CJ shows as gone says so, as that is why it has no
// Delete at CJ button.
function orderStatusLabel(o){
  // Shopify shows it cancelled and its refund as pending, which can take days
  // (REFUND_PENDING in src/order-decline.ts).
  if(o.status==='declining'&&(o.holds||[]).indexOf('refund-pending')!==-1) return 'cancelled, refund on its way';
  if(o.status==='declining') return 'being cancelled and refunded';
  if(o.status==='declined') return 'declined: cancelled and refunded in full';
  if(o.status==='cancelled'&&o.cjGone) return 'cancelled · supplier order removed at CJ';
  return (o.status==='awaiting-payment'&&o.ownerPaidAt)?'paid by you, waiting for tracking':o.status;
}
// CJ's list of orders that wait for payment, where the owner pays by hand.
// The same address as CJ_PAY_URL in src/fulfil-run.ts.
var CJ_PAY_URL='https://cjdropshipping.com/mine/dropshipping/orderList?orderType=3&childType=1';
function orderRowActions(o){
  // The server names the buttons this order may have now (o.actions, from the
  // one table in src/order-actions.ts) and refuses any other, so the page
  // draws exactly those and decides nothing itself. A list that carries no
  // actions (an answer from before this version) draws no button.
  var acts=o.actions||[], out=[];
  for(var i=0;i<acts.length;i++){
    var a=acts[i];
    // The link to CJ's list of orders waiting for payment sits beside the
    // button that says the order was paid there.
    var pay=a.act==='paid'?'<a href="'+esc(CJ_PAY_URL)+'" target="_blank" rel="noopener">Pay at CJ</a> ':'';
    out.push(pay+'<button class="ghost" data-act="'+esc(a.act)+'" data-id="'+esc(o.id)+'">'+esc(a.label)+'</button>');
  }
  return out.join(' ');
}
// Sales invoice (owner 2026-12-01). "Invoice" downloads the PDF, making the
// invoice the first time. "Send invoice" is offered only once an invoice
// exists, so the owner has seen it before the customer does; it emails the
// customer once and takes a second click within 8s, like "I paid this".
function orderInvoiceActions(o){
  if((o.status==='cancelled'||o.status==='declining'||o.status==='declined')&&!o.invoice) return '';
  var b=' <button class="ghost" data-inv="open" data-id="'+esc(o.id)+'">Invoice</button>';
  if(o.invoice&&!o.invoice.sentAt) b+=' <button class="ghost" data-inv="send" data-id="'+esc(o.id)+'">Send invoice</button>';
  return b;
}
var invArmed='';
async function orderInvoice(id,act){
  if(act==='send'&&invArmed!==id){
    invArmed=id;
    setMsg('ordmsg','Email this invoice to the customer now? It is sent once and cannot be recalled. Click Send invoice again within 8s to confirm.','no');
    setTimeout(function(){ if(invArmed===id){ invArmed=''; setMsg('ordmsg','Cancelled.','muted'); } },8000);
    return;
  }
  invArmed='';
  setMsg('ordmsg',act==='send'?'Sending the invoice…':'Getting the invoice…','muted');
  try{
    var r=await api('/order-invoice',{id:id,action:act});
    if(!r.ok){ setMsg('ordmsg','Invoice: '+(r.error||'unknown error'),'no'); return; }
    if(act==='send'){ await loadOrders(); setMsg('ordmsg','Invoice '+r.number+' sent to '+r.sentTo+'.','ok'); return; }
    saveInvoiceFile(r.filename,r.pdf);
    await loadOrders();
    setMsg('ordmsg','Invoice '+r.number+' downloaded'+(r.created?' (made just now)':'')+'. '+(r.sentAt?'It was already sent to the customer.':(r.hasEmail?'Check it, then use Send invoice to email it to the customer.':'This order has no email address in Shopify, so it cannot be emailed.')),'ok');
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
}
function saveInvoiceFile(name,b64){
  var bin=atob(b64); var bytes=new Uint8Array(bin.length);
  for(var i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
  var url=URL.createObjectURL(new Blob([bytes],{type:'application/pdf'}));
  var a=document.createElement('a'); a.href=url; a.download=name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function(){ URL.revokeObjectURL(url); },10000);
}
async function saveInvoiceSeller(){
  var b=el('invsellerbtn'); b.disabled=true;
  try{
    var r=await api('/invoice-seller',{name:el('invname').value,address:el('invaddr').value,email:el('invemail').value});
    if(!r.ok){ setMsg('ordmsg','Invoice details not saved: '+(r.error||'unknown error'),'no'); return; }
    setMsg('ordmsg','Invoice details saved. New invoices will be from '+r.seller.name+'.','ok');
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
  finally{ b.disabled=false; }
}
// "I paid this" is a statement about money and "Delete at CJ" cannot be
// undone, so each takes a second click within 8s, like switching PawScout mode
// on (confirm() is blocked in the admin iframe). Release, Hold and Stop in
// PawScout only change what happens to a paid order, so they take one too
// (order flow part 1b), and so do the two Cancel and refund buttons, which
// refund the customer and cannot be undone; "Not paid after all" stays one click.
var armed='';
var ARM_TEXT={
  'release':'Send this order back to the queue? PawScout checks it against Shopify again and, if it passes, sends it to CJ on a later run. Click Release again within 8s to confirm.',
  'hold':'Hold this order? PawScout will not send it to CJ until you press Release. Click Hold again within 8s to confirm.',
  'stop':'Stop this order in PawScout only? Nothing changes in Shopify: the order stays open and paid, and the customer is NOT refunded. PawScout will never send it to CJ. Click Stop in PawScout only again within 8s to confirm.',
  'paid':'Mark this supplier order as paid by you at the supplier? PawScout will stop asking you to pay it and will never pay it itself; it still watches the order for a cancellation and syncs its tracking. Click I paid this again within 8s to confirm.',
  'cj-delete':'Delete the supplier order for this cancelled order at CJ? CJ removes it for good, and only while it is unpaid and CREATED or IN_CART. Click Delete at CJ again within 8s to confirm.',
  'cancel-refund':'Cancel this order in Shopify and refund the customer in full? PawScout asks CJ first and does nothing if CJ holds an order for it. Shopify emails the customer its own cancellation notice. This cannot be undone. Click Cancel and refund again within 8s to confirm.',
  'cj-delete-cancel-refund':'Delete this order at CJ for good, then cancel it in Shopify and refund the customer in full? Nothing is refunded unless CJ, read back, shows its order gone. This cannot be undone. Click Delete at CJ, cancel and refund again within 8s to confirm.'
};
async function orderAction(id,action){
  var key=action+':'+id;
  if(ARM_TEXT[action]&&armed!==key){
    armed=key;
    setMsg('ordmsg',ARM_TEXT[action],'no');
    // When the eight seconds pass, say plainly that nothing happened: the old
    // one-word message read as if the order itself had been cancelled.
    setTimeout(function(){ if(armed===key){ armed=''; setMsg('ordmsg','Not confirmed. Nothing was changed.','muted'); } },8000);
    return;
  }
  armed='';
  try{
    var r=await api('/order-action',{id:id,action:action});
    // A refused delete reloads the list too: one that found the order already
    // gone at CJ has recorded it, and the button has to go. The list is loaded
    // first because loading it clears the message.
    if(action==='cj-delete'){ await loadOrders(); setMsg('ordmsg',r.ok?cjDeleteDoneText(r):'Failed: '+(r.error||'unknown error'),r.ok?'ok':'no'); return; }
    // Cancel and refund answers in the server's own words: done, still being
    // worked on, or stopped and why. Only "declined" is shown as a success.
    // The list is loaded first because loading it clears the message.
    if(action==='cancel-refund'||action==='cj-delete-cancel-refund'){
      await loadOrders();
      setMsg('ordmsg',r.ok?r.text:'Failed: '+(r.error||'unknown error'),(r.ok&&r.state==='declined')?'ok':((r.ok&&r.state==='waiting')?'muted':'no'));
      return;
    }
    if(!r.ok){ setMsg('ordmsg','Failed: '+(r.error||'unknown error'),'no'); return; }
    loadOrders();
  }catch(e){ setMsg('ordmsg','Failed: '+errText(e),'no'); }
}
// What CJ showed before the delete and after it. The server answers ok only
// when reading the order back showed it TRASH or CANCELLED; any other
// read-back comes back as a failure with its reason.
function cjDeleteDoneText(r){
  return 'Deleted at CJ: '+r.cjOrderId+' (was '+r.before+'); CJ now shows it as '+r.after+'.';
}
async function fixCategoriesNow(){
  var btn=el('catbtn'); btn.disabled=true;
  try{
    setMsg('catmsg','Re-checking collection assignments…','muted');
    syncBar('frac',0);
    var offset=0, moved=0, total=0;
    for(;;){
      var r=await api('/categories',{offset:offset});
      if(!r.ok){ syncBar('off'); setMsg('catmsg','Failed: '+(r.error||'unknown error'),'no'); return; }
      moved+=r.moved; total=r.total;
      var attempted=(r.next==null)?total:r.next;
      syncBar('frac',total?attempted/total:1);
      setMsg('catmsg','Checked '+Math.min(offset+r.scanned,total)+' of '+total+'… '+moved+' re-filed','muted');
      if(r.next==null) break;
      offset=r.next;
    }
    syncBar('off');
    setMsg('catmsg','Done ✓ '+moved+' product'+(moved===1?'':'s')+' re-filed to a clearer collection ('+total+' checked).','ok');
  }catch(e){ syncBar('off'); setMsg('catmsg','Failed: '+errText(e),'no'); }
  finally{ btn.disabled=false; }
}
async function runDiag(){
  var btn=el('diagbtn'); btn.disabled=true;
  var out=el('diagout');
  out.className='msg muted'; out.textContent='Running CJ listV2 + Firecrawl (can take ~30s)…';
  try{
    var r=await api('/search-diag',{q:el('diagq').value});
    if(!r.ok){ out.className='msg no'; out.textContent='Failed: '+(r.error||'unknown'); return; }
    function fmt(list){ return (list||[]).map(function(x){ return '• '+esc(x.title)+(x.price!=null?(' - '+esc(x.price)):''); }).join('<br>'); }
    out.className='msg';
    out.innerHTML='<strong>Our listV2 ('+r.oursCount+')</strong><br>'+fmt(r.ours)+'<hr><strong>CJ website / Firecrawl ('+r.webCount+')</strong><br>'+fmt(r.web);
  }catch(e){ out.className='msg no'; out.textContent='Failed: '+errText(e); }
  finally{ btn.disabled=false; }
}
// --- Country combobox (searchable; single source of truth for the quote card) ---
var FQ_COUNTRIES=[
  {g:'UK & Ireland',c:'GB',n:'United Kingdom'},{g:'UK & Ireland',c:'IE',n:'Ireland'},
  {g:'Western Europe',c:'ES',n:'Spain'},{g:'Western Europe',c:'FR',n:'France'},{g:'Western Europe',c:'DE',n:'Germany'},
  {g:'Western Europe',c:'IT',n:'Italy'},{g:'Western Europe',c:'NL',n:'Netherlands'},{g:'Western Europe',c:'BE',n:'Belgium'},
  {g:'Western Europe',c:'PT',n:'Portugal'},{g:'Western Europe',c:'AT',n:'Austria'},{g:'Western Europe',c:'LU',n:'Luxembourg'},
  {g:'Western Europe',c:'CH',n:'Switzerland'},
  {g:'Nordics',c:'SE',n:'Sweden'},{g:'Nordics',c:'DK',n:'Denmark'},{g:'Nordics',c:'FI',n:'Finland'},{g:'Nordics',c:'NO',n:'Norway'},
  {g:'Central & Eastern Europe',c:'PL',n:'Poland'},{g:'Central & Eastern Europe',c:'CZ',n:'Czechia'},
  {g:'Central & Eastern Europe',c:'SK',n:'Slovakia'},{g:'Central & Eastern Europe',c:'HU',n:'Hungary'},
  {g:'Central & Eastern Europe',c:'RO',n:'Romania'},{g:'Central & Eastern Europe',c:'BG',n:'Bulgaria'},
  {g:'Central & Eastern Europe',c:'GR',n:'Greece'},{g:'Central & Eastern Europe',c:'HR',n:'Croatia'},
  {g:'Central & Eastern Europe',c:'SI',n:'Slovenia'},{g:'Central & Eastern Europe',c:'EE',n:'Estonia'},
  {g:'Central & Eastern Europe',c:'LV',n:'Latvia'},{g:'Central & Eastern Europe',c:'LT',n:'Lithuania'},
  {g:'North America',c:'US',n:'United States'},{g:'North America',c:'CA',n:'Canada'},
  {g:'Oceania',c:'AU',n:'Australia'},{g:'Oceania',c:'NZ',n:'New Zealand'},
  {g:'Asia & Middle East',c:'SG',n:'Singapore'},{g:'Asia & Middle East',c:'HK',n:'Hong Kong'},
  {g:'Asia & Middle East',c:'JP',n:'Japan'},{g:'Asia & Middle East',c:'KR',n:'South Korea'},
  {g:'Asia & Middle East',c:'MY',n:'Malaysia'},{g:'Asia & Middle East',c:'AE',n:'United Arab Emirates'},
  {g:'Asia & Middle East',c:'SA',n:'Saudi Arabia'}
];
var fqShown=[], fqActive=-1;
function fqFind(code){ for(var i=0;i<FQ_COUNTRIES.length;i++){ if(FQ_COUNTRIES[i].c===code) return FQ_COUNTRIES[i]; } return null; }
function fqCountryRender(filter){
  var f=(filter||'').trim().toLowerCase(), html='', lastG='';
  fqShown=[];
  for(var i=0;i<FQ_COUNTRIES.length;i++){
    var x=FQ_COUNTRIES[i];
    if(f && x.n.toLowerCase().indexOf(f)<0 && x.c.toLowerCase().indexOf(f)<0) continue;
    if(x.g!==lastG){ html+='<div class="combo-grp">'+esc(x.g)+'</div>'; lastG=x.g; }
    html+='<div class="combo-opt" data-code="'+x.c+'"><span>'+esc(x.n)+'</span><span class="cc">'+x.c+'</span></div>';
    fqShown.push(x.c);
  }
  el('fqcountrymenu').innerHTML=html||'<div class="combo-empty">No match</div>';
  fqActive=-1;
}
function fqCountryMenuClick(e){
  var opt=e.target.closest?e.target.closest('.combo-opt'):null;
  if(!opt) return;
  e.preventDefault(); // keep focus on the input so onblur doesn't pre-empt the pick
  fqCountryPick(opt.getAttribute('data-code'));
}
function fqHighlight(){
  var opts=el('fqcountrymenu').querySelectorAll('.combo-opt');
  for(var i=0;i<opts.length;i++){ if(i===fqActive){ opts[i].classList.add('active'); opts[i].scrollIntoView({block:'nearest'}); } else opts[i].classList.remove('active'); }
}
function fqCountryOpen(){ el('fqcountry').select(); fqCountryRender(''); el('fqcountrymenu').classList.add('on'); }
function fqCountryFilter(){ fqCountryRender(el('fqcountry').value); el('fqcountrymenu').classList.add('on'); }
function fqCountryClose(){ el('fqcountrymenu').classList.remove('on'); }
function fqCountryPick(code){ var x=fqFind(code); if(!x) return; var inp=el('fqcountry'); inp.value=x.n; inp.dataset.code=x.c; fqCountryClose(); }
function fqCountryBlur(){ setTimeout(function(){ fqCountryClose(); var inp=el('fqcountry'), x=fqFind(inp.dataset.code); if(x) inp.value=x.n; },150); }
function fqCountryKey(e){
  var open=el('fqcountrymenu').classList.contains('on');
  if(e.key==='ArrowDown'){ if(!open){ fqCountryFilter(); } fqActive=Math.min(fqActive+1,fqShown.length-1); fqHighlight(); e.preventDefault(); }
  else if(e.key==='ArrowUp'){ fqActive=Math.max(fqActive-1,0); fqHighlight(); e.preventDefault(); }
  else if(e.key==='Enter'){ if(open&&fqShown.length){ fqCountryPick(fqShown[fqActive<0?0:fqActive]); e.preventDefault(); } }
  else if(e.key==='Escape'){ fqCountryClose(); }
}
async function freightQuote(){
  var b=el('fqbtn'); b.disabled=true;
  var out=el('fqout');
  var pid=(el('fqpid').value||'').trim();
  var country=((el('fqcountry').dataset.code||'GB').trim().toUpperCase());
  var qty=Math.max(1,Math.min(100,parseInt(el('fqqty').value,10)||1));
  out.className='msg muted'; out.textContent='Asking CJ for live freight on '+qty+'× to '+esc(country)+'…';
  try{
    var r=await api('/freight-quote',{pid:pid,country:country,qty:qty});
    if(!r.ok){ out.className='msg no'; out.textContent='Failed: '+(r.error||'unknown'); return; }
    if(!r.options.length){ out.className='msg no'; out.textContent='CJ returned no shipping lines to '+esc(r.country)+' for this product.'; return; }
    var rows=r.options.map(function(o){ return '<tr><td>'+esc(o.name)+'</td><td>$'+esc(o.usd.toFixed(2))+'</td><td>£'+esc(o.gbp.toFixed(2))+'</td><td class="muted">'+esc(o.days||'')+' days</td></tr>'; }).join('');
    out.className='msg';
    out.innerHTML='<strong>'+esc(r.product)+'</strong><br><span class="muted">'+esc(String(r.qty||qty))+'× · ships from '+esc(r.origin)+' → '+esc(r.country)+'</span>'
      +'<table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:8px"><thead><tr><th style="text-align:left">Line</th><th style="text-align:left">USD</th><th style="text-align:left">GBP</th><th style="text-align:left">Aging</th></tr></thead><tbody>'+rows+'</tbody></table>';
  }catch(e){ out.className='msg no'; out.textContent='Failed: '+errText(e); }
  finally{ b.disabled=false; }
}
async function syncNow(){
  var btn=el('syncbtn'); btn.disabled=true;
  var failures=[];
  try{
    setMsg('syncmsg','Syncing prices & stock with CJ…','muted');
    syncBar('frac',0);
    var offset=0, done=0, attempted=0, total=0;
    for(;;){
      var r=await api('/sync',{phase:'inventory',offset:offset});
      if(!r.ok){ syncBar('off'); setMsg('syncmsg','Failed: '+(r.error||'unknown error'),'no'); return; }
      done+=r.synced; total=r.total;
      if(r.errors&&r.errors.length) failures=failures.concat(r.errors);
      attempted=(r.next==null)?total:r.next;
      syncBar('frac',total?attempted/total:1);
      setMsg('syncmsg','Synced '+done+' of '+total+' products… ('+attempted+' checked)','muted');
      if(r.next==null) break;
      offset=r.next;
    }
    setMsg('syncmsg','Topping up collections from the warehouse…','muted');
    syncBar('pulse');
    var promoted=0;
    for(;;){
      var p=await api('/sync',{phase:'refill'});
      if(!p.ok){ syncBar('off'); setMsg('syncmsg','Sync done ('+done+' products) - refill failed: '+(p.error||'unknown error'),'no'); return; }
      promoted+=p.imported;
      if(p.next==null) break;
    }
    syncBar('off');
    if(failures.length&&done<total){
      setMsg('syncmsg','Synced '+done+' of '+total+' - '+(total-done)+' failed. First error: '+failures[0],'no');
    } else {
      setMsg('syncmsg','Done ✓ '+done+' products synced'+(promoted?', '+promoted+' promoted from warehouse':'')+'.','ok');
    }
    loadInsights();
  }catch(e){ syncBar('off'); setMsg('syncmsg','Failed: '+errText(e),'no'); }
  finally{ btn.disabled=false; }
}
async function saveAddons(){
  setMsg('addmsg','Saving…','muted');
  try{
    var r=await api('/addons',{
      enabled:el('addon').value==='true',
      priceMinUsd:Number(el('addmin').value),
      priceMaxUsd:Number(el('addmax').value),
      poolSize:Number(el('addpool').value),
      suppressFromBrowse:el('addvis').value==='true'
    });
    if(r.ok){ setMsg('addmsg','Saved ✓','ok'); refresh(); }
    else setMsg('addmsg','Failed: '+(r.error||'unknown error'),'no');
  }catch(e){ setMsg('addmsg','Failed: '+errText(e),'no'); }
}
function setGbStatus(n,on){
  var elx=el('gb-profile-status'); if(!elx) return;
  n=Number(n)||0; elx.dataset.count=String(n);
  elx.textContent='GB Local profile: '+n+' GB-warehoused product'+(n===1?'':'s')+' · free UK shipping '+(on?'ON':'off');
}
async function saveGbFreeUk(){
  var on=el('gb-free-uk-chk').checked;
  try{
    var r=await api('/gb-free-uk',{on:on});
    if(r&&r.ok){ setGbStatus(el('gb-profile-status').dataset.count, on); }
    else { el('gb-free-uk-chk').checked=!on; }
  }catch(e){ el('gb-free-uk-chk').checked=!on; }
}
async function syncGbLocal(){
  var b=el('gb-sync-btn'); b.disabled=true; setMsg('gb-sync-msg','Syncing…','muted');
  try{
    var r=await api('/gb-sync',{});
    if(r&&r.ok){
      var res=r.result||{}; var profs=res.profiles||[];
      var anyChanged=profs.some(function(p){return p.added||p.removed;});
      setMsg('gb-sync-msg', profs.length&&anyChanged?'Synced':'No change','ok');
      var lines=profs.map(function(p){return p.sig+': '+p.zones+' zones (+'+p.added+'/-'+p.removed+')';});
      lines.push('GB isolated in its own zone: '+r.gbIsolated);
      el('gb-sync-result').textContent=lines.join('\\n');
    } else { setMsg('gb-sync-msg','Failed: '+((r&&r.error)||'unknown error'),'no'); }
  }catch(e){ setMsg('gb-sync-msg','Failed: '+errText(e),'no'); }
  finally{ b.disabled=false; }
}
async function runDebrand(){
  var b=el('debrand-btn'); b.disabled=true; setMsg('debrand-msg','Working…','muted');
  try{
    var r=await api('/catalog/debrand',{});
    if(r&&r.ok){
      var changed=(r.titlesRenamed||0)+(r.bodiesUpdated||0);
      setMsg('debrand-msg', changed?'Done':'Nothing to change','ok');
      var lines=[];
      lines.push('Titles renamed: '+(r.titlesRenamed||0)+' of '+(r.productsScanned||0)+' products');
      lines.push('Article bodies updated: '+(r.bodiesUpdated||0)+' of '+(r.articlesScanned||0));
      if(r.samples&&r.samples.length){ lines.push(''); r.samples.forEach(function(s){ lines.push(s); }); }
      if(r.errors&&r.errors.length){ lines.push(''); lines.push('Errors: '+r.errors.join(' | ')); }
      el('debrand-result').textContent=lines.join('\\n');
    } else { setMsg('debrand-msg','Failed: '+((r&&r.error)||'unknown error'),'no'); }
  }catch(e){ setMsg('debrand-msg','Failed: '+errText(e),'no'); }
  finally{ b.disabled=false; }
}
async function runBlogHealth(){
  var b=el('bloghealth-btn'); b.disabled=true; setMsg('bloghealth-msg','Working…','muted');
  try{
    var r=await api('/blog/health',{});
    if(r&&r.ok){
      var changed=(r.bodiesHealed||0)+(r.metafieldsRefreshed||0);
      var ext=(r.externalLinksFixed||0);
      setMsg('bloghealth-msg', ext?('Fixed '+ext+' external link(s)'):(changed?'Done':'All links healthy'), ext?'no':'ok');
      var lines=[];
      lines.push('Dead product links found: '+(r.deadLinks||0)+' of '+(r.linksChecked||0)+' checked across '+(r.articlesScanned||0)+' guides');
      lines.push('Sold-out product links found: '+(r.soldOutLinks||0));
      lines.push('Guide bodies healed: '+(r.bodiesHealed||0));
      lines.push('Shop-this-guide blocks refreshed: '+(r.metafieldsRefreshed||0));
      // Loud line: a published guide should never carry an external link, so any
      // value above 0 is a recurrence worth seeing, not a routine statistic.
      lines.push('EXTERNAL links found on published guides: '+ext+(ext?'  <-- should always be 0':''));
      if(r.samples&&r.samples.length){ lines.push(''); r.samples.forEach(function(s){ lines.push(s); }); }
      if(r.errors&&r.errors.length){ lines.push(''); lines.push('Errors: '+r.errors.join(' | ')); }
      el('bloghealth-result').textContent=lines.join('\\n');
    } else { setMsg('bloghealth-msg','Failed: '+((r&&r.error)||'unknown error'),'no'); }
  }catch(e){ setMsg('bloghealth-msg','Failed: '+errText(e),'no'); }
  finally{ b.disabled=false; }
}
async function saveCollections(){
  setMsg('mapmsg','Saving…','muted');
  try{
    var map={};
    var rows=el('maprows').querySelectorAll('.maprow');
    for(var i=0;i<rows.length;i++){
      var ins=rows[i].querySelectorAll('input');
      var h=ins[0].value.trim(), t=ins[1].value.trim();
      if(!h&&!t) continue;
      if(!h||!t){ setMsg('mapmsg','Each mapping needs both a handle and a tag.','no'); return; }
      map[h]={handle:h,tag:t};
    }
    var r=await api('/collections',map);
    if(r.ok){ setMsg('mapmsg','Saved ✓','ok'); refresh(); }
    else setMsg('mapmsg','Failed: '+(r.error||'unknown error'),'no');
  }catch(e){ setMsg('mapmsg','Failed: '+errText(e),'no'); }
}
var currentInboxCfg={enabled:true,labels:[]};
var INBOX_AGENTS=[
  ['shipping-returns','Shipping & Returns'],['order-status','Order Status'],
  ['product-question','Product Questions'],['lead','Sales Leads'],
  ['wholesale-b2b','Wholesale / Trade'],['affiliate','Affiliate / Partnership'],
  ['complaint','Complaints'],['supplier','Suppliers'],['other','General']
];
function renderAgents(cfg){
  var list=el('agents-list'); if(!list) return;
  var master=!!(cfg&&cfg.autosend); var agents=(cfg&&cfg.agents)||{};
  list.innerHTML='';
  INBOX_AGENTS.forEach(function(a){
    var key=a[0], name=a[1], on=!!(agents[key]&&agents[key].autosend);
    var row=document.createElement('div'); row.className='agents-row'+(master?'':' is-disabled');
    var lbl=document.createElement('span'); lbl.textContent=name;
    var sw=document.createElement('input'); sw.type='checkbox'; sw.checked=on; sw.disabled=!master;
    sw.setAttribute('data-agent',key);
    sw.onchange=function(){
      saveInboxSettings().then(function(ok){
        setMsg('inboxmsg', ok?(name+' auto-reply '+(sw.checked?'ON.':'OFF.')):'Could not save '+name+' - try again.', ok?'ok':'no');
        if(!ok){ sw.checked=!sw.checked; }
      });
    };
    row.appendChild(lbl); row.appendChild(sw); list.appendChild(row);
  });
}
function collectAgents(){
  var out={}; var rows=document.querySelectorAll('#agents-list input[data-agent]');
  for(var i=0;i<rows.length;i++){ out[rows[i].getAttribute('data-agent')]={autosend:!!rows[i].checked}; }
  return out;
}
function setReplyModeUI(on){
  var wrap=el('reply-mode'), st=el('reply-mode-state'), ds=el('reply-mode-desc');
  if(wrap) wrap.className='reply-mode'+(on?' is-auto':'');
  if(st) st.textContent=on?'Automatic - human review OFF':'Manual review';
  if(ds) ds.textContent=on
    ?'PawScout emails customers automatically when its confidence is at or above the threshold. No human review.'
    :'Drafts wait here for you to approve and send - nothing is emailed to customers automatically.';
  renderAgents({autosend:on,agents:collectAgents()});
}
async function onReplyModeToggle(){
  var chk=el('inbox-autosend-chk'); if(!chk) return;
  if(chk.checked && !confirm('Turn ON automatic replies?\\n\\nThis switches OFF human review: PawScout will email customers on its own when its confidence is high. You can turn it back off here anytime.')){
    chk.checked=false; setReplyModeUI(false); return;
  }
  setReplyModeUI(chk.checked);
  var ok=await saveInboxSettings();
  setMsg('inboxmsg', ok?('Reply mode set to '+(chk.checked?'Automatic.':'Manual.')):'Could not save reply mode - try the Save button in Inbox settings.', ok?'ok':'no');
}
async function loadInboxSettings(){
  try{
    var r=await api('/inbox/config',{});
    if(!r.ok||!r.inbox) return;
    var cfg=r.inbox;
    currentInboxCfg={enabled:cfg.enabled!==false,labels:Array.isArray(cfg.labels)?cfg.labels:[]};
    var chk=el('inbox-autosend-chk'); if(chk) chk.checked=!!cfg.autosend;
    setReplyModeUI(!!cfg.autosend);
    renderAgents(cfg);
    renderInboxAutoPill(cfg); // read-only automation pill in the Inbox workspace header
    var at=el('inbox-auto-thresh'); if(at&&cfg.autoConfidenceThreshold!=null) at.value=cfg.autoConfidenceThreshold;
    var it=el('inbox-intent-thresh'); if(it&&cfg.intentThreshold!=null) it.value=cfg.intentThreshold;
    var ae=el('inbox-alert-email'); if(ae&&cfg.alertEmail) ae.value=cfg.alertEmail;
    var gt=el('inbox-guidance-ta'); if(gt) gt.value=cfg.replyGuidance||'';
    var am=el('affiliate-mode'); if(am&&cfg.affiliateMode) am.value=cfg.affiliateMode;
    var aiv=el('inbox-autoissue-chk'); if(aiv) aiv.checked=!!cfg.autoIssueVoucher;
    // Invoice settings
    var aichk=el('inbox-autoinvoice-chk'); if(aichk) aichk.checked=!!cfg.autoInvoice;
    var ict=el('inbox-invoice-conf-thresh'); if(ict&&cfg.invoiceConfidenceThreshold!=null) ict.value=cfg.invoiceConfidenceThreshold;
    var ivc=el('inbox-invoice-value-ceiling'); if(ivc&&cfg.invoiceValueCeiling!=null) ivc.value=cfg.invoiceValueCeiling;
    var irl=el('inbox-invoice-rate-limit'); if(irl&&cfg.invoiceRateLimit!=null) irl.value=cfg.invoiceRateLimit;
    var ssb=el('inbox-settings-save'); if(ssb) ssb.onclick=saveInboxSettings;
  }catch(e){ setMsg('inboxcfgmsg','Could not load inbox settings.','no'); }
}
async function saveInboxSettings(){
  setMsg('inboxcfgmsg','Saving…','muted');
  var chk=el('inbox-autosend-chk');
  var at=el('inbox-auto-thresh');
  var it=el('inbox-intent-thresh');
  var ae=el('inbox-alert-email');
  var gt=el('inbox-guidance-ta');
  var aichk=el('inbox-autoinvoice-chk');
  var ict=el('inbox-invoice-conf-thresh');
  var ivc=el('inbox-invoice-value-ceiling');
  var irl=el('inbox-invoice-rate-limit');
  try{
    var payload={
      enabled:currentInboxCfg.enabled,
      labels:currentInboxCfg.labels,
      autosend:!!(chk&&chk.checked),
      autoConfidenceThreshold:Number(at&&at.value||80),
      intentThreshold:Number(it&&it.value||70),
      alertEmail:(ae&&ae.value.trim())||'',
      replyGuidance:(gt&&gt.value)||'',
      autoInvoice:!!(aichk&&aichk.checked),
      invoiceConfidenceThreshold:Number(ict&&ict.value||95),
      invoiceValueCeiling:Number(ivc&&ivc.value||250),
      invoiceRateLimit:Math.max(1,parseInt((irl&&irl.value)||'2',10)||2),
      affiliateMode:(el('affiliate-mode')&&el('affiliate-mode').value)||'funnel_voucher',
      autoIssueVoucher:!!(el('inbox-autoissue-chk')&&el('inbox-autoissue-chk').checked),
      agents:collectAgents()
    };
    var r=await api('/inbox/config',payload);
    if(r.ok){ setMsg('inboxcfgmsg','Saved ✓','ok'); renderInboxAutoPill(payload); return true; }
    setMsg('inboxcfgmsg','Failed: '+esc(r.error||'unknown error'),'no'); return false;
  }catch(e){ setMsg('inboxcfgmsg','Failed: '+errText(e),'no'); return false; }
}
${inboxJs}
${answersJs}
${glanceJs}
${auditJs}
${partnersJs}
${campaignsJs}
${eventsJs}
${trafficJs}
${profitJs}
${blogJs}
refresh();
loadInsights();
loadGlance();
loadInboxThreads();
loadInboxSettings();
loadAudit();
loadPartners();
loadCampaigns();
loadTraffic();
loadContent();
pfLoad();
loadSystemStates();
loadLlmUsage();
loadOrders();
${routerJs}</script>
</body></html>`;
  // no-store: the console is a single server-rendered page that changes every
  // deploy - a cached copy after a release is exactly the stale-console bug the
  // owner had to hard-refresh around (Phase 2 cutover). Nothing here is cacheable.
  return new Response(html, { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' } });
}
