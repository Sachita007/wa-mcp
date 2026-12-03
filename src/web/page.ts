/** Self-contained setup page. __LOGIN_ENABLED__ is replaced with true/false when served. (no external assets). NOTE: no backticks or dollar-brace sequences inside the script. */
export const SETUP_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>wa-mcp setup</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#14181f;--mut:#667085;--bd:#e3e6ec;--acc:#12a150;--accfg:#fff;--warn:#b54708;--err:#c0262d;--code:#f0f2f5}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#0e1116;--card:#171b22;--fg:#e8ebf0;--mut:#8b94a3;--bd:#262c36;--acc:#2bc46d;--accfg:#06210f;--warn:#f5a54a;--err:#ff6b70;--code:#1d222b}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:860px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:22px;margin:8px 0 2px;display:flex;align-items:center;gap:10px}
h2{font-size:15px;margin:0 0 10px;text-transform:uppercase;letter-spacing:.04em;color:var(--mut)}
.sub{color:var(--mut);margin:0 0 18px}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px}
.field{display:flex;gap:8px;align-items:center;margin:6px 0 12px}.field input{flex:1;font:13px ui-monospace,Menlo,Consolas,monospace}
.lbl{font-size:13px;font-weight:600;color:var(--mut)}
.card{background:var(--card);border:1px solid var(--bd);border-radius:14px;padding:16px;margin-bottom:14px}
.row{display:flex;gap:14px;flex-wrap:wrap;align-items:center}
.pill{display:inline-block;padding:2px 10px;border-radius:99px;font-size:13px;font-weight:600;background:var(--code);color:var(--mut)}
.pill.ok{background:color-mix(in srgb,var(--acc) 18%,transparent);color:var(--acc)}
.pill.warn{background:color-mix(in srgb,var(--warn) 18%,transparent);color:var(--warn)}
.pill.err{background:color-mix(in srgb,var(--err) 18%,transparent);color:var(--err)}
button,input,select{font:inherit}
select{background:var(--bg);color:var(--fg);border:1px solid var(--bd);border-radius:9px;padding:7px 8px;max-width:100%}
label.f{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--mut);min-width:0}
a{color:var(--acc)}
.steps{margin:6px 0 10px;padding-left:20px}.steps li{margin:4px 0}
button{background:var(--acc);color:var(--accfg);border:0;border-radius:9px;padding:8px 14px;font-weight:600;cursor:pointer}
button.sec{background:var(--code);color:var(--fg)}
button.danger{background:var(--err);color:#fff}
button:disabled{opacity:.5;cursor:default}
input{background:var(--bg);color:var(--fg);border:1px solid var(--bd);border-radius:9px;padding:8px 10px;min-width:0}
.qr{width:240px;height:240px;background:#fff;border-radius:10px;padding:8px;flex:none}
.qr svg{width:100%;height:100%;display:block}
.code{font:700 30px/1 ui-monospace,Menlo,Consolas,monospace;letter-spacing:.12em}
pre{background:var(--code);border-radius:9px;padding:10px 12px;overflow:auto;margin:6px 0;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-all}
.snip{margin-bottom:12px}.snip .h{display:flex;justify-content:space-between;align-items:center;gap:8px;font-weight:600;font-size:14px}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{text-align:left;padding:6px 8px;border-bottom:1px solid var(--bd);vertical-align:top}
.mut{color:var(--mut)}.hide{display:none!important}
#toast{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);background:var(--fg);color:var(--bg);padding:8px 14px;border-radius:9px;opacity:0;transition:.2s;pointer-events:none}
#toast.on{opacity:1}
</style>
</head>
<body>
<main>
<div class="top"><h1>wa-mcp <span id="ver" class="pill"></span></h1><button id="signout" class="sec hide">Sign out</button></div>
<p class="sub">WhatsApp MCP server &mdash; link your account, then connect your AI client.</p>

<div id="auth" class="card hide">
  <h2>Access token required</h2>
  <p class="mut">This server is protected. Paste the token printed by <code>wa-mcp config --show-token</code>.</p>
  <div class="row"><input id="tok" type="password" placeholder="token" size="40"><button id="tokbtn">Save</button></div>
</div>

<div class="card" id="conn">
  <h2>WhatsApp</h2>
  <div class="row"><span id="state" class="pill">loading</span><span id="me"></span></div>
  <div id="sync" class="mut hide" style="margin-top:8px"></div>
  <div id="reason" class="mut hide" style="margin-top:8px"></div>
  <div id="linkbox" class="hide" style="margin-top:14px">
    <div class="row" style="align-items:flex-start">
      <div class="qr" id="qrbox"><div class="mut" style="padding:90px 0;text-align:center">Waiting for QR&hellip;</div></div>
      <div style="flex:1;min-width:230px">
        <b>Scan to link</b>
        <ol class="mut" style="padding-left:18px;margin:6px 0 14px"><li>Open WhatsApp on your phone</li><li>Settings &rarr; Linked devices &rarr; Link a device</li><li>Scan this QR code</li></ol>
        <b>Or use a pairing code</b>
        <div class="row" style="margin-top:6px"><input id="phone" placeholder="Phone with country code, e.g. 919876543210" size="30"><button id="pairbtn" class="sec">Get code</button></div>
        <div id="pairing" class="hide" style="margin-top:12px"><div class="code" id="paircode"></div><div class="mut">On your phone: Linked devices &rarr; Link a device &rarr; Link with phone number instead.</div></div>
      </div>
    </div>
  </div>
  <div id="logoutbox" class="hide" style="margin-top:12px"><button id="logout" class="danger">Log out &amp; unlink</button></div>
</div>

<div class="card" id="access">
  <h2>MCP link</h2>
  <div class="lbl">Server URL</div>
  <div class="field"><input id="mcpurl" readonly><button id="mcpurlcopy" class="sec">Copy</button></div>
  <div class="lbl">Access token <span class="mut" style="font-weight:400">(send as <code>Authorization: Bearer &lt;token&gt;</code>)</span></div>
  <div class="field"><input id="mcptok" type="password" readonly><button id="mcptokshow" class="sec">Show</button><button id="mcptokcopy" class="sec">Copy</button></div>
  <div class="row"><button id="mcprotate" class="sec">Generate new token</button><span id="mcpfixed" class="mut hide">Token is set by WA_MCP_TOKEN on the server.</span></div>
</div>

<div class="card">
  <h2>Connect your AI client</h2>
  <div id="snips"><span class="mut">Loading&hellip;</span></div>
</div>

<div class="card">
  <h2>AI analysis (Codex)</h2>
  <div class="row"><span id="cxstate" class="pill">Checking</span><span id="cxinfo" class="mut"></span></div>
  <div id="cxmsg" class="mut hide" style="margin-top:8px"></div>
  <div id="cxlogin" class="hide" style="margin-top:12px">
    <p class="mut" style="margin:0 0 10px">Sign in with your ChatGPT plan (Plus, Pro, Business&hellip;). wa-mcp runs analyses with Codex on your subscription; no API key needed.</p>
    <div class="row"><button id="cxdev">Sign in with ChatGPT</button><button id="cxbrow" class="sec">Sign in with a browser on this computer</button></div>
  </div>
  <div id="cxpend" class="hide" style="margin-top:12px">
    <div id="cxpdev">
      <ol class="steps">
        <li>Open <a id="cxurl" target="_blank" rel="noopener noreferrer"></a> (any device) and sign in to ChatGPT.</li>
        <li>Enter this code: <span class="code" id="cxcode" style="font-size:22px"></span> <button id="cxcopy" class="sec" style="padding:4px 10px">Copy</button></li>
      </ol>
    </div>
    <div id="cxpbrow"><p style="margin:0 0 8px"><a id="cxburl" target="_blank" rel="noopener noreferrer">Open the ChatGPT sign-in page</a> <span class="mut">(must be on the computer running wa-mcp)</span></p></div>
    <div class="row"><span class="mut">Waiting for you to finish signing in&hellip;</span><button id="cxcancel" class="sec">Cancel</button></div>
  </div>
  <div id="cxcfg" class="hide" style="margin-top:14px">
    <div class="row" style="align-items:flex-end">
      <label class="f">Model<select id="cxmodel"></select></label>
      <label class="f">Reasoning<select id="cxeffort"></select></label>
      <label class="f">Run analyses with<select id="cxprov"><option value="codex">Codex (this machine)</option><option value="client">My AI client</option></select></label>
    </div>
    <div id="cxdesc" class="mut" style="margin-top:6px"></div>
    <div class="row" style="margin-top:12px"><button id="cxout" class="sec">Sign out of Codex</button><button id="cxref" class="sec">Refresh</button></div>
  </div>
</div>

<div class="card">
  <h2>Webhooks</h2>
  <div id="hooks" class="mut">None yet. Create them from your AI client with the webhook tools.</div>
  <div id="dlv" style="margin-top:10px"></div>
</div>
<p class="mut" style="text-align:center">Unofficial WhatsApp client. Use responsibly &mdash; automation can get accounts banned.</p>
</main>
<div id="toast"></div>
<script>
(function(){
var $=function(i){return document.getElementById(i)};
var token=''; try{token=localStorage.getItem('wa_mcp_token')||''}catch(e){}
var lastQr='', snipsLoaded=false, LOGIN=__LOGIN_ENABLED__, remote=false;
function toast(t){var e=$('toast');e.textContent=t;e.className='on';setTimeout(function(){e.className=''},1800)}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function api(path,opts){
  opts=opts||{};opts.headers=opts.headers||{};
  if(token)opts.headers['Authorization']='Bearer '+token;
  if(opts.body&&typeof opts.body!=='string'){opts.body=JSON.stringify(opts.body);opts.headers['Content-Type']='application/json'}
  return fetch(path,opts).then(function(r){
    if(r.status===401){if(LOGIN){location.reload()}else{$('auth').className='card'}throw new Error('unauthorized')}
    $('auth').className='card hide';
    return r;
  });
}
function json(path,opts){return api(path,opts).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.statusText);return j})})}
var CLS={open:'ok',qr:'warn',pairing:'warn',connecting:'warn',idle:'',closed:'err',logged_out:'err'};
var TXT={open:'Connected',qr:'Waiting for scan',pairing:'Enter pairing code',connecting:'Connecting',idle:'Starting',closed:'Disconnected',logged_out:'Not linked'};
function render(s){
  $('ver').textContent='v'+s.version;
  if(s.remote!==remote){remote=!!s.remote;show('cxbrow',!remote)}
  var c=s.connection,st=c.state;
  $('state').textContent=TXT[st]||st;$('state').className='pill '+(CLS[st]||'');
  $('me').textContent=c.me?('as '+(c.me.name||'')+(c.me.phone?' (+'+c.me.phone+')':'')):'';
  var linking=(st==='qr'||st==='pairing'||st==='logged_out'||st==='idle'||st==='connecting')&&!c.me;
  $('linkbox').className=(st==='qr'||st==='pairing'||st==='logged_out')?'':'hide';
  $('logoutbox').className=(st==='open')?'':'hide';
  var h=c.history_sync;
  if(st==='open'&&h&&(h.in_progress||h.messages_synced>0)){$('sync').className='mut';$('sync').textContent=(h.in_progress?'Syncing history: ':'History synced: ')+h.messages_synced+' messages'}else $('sync').className='mut hide';
  if(c.last_disconnect_reason&&st!=='open'){$('reason').className='mut';$('reason').textContent='Last disconnect: '+c.last_disconnect_reason}else $('reason').className='mut hide';
  if(st==='qr'&&c.qr_id!==lastQr){lastQr=c.qr_id;$('qrbox').innerHTML='<img alt="QR" style="width:100%;height:100%" src="">';fetchQr()}
  if(st!=='qr'&&lastQr){lastQr='';$('qrbox').innerHTML='<div class="mut" style="padding:90px 0;text-align:center">'+(st==='pairing'?'Using pairing code':'Waiting for QR&hellip;')+'</div>'}
  if(c.pairing_code){$('pairing').className='';$('paircode').textContent=c.pairing_code}else $('pairing').className='hide';
}
var ai=null,aiTimer=null,modelsKey='',wasPending=false;
function show(id,on){$(id).className=$(id).className.replace(/ ?hide/g,'')+(on?'':' hide')}
function loadAi(refresh){
  json('/api/ai'+(refresh?'?refresh=1':'')).then(renderAi).catch(function(e){$('cxstate').textContent='Error';$('cxinfo').textContent=e.message});
}
function renderAi(a){
  ai=a;var x=a.codex,si=a.sign_in||{},pending=si.state==='pending';
  if(wasPending&&si.state==='success'){toast('Signed in to Codex');modelsKey=''}
  wasPending=pending;
  var signed=x&&x.path&&x.logged_in!==false;
  if(!x||!x.path){$('cxstate').textContent='Codex not installed';$('cxstate').className='pill warn';$('cxinfo').innerHTML='Install it with <code>npm i -g @openai/codex</code>, then reload. Until then your AI client does the analysis.'}
  else if(!signed){$('cxstate').textContent='Not signed in';$('cxstate').className='pill warn';$('cxinfo').textContent=x.version||''}
  else{$('cxstate').textContent='Signed in';$('cxstate').className='pill ok';$('cxinfo').textContent=(x.detail||'')+(x.version?' \u00b7 '+x.version:'')}
  show('cxlogin',!!(x&&x.path)&&!signed&&!pending);
  show('cxpend',pending);
  if(pending){
    var dev=si.method==='device';show('cxpdev',dev);show('cxpbrow',!dev);
    if(dev){$('cxurl').href=si.url||'#';$('cxurl').textContent=si.url||'';$('cxcode').textContent=si.code||''}
    else $('cxburl').href=si.url||'#';
  }
  var m=si.state==='failed'||si.state==='cancelled'?si.message:'';
  $('cxmsg').textContent=m||'';show('cxmsg',!!m);
  show('cxcfg',!!signed&&!pending);
  if(signed)renderModels(a);
  clearTimeout(aiTimer);if(pending)aiTimer=setTimeout(function(){loadAi(false)},3000);
}
function renderModels(a){
  var models=a.models||[],c=a.config||{};
  var key=JSON.stringify([models.map(function(m){return m.slug}),c]);
  if(key===modelsKey)return;modelsKey=key;
  var sel=$('cxmodel');sel.innerHTML='';
  var def=document.createElement('option');def.value='';def.textContent='Codex default';sel.appendChild(def);
  var known=false;
  models.forEach(function(m){var o=document.createElement('option');o.value=m.slug;o.textContent=m.name;if(m.slug===c.model)known=true;sel.appendChild(o)});
  if(c.model&&!known){var o=document.createElement('option');o.value=c.model;o.textContent=c.model;sel.appendChild(o)}
  sel.value=c.model||'';
  $('cxprov').value=c.provider||'codex';
  renderEffort();
  if(a.models_error){$('cxdesc').textContent='Could not load models: '+a.models_error}
}
function currentModel(){var v=$('cxmodel').value;return (ai&&ai.models||[]).filter(function(m){return m.slug===v})[0]||null}
function renderEffort(){
  var m=currentModel(),c=(ai&&ai.config)||{},sel=$('cxeffort');sel.innerHTML='';
  var levels=m?m.reasoning_levels:['low','medium','high','xhigh'];
  var d=document.createElement('option');d.value='';d.textContent='Default'+(m&&m.default_reasoning?' ('+m.default_reasoning+')':'');sel.appendChild(d);
  levels.forEach(function(l){var o=document.createElement('option');o.value=l;o.textContent=l;sel.appendChild(o)});
  sel.value=levels.indexOf(c.reasoning_effort)>=0?c.reasoning_effort:'';
  $('cxdesc').textContent=m&&m.description?m.description:'';
}
function saveAi(patch){
  json('/api/ai/config',{method:'POST',body:patch}).then(function(c){ai.config=c;modelsKey='';renderModels(ai);toast('Saved')}).catch(function(e){toast(e.message);modelsKey='';renderModels(ai)});
}
$('cxmodel').onchange=function(){renderEffort();saveAi({model:$('cxmodel').value||null,reasoning_effort:$('cxeffort').value||null})};
$('cxeffort').onchange=function(){saveAi({reasoning_effort:$('cxeffort').value||null})};
$('cxprov').onchange=function(){saveAi({provider:$('cxprov').value})};
function startLogin(method){
  var b=method==='device'?$('cxdev'):$('cxbrow');b.disabled=true;
  json('/api/ai/login',{method:'POST',body:{method:method}}).then(function(s){
    loadAi(false);
    if(method==='browser'&&s.url)window.open(s.url,'_blank','noopener');
  }).catch(function(e){toast(e.message)}).then(function(){b.disabled=false});
}
$('cxdev').onclick=function(){startLogin('device')};
$('cxbrow').onclick=function(){startLogin('browser')};
$('cxcancel').onclick=function(){json('/api/ai/login',{method:'POST',body:{cancel:true}}).then(function(){loadAi(false)}).catch(function(e){toast(e.message)})};
$('cxcopy').onclick=function(){copyBtn($('cxcode').textContent)()};
$('cxout').onclick=function(){
  if(!confirm('Sign out of Codex on this computer? (This also signs out the codex CLI.)'))return;
  json('/api/ai/logout',{method:'POST'}).then(function(){toast('Signed out');modelsKey='';loadAi(true)}).catch(function(e){toast(e.message)});
};
$('cxref').onclick=function(){modelsKey='';loadAi(true)};

