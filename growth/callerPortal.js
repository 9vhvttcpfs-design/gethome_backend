// The cold-caller page served at /caller. Plain HTML + JS (no build step), same style as /admin-tools.
// Content comes from the API and is only ever written with textContent.
module.exports = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>GetHome Callers</title>
<meta name="theme-color" content="#0a2240">
<link rel="icon" type="image/png" href="/caller-icon.png">
<link rel="apple-touch-icon" href="/caller-icon.png">
<link rel="manifest" href="/caller.webmanifest">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="GH Callers">
<style>
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f4f6f9;color:#0f172a}
.wrap{max-width:560px;margin:0 auto;padding:16px}
h1{font-size:20px;margin:0}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px;margin:12px 0}
input,select,textarea,button{font:inherit}
input,select,textarea{width:100%;padding:10px;border:1px solid #cbd5e1;border-radius:8px;margin:4px 0 10px;background:#fff}
label{font-size:13px;color:#475569}
button{background:#0a2240;color:#fff;border:0;border-radius:8px;padding:10px 14px;cursor:pointer;font-weight:600}
button.sec{background:#e2e8f0;color:#0f172a}
button:disabled{opacity:.5;cursor:default}
a.call{display:inline-block;background:#16a34a;color:#fff;text-decoration:none;border-radius:8px;padding:10px 16px;font-weight:700;margin-right:8px}
.msg{font-size:13px;color:#64748b;min-height:18px}
.err{color:#b91c1c}.ok{color:#15803d}
.bar{height:10px;background:#e2e8f0;border-radius:6px;overflow:hidden;margin:8px 0}
.bar>div{height:100%;background:#0a2240}
.bar.done>div{background:#16a34a}
.top{display:flex;justify-content:space-between;align-items:center}
.phone{font-size:20px;font-weight:700;letter-spacing:.5px;margin:6px 0}
.name{font-weight:700}
.sub{font-size:13px;color:#64748b}
.logo{width:44px;height:44px;border-radius:10px;object-fit:contain;background:#fff}
.who{display:flex;align-items:center;gap:10px}
.rule{background:#fff7ed;border:1px solid #fdba74;color:#9a3412;border-radius:10px;padding:10px 12px;font-size:14px;margin:12px 0}
.kind{display:inline-block;font-size:12px;font-weight:700;border-radius:6px;padding:2px 8px;margin-bottom:6px;color:#fff;background:#475569}
.kind.agent{background:#0a2240}.kind.mover{background:#c2410c}.kind.cleaner{background:#0e7490}.kind.fumigator{background:#7c3aed}
.badge{display:inline-block;font-size:12px;border-radius:99px;padding:2px 10px;background:#dcfce7;color:#166534;font-weight:600}
</style></head><body>
<div class="wrap">
  <div id="login" class="card">
    <img class="logo" src="/caller-icon.png" alt="GetHome" onerror="this.style.display='none'">
    <h1>GetHome Callers</h1>
    <p class="sub">Sign in with the email and password the admin gave you.</p>
    <label for="em">Email</label><input id="em" type="email" autocomplete="username">
    <label for="pw">Password</label><input id="pw" type="password" autocomplete="current-password">
    <button id="go">Sign in</button>
    <div id="lmsg" class="msg err"></div>
  </div>
  <div id="app" style="display:none">
    <div class="top"><div class="who"><img class="logo" src="/caller-icon.png" alt="GetHome" onerror="this.style.display='none'"><h1 id="hi"></h1></div><button class="sec" id="out">Sign out</button></div>
    <div class="card">
      <div class="top"><strong id="ptxt"></strong><span id="pbadge"></span></div>
      <div class="bar" id="pbar"><div id="pfill" style="width:0"></div></div>
      <div class="sub">Your daily target resets at midnight (Lagos time). New numbers arrive automatically as you finish calls.</div>
    </div>
    <div class="rule"><strong>Keep every call under 1 minute.</strong> Introduce GetHome, ask your question, note the answer and end the call. Calls longer than 1 minute are flagged to the admin.<br><strong>Call every number within 2 days.</strong> Numbers not called after 2 days are taken back and given to another caller.</div>
    <div id="list"></div>
    <div id="amsg" class="msg"></div>
  </div>
</div>
<script>
var token=localStorage.getItem('gh_caller_token'),state=null,started={};
var LABELS={answered_interested:'Answered - interested',answered_not_interested:'Answered - not interested',callback:'Asked me to call back',no_answer:'No answer',busy:'Busy / rejected',voicemail:'Voicemail',wrong_number:'Wrong number',do_not_call:'Asked not to be called again'};
function $(id){return document.getElementById(id);}
function mk(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e;}
function api(path,method,body,isForm){
  var h={};if(token)h.Authorization='Bearer '+token;if(body&&!isForm)h['Content-Type']='application/json';
  return fetch(path,{method:method,headers:h,body:body?(isForm?body:JSON.stringify(body)):undefined}).then(function(r){
    return r.json().catch(function(){return {};}).then(function(j){
      if(r.status===401&&token&&path!=='/api/caller/login'){signOut();throw new Error(j.error||'Please sign in again');}
      if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j;});});
}
function signOut(){token=null;localStorage.removeItem('gh_caller_token');$('app').style.display='none';$('login').style.display='block';}
$('go').onclick=function(){
  $('lmsg').textContent='';$('go').disabled=true;
  api('/api/caller/login','POST',{email:$('em').value.trim(),password:$('pw').value}).then(function(j){
    token=j.token;localStorage.setItem('gh_caller_token',token);$('pw').value='';load();
  }).catch(function(e){$('lmsg').textContent=e.message;}).then(function(){$('go').disabled=false;});
};
$('pw').onkeydown=function(e){if(e.key==='Enter')$('go').onclick();};
$('out').onclick=function(){api('/api/caller/logout','POST').catch(function(){});signOut();};
function load(){
  $('amsg').textContent='';
  api('/api/caller/me','GET').then(function(d){state=d;$('login').style.display='none';$('app').style.display='block';render();})
    .catch(function(e){if(token){$('amsg').className='msg err';$('amsg').textContent=e.message;}});
}
function render(){
  var d=state,p=d.progress;
  $('hi').textContent='Hi, '+d.caller.full_name.split(' ')[0];
  $('ptxt').textContent=p.done+' of '+p.target+' calls today';
  $('pfill').style.width=Math.min(100,Math.round(p.done/p.target*100))+'%';
  $('pbar').className='bar'+(p.completed?' done':'');
  $('pbadge').textContent='';if(p.completed){var b=mk('span','badge','Daily target done');$('pbadge').appendChild(b);}
  var list=$('list');list.textContent='';
  if(!d.waiting.length){list.appendChild(mk('div','card sub',p.completed?'You have finished today. Well done.':'No numbers waiting right now. Check again shortly - the admin may need to add more prospects.'));return;}
  d.waiting.forEach(function(w){list.appendChild(card(w));});
}
var KINDS={independent_agent:['Real estate agent','agent'],established_agency:['Real estate agency','agent'],commercial_agent:['Commercial agent','agent'],residential_agent:['Residential agent','agent'],property_consultant:['Property consultant','agent'],moving_company:['Moving company / movers','mover'],cleaning_company:['Cleaning company','cleaner'],fumigation_company:['Fumigation company','fumigator'],interior_decor_company:['Interior decor company','cleaner'],security_company:['Security installer','mover'],solar_company:['Solar installer','fumigator'],shortlet_host:['Shortlet host','agent'],other:['Other business','']};
function card(w){
  var pr=w.prospect||{},c=mk('div','card');
  var k=KINDS[pr.category]||(pr.type==='agent'?['Real estate agent','agent']:pr.type==='agency'?['Real estate agency','agent']:null);
  if(k)c.appendChild(mk('span','kind '+k[1],k[0]));
  c.appendChild(mk('div','name',pr.agency_name||pr.name||'Unnamed'));
  if(pr.agency_name&&pr.name)c.appendChild(mk('div','sub',pr.name));
  c.appendChild(mk('div','sub',[pr.city,pr.state].filter(Boolean).join(', ')));
  c.appendChild(mk('div','phone',pr.phone?'+'+String(pr.phone).replace(/^\\+/,''):'No number'));
  if(w.is_callback&&pr.next_follow_up)c.appendChild(mk('div','msg err','Call back asked for: '+new Date(pr.next_follow_up).toLocaleString()));
  if(w.bounced_email)c.appendChild(mk('div','msg err','Email to '+w.bounced_email+' bounced. Ask for the correct address and put it in your notes.'));
  if(pr.notes)c.appendChild(mk('div','sub',pr.notes));
  var row=mk('div');row.style.marginTop='8px';
  if(pr.phone){var a=mk('a','call','Call');a.href='tel:+'+String(pr.phone).replace(/\\D/g,'');a.onclick=function(){started[w.id]=new Date().toISOString();};row.appendChild(a);}
  var log=mk('button','sec','Log result');row.appendChild(log);c.appendChild(row);
  var form=null;
  log.onclick=function(){if(form){form.remove();form=null;return;}form=logForm(w,function(){c.remove();});c.appendChild(form);};
  return c;
}
function logForm(w,done){
  var f=mk('div');f.style.marginTop='12px';
  f.appendChild(mk('label',null,'What happened?'));
  var sel=mk('select');sel.appendChild(new Option('Choose...',''));
  state.outcomes.forEach(function(o){sel.appendChild(new Option(LABELS[o]||o,o));});f.appendChild(sel);
  var cbWrap=mk('div');cbWrap.style.display='none';cbWrap.appendChild(mk('label',null,'Call back at'));
  var cb=mk('input');cb.type='datetime-local';cbWrap.appendChild(cb);f.appendChild(cbWrap);
  f.appendChild(mk('label',null,'Notes (required if interested)'));
  var notes=mk('textarea');notes.rows=3;notes.maxLength=2000;f.appendChild(notes);
  f.appendChild(mk('label',null,'Call length in minutes (optional)'));
  var mins=mk('input');mins.type='number';mins.min='0';mins.step='0.5';
  if(started[w.id])mins.value=Math.max(0,Math.round((Date.now()-new Date(started[w.id]).getTime())/30000)/2);
  f.appendChild(mins);
  var warn=mk('div','msg err');warn.style.marginTop='-6px';
  function chk(){warn.textContent=Number(mins.value)>1?'This call was over 1 minute. Please keep calls under 1 minute.':'';}
  mins.oninput=chk;chk();f.appendChild(warn);
  f.appendChild(mk('label',null,'Recording (optional audio file)'));
  var file=mk('input');file.type='file';file.accept='audio/*';f.appendChild(file);
  var msg=mk('div','msg');var send=mk('button',null,'Save result');
  sel.onchange=function(){cbWrap.style.display=sel.value==='callback'?'block':'none';};
  send.onclick=function(){
    if(!sel.value){msg.className='msg err';msg.textContent='Choose what happened.';return;}
    var fd=new FormData();fd.append('outcome',sel.value);fd.append('notes',notes.value);
    if(sel.value==='callback')fd.append('callback_at',cb.value?new Date(cb.value).toISOString():'');
    if(mins.value!=='')fd.append('duration_seconds',String(Math.round(Number(mins.value)*60)));
    if(started[w.id])fd.append('call_started_at',started[w.id]);
    if(file.files[0])fd.append('recording',file.files[0]);
    send.disabled=true;msg.className='msg';msg.textContent=file.files[0]?'Saving and uploading the recording...':'Saving...';
    api('/api/caller/calls/'+w.id+'/complete','POST',fd,true).then(function(){delete started[w.id];load();})
      .catch(function(e){send.disabled=false;msg.className='msg err';msg.textContent=e.message;});
  };
  f.appendChild(send);f.appendChild(msg);return f;
}
if(token)load();
</script></body></html>`;