function fetchQr(){
  api('/api/qr.svg').then(function(r){return r.ok?r.text():null}).then(function(svg){
    if(svg){var b=$('qrbox');b.innerHTML=svg}
  }).catch(function(){});
}
function poll(){
  json('/api/status').then(render).catch(function(){}).then(function(){setTimeout(poll,2000)});
}
function copyBtn(text){return function(){
  if(navigator.clipboard)navigator.clipboard.writeText(text).then(function(){toast('Copied')},function(){toast('Copy failed')});
  else{var t=document.createElement('textarea');t.value=text;document.body.appendChild(t);t.select();document.execCommand('copy');t.remove();toast('Copied')}
}}
var TITLES=[['claude_code_http','Claude Code (HTTP)'],['claude_code_stdio','Claude Code (stdio)'],['claude_desktop','Claude Desktop (claude_desktop_config.json)'],['codex_toml','Codex (~/.codex/config.toml)'],['codex_http_toml','Codex (HTTP)'],['cursor','Cursor (~/.cursor/mcp.json)']];
function loadSnips(){
  json('/api/config-snippets').then(function(s){
    var box=$('snips');box.innerHTML='';snipsLoaded=true;
    TITLES.filter(function(t){return !s.remote||/http|cursor/.test(t[0])}).forEach(function(t){
      var d=document.createElement('div');d.className='snip';
      d.innerHTML='<div class="h"><span>'+t[1]+'</span><button class="sec">Copy</button></div><pre></pre>';
      d.querySelector('pre').textContent=s.snippets[t[0]];
      d.querySelector('button').onclick=copyBtn(s.snippets[t[0]]);
      box.appendChild(d);
    });
  }).catch(function(){});
}
function loadHooks(){
  json('/api/webhooks').then(function(w){
    var l=w.webhooks||[];
    if(!l.length){$('hooks').innerHTML='<span class="mut">None yet. Create them from your AI client with the webhook tools.</span>'}
    else{
      var h='<table><tr><th>Name</th><th>URL</th><th>Events</th><th></th></tr>';
      l.forEach(function(x){h+='<tr><td>'+esc(x.name)+(x.enabled?'':' <span class="pill">off</span>')+'</td><td>'+esc(x.url)+'</td><td>'+esc((x.events||[]).join(', '))+'</td><td><button class="sec" data-id="'+x.id+'">Test</button></td></tr>'});
      $('hooks').innerHTML=h+'</table>';
      Array.prototype.forEach.call($('hooks').querySelectorAll('button[data-id]'),function(b){b.onclick=function(){
        b.disabled=true;json('/api/webhooks/'+b.getAttribute('data-id')+'/test',{method:'POST'}).then(function(r){toast(r.ok?'Delivered ('+(r.status||'ok')+')':'Failed: '+(r.error||r.status));loadHooks()}).catch(function(e){toast(e.message)}).then(function(){b.disabled=false});
      }});
    }
  }).catch(function(){});
  json('/api/deliveries').then(function(d){
    var l=d.deliveries||[];
    if(!l.length){$('dlv').innerHTML='';return}
    var h='<div class="mut" style="margin-bottom:4px">Recent deliveries</div><table><tr><th>When</th><th>Event</th><th>Status</th><th>Attempts</th></tr>';
    l.forEach(function(x){h+='<tr><td>'+new Date(x.created_at).toLocaleString()+'</td><td>'+esc(x.event)+'</td><td><span class="pill '+(x.status==='success'?'ok':x.status==='failed'?'err':'warn')+'">'+x.status+'</span>'+(x.last_error?' <span class="mut">'+esc(x.last_error)+'</span>':'')+'</td><td>'+x.attempts+'</td></tr>'});
    $('dlv').innerHTML=h+'</table>';
  }).catch(function(){});
}
$('pairbtn').onclick=function(){
  var p=$('phone').value.replace(/\\D/g,'');if(p.length<6){toast('Enter the phone number with country code');return}
  $('pairbtn').disabled=true;
  json('/api/pair',{method:'POST',body:{phone:p}}).then(function(r){$('pairing').className='';$('paircode').textContent=r.code}).catch(function(e){toast(e.message)}).then(function(){$('pairbtn').disabled=false});
};
$('logout').onclick=function(){
  if(!confirm('Log out and unlink this device from WhatsApp? Stored messages are kept.'))return;
  json('/api/logout',{method:'POST'}).then(function(){toast('Logged out')}).catch(function(e){toast(e.message)});
};
$('tokbtn').onclick=function(){token=$('tok').value.trim();try{localStorage.setItem('wa_mcp_token',token)}catch(e){}snipsLoaded=false;loadSnips();loadHooks()};
function renderAccess(a){
  $('mcpurl').value=a.mcp_url;$('mcptok').value=a.token||'';
  $('mcpurlcopy').onclick=function(){copyBtn($('mcpurl').value)()};
  $('mcptokcopy').onclick=function(){copyBtn($('mcptok').value)()};
  show('mcprotate',!a.token_fixed);show('mcpfixed',!!a.token_fixed);
}
function loadAccess(){json('/api/access').then(renderAccess).catch(function(){})}
$('mcptokshow').onclick=function(){var t=$('mcptok');var hidden=t.type==='password';t.type=hidden?'text':'password';$('mcptokshow').textContent=hidden?'Hide':'Show'};
$('mcprotate').onclick=function(){
  if(!confirm('Generate a new access token? Every AI client using the old one stops working until you update it.'))return;
  json('/api/access/rotate',{method:'POST'}).then(function(a){renderAccess(a);snipsLoaded=false;loadSnips();toast('New token ready')}).catch(function(e){toast(e.message)});
};
if(LOGIN){show('signout',true);$('signout').onclick=function(){fetch('/logout',{method:'POST'}).then(function(){location.reload()})}}
poll();loadSnips();loadHooks();loadAi(false);loadAccess();setInterval(loadHooks,10000);
})();
</script>
</body>
</html>`


/** Sign-in page shown instead of the setup page when page login is enabled and there is no session. */
export const LOGIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>wa-mcp sign in</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#14181f;--mut:#667085;--bd:#e3e6ec;--acc:#12a150;--accfg:#fff;--err:#c0262d}
@media (prefers-color-scheme:dark){:root{--bg:#0e1116;--card:#171b22;--fg:#e8ebf0;--mut:#8b94a3;--bd:#262c36;--acc:#2bc46d;--accfg:#06210f;--err:#ff6b70}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:16px}
form{background:var(--card);border:1px solid var(--bd);border-radius:14px;padding:24px;width:100%;max-width:360px}
h1{font-size:20px;margin:0 0 4px}p{color:var(--mut);margin:0 0 18px;font-size:14px}
input{width:100%;font:inherit;background:var(--bg);color:var(--fg);border:1px solid var(--bd);border-radius:9px;padding:10px 12px;margin-bottom:12px}
button{width:100%;font:inherit;background:var(--acc);color:var(--accfg);border:0;border-radius:9px;padding:10px 14px;font-weight:600;cursor:pointer}
button:disabled{opacity:.6;cursor:default}
#err{color:var(--err);font-size:14px;min-height:21px;margin-top:10px}
</style>
</head>
<body>
<form id="f">
<h1>wa-mcp</h1>
<p>Sign in to manage this WhatsApp MCP server.</p>
<input id="pw" type="password" autocomplete="current-password" placeholder="Password" autofocus required>
<button id="go" type="submit">Sign in</button>
<div id="err" role="alert"></div>
</form>
<script>
(function(){
var f=document.getElementById('f'),pw=document.getElementById('pw'),go=document.getElementById('go'),err=document.getElementById('err');
f.onsubmit=function(e){
  e.preventDefault();go.disabled=true;err.textContent='';
  fetch('/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pw.value})})
    .then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||'Sign in failed');location.reload()})})
    .catch(function(x){err.textContent=x.message;pw.select()})
    .then(function(){go.disabled=false});
};
})();
</script>
</body>
</html>`
