'use strict';
const $ = s => document.querySelector(s);
const welcome = $('#welcome'), auth = $('#auth'), chat = $('#chat'), app = $('#app');
let mode='login', token='', user=null, active=null, generating=false, aborter=null;
const HISTORY_KEY='CodexisDesktop_history', ACTIVE_KEY='CodexisDesktop_active', TOKEN_KEY='CodexisDesktop_token';
let sessions=[];
try{sessions=JSON.parse(localStorage.getItem(HISTORY_KEY)||'[]')}catch(e){sessions=[]}

function show(view){welcome.style.display=view==='welcome'?'flex':'none';auth.style.display=view==='auth'?'flex':'none';chat.style.display=view==='chat'?'block':'none'}
function save(){try{localStorage.setItem(HISTORY_KEY,JSON.stringify(sessions));if(active)localStorage.setItem(ACTIVE_KEY,active)}catch(e){}}
function newSession(title='New chat'){const s={id:'c'+Date.now()+Math.random().toString(36).slice(2,7),title,updated:Date.now(),msgs:[]};sessions.unshift(s);active=s.id;save();return s}
function session(){let s=sessions.find(x=>x.id===active);if(!s)s=newSession();return s}
function renderHistory(){const h=$('#history');h.innerHTML='';sessions.sort((a,b)=>b.updated-a.updated).forEach(s=>{const b=document.createElement('button');b.className='history-item'+(s.id===active?' active':'');b.innerHTML='<b></b><span>'+new Date(s.updated).toLocaleString([],{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})+'</span>';b.firstChild.textContent=s.title;b.onclick=()=>openSession(s.id);h.appendChild(b)});$('#historyCount').textContent=sessions.length}
function openSession(id){active=id;save();renderHistory();renderChat();show('chat')}
function renderChat(){const s=session(),list=$('#chatList');list.innerHTML='';$('#chatTitle').textContent=s.title;s.msgs.forEach(m=>{const d=document.createElement('div');d.className='message '+(m.role==='user'?'user':'ai');d.innerHTML='<div class="bubble"></div>';d.firstChild.textContent=m.text;list.appendChild(d)});list.scrollTop=list.scrollHeight}
function openChat(prompt){if(!active)newSession(prompt.slice(0,36));const s=session();if(prompt){s.msgs.push({role:'user',text:prompt});s.title=s.title==='New chat'?prompt.slice(0,36):s.title;s.updated=Date.now();save();renderChat();show('chat');sendPrompt(prompt)}}
async function authApi(path,body){const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','X-Auth-Token':token},body:JSON.stringify(body)});const d=await r.json().catch(()=>({}));if(r.status===401&&mode==='signup')throw new Error('Could not create account');if(!r.ok)throw new Error(d.error||'Request failed');return d}
async function signIn(){const email=$('#emailInput').value.trim(),password=$('#passInput').value;if(!email||password.length<6){$('#authMsg').textContent='Enter a valid email and password (min 6 characters).';return}$('#authMsg').textContent='Connecting…';try{const d=await authApi(mode==='signup'?'/api/auth/register':'/api/auth/login',{email,password,name:$('#nameInput').value.trim()||email.split('@')[0]});token=d.token;user=d.user;localStorage.setItem(TOKEN_KEY,token);$('#accountName').textContent=user.name||user.email;$('#authMsg').textContent='';show('welcome')}catch(e){$('#authMsg').textContent=e.message}}

function detectTask(prompt){const t=prompt.toLowerCase();if(/\b(flier|flyer|poster|banner|brochure)\b/.test(t))return 'flier';if(/\b(website|landing page|web page|store|site)\b/.test(t))return 'website';if(/\b(app|mobile|android|ios|mvp)\b/.test(t))return 'app';if(/\b(image|picture|photo|artwork|logo)\b/.test(t))return 'picture';if(/\b(video|reel|clip|animation)\b/.test(t))return 'video';return 'chat'}
const STAGES={flier:['Writing headline copy…','Choosing Poppins hierarchy…','Composing cut-out artwork…','Applying grain + blur…','Rendering premium flier…'],website:['Planning the React structure…','Building navigation…','Writing hero section…','Generating polished sections…','Packaging the live preview…'],app:['Planning MVP features…','Mapping app screens…','Designing core components…','Applying mobile UI…','Preparing the build…'],picture:['Refining the prompt…','Composing the scene…','Selecting colors + lighting…','Rendering HD artwork…','Adding final polish…'],video:['Writing the visual direction…','Setting camera motion…','Composing the HD frames…','Rendering the clip…','Preparing MP4…'],chat:['Understanding the request…','Thinking through details…','Writing the response…','Checking the answer…','Ready']};

async function sendPrompt(prompt){
  if(!prompt.trim()||generating)return;
  if(!token){show('auth');return}
  show('chat'); const s=session();
  if(s.msgs[s.msgs.length-1]?.text!==prompt)s.msgs.push({role:'user',text:prompt});
  s.title=s.title==='New chat'?prompt.slice(0,42):s.title;s.updated=Date.now();save();renderChat();
  generating=true;aborter=new AbortController();
  const send=$('#chatSend');send.innerHTML='<i class="bi bi-square-fill"></i>';send.title='Stop generation';
  const list=$('#chatList');
  const d=document.createElement('div');d.className='message ai';
  d.innerHTML='<div class="bubble gen-bubble"><div class="gen-top"><span class="dots"><i></i><i></i><i></i></span><span class="gen-stage">Starting…</span></div><div class="gen-progress"><i></i></div><div class="gen-text"></div></div>';list.appendChild(d);
  const stageEl=d.querySelector('.gen-stage'),bar=d.querySelector('.gen-progress i'),textEl=d.querySelector('.gen-text');
  const task=detectTask(prompt),stages=STAGES[task];let pct=6,si=0;
  stageEl.textContent=stages[0];bar.style.width=pct+'%';
  const stageTimer=setInterval(()=>{if(si<stages.length-1){si++;stageEl.textContent=stages[si]}pct=Math.min(92,pct+(si<3?11:7));bar.style.width=pct+'%'},1800);
  let live='',err=null;
  try{
    const r=await fetch('/api/ai?target=gen&path='+encodeURIComponent('/v1/chat/completions'),{method:'POST',signal:aborter.signal,headers:{'Content-Type':'application/json','X-Auth-Token':token},body:JSON.stringify({model:'gpt-6-luna',messages:[{role:'system',content:'You are CODEXIS by Blubrands AI. Be warm, sharp and customer-first. Ask clarifying questions before substantial creative work. Follow the requested format exactly.'},{role:'user',content:prompt}],stream:true})});
    if(!r.ok){const q=await r.json().catch(()=>({}));throw new Error(q.error||'Generation failed')}
    const reader=r.body?.getReader?.(),dec=new TextDecoder();
    if(reader){let buf='';while(true){const x=await reader.read();if(x.done)break;buf+=dec.decode(x.value,{stream:true});const lines=buf.split('\n');buf=lines.pop()||'';for(const line of lines){if(!line.startsWith('data:'))continue;const raw=line.slice(5).trim();if(!raw||raw==='[DONE]')continue;try{const j=JSON.parse(raw);const chunk=j.choices?.[0]?.delta?.content||'';if(chunk){live+=chunk;textEl.textContent=live;list.scrollTop=list.scrollHeight}}catch(e){}}}
    }else{const j=await r.json();live=j.choices?.[0]?.message?.content||j.error||'';textEl.textContent=live}
  }catch(e){
    if(e.name==='AbortError')live+=live?'\n\nStopped.':'Generation stopped.';
    else if(!live){
      // SixMinds/LIX-style fallback: retry once on the classic text endpoint
      try{const r2=await fetch('/api/ai?target=text&path='+encodeURIComponent('/openai'),{method:'POST',signal:aborter.signal,headers:{'Content-Type':'application/json','X-Auth-Token':token},body:JSON.stringify({model:'gpt-6-luna',messages:[{role:'user',content:prompt}]})});
        if(r2.ok){const j2=await r2.json().catch(()=>({}));const c2=j2.choices&&j2.choices[0]&&j2.choices[0].message.content;live=Array.isArray(c2)?c2.map(x=>(x&&x.text)||'').join(''):(c2||'');if(live)textEl.textContent=live}
        if(!live)err=e.message||'Generation failed.';
      }catch(e2){if(e2.name==='AbortError')live='Generation stopped.';else err=e.message||'Generation failed.'}
    }else err=e.message||'Generation failed.';
    textEl.textContent=live||err}
  clearInterval(stageTimer);bar.style.width='100%';stageEl.textContent=err?'Could not complete':'Complete';
  setTimeout(()=>{d.querySelector('.gen-top')?.remove();d.querySelector('.gen-progress')?.remove();const clean=(live||err||'Generation stopped.').trim();textEl.textContent=clean;s.msgs.push({role:'assistant',text:clean});s.updated=Date.now();save();renderHistory()},300);
  generating=false;send.innerHTML='<i class="bi bi-arrow-up"></i>';send.title='Send';aborter=null;
}

$('#newChat').onclick=()=>{active=null;save();newSession();renderHistory();renderChat();show('welcome')};
$('#historyBtn').onclick=()=>app.classList.toggle('show-history');
$('#accountBtn').onclick=$('#accountIcon').onclick=()=>show('auth');
$('#loginTab').onclick=()=>{mode='login';$('#loginTab').classList.add('active');$('#signupTab').classList.remove('active');$('#nameInput').style.display='none';$('#authTitle').textContent='Welcome back';$('#authSubmit').textContent='Continue'};
$('#signupTab').onclick=()=>{mode='signup';$('#signupTab').classList.add('active');$('#loginTab').classList.remove('active');$('#nameInput').style.display='block';$('#authTitle').textContent='Create your account';$('#authSubmit').textContent='Create account'};
$('#authSubmit').onclick=signIn;
$('#welcomeSend').onclick=()=>{const i=$('#welcomePrompt');openChat(i.value.trim());i.value=''};
$('#welcomePrompt').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();$('#welcomeSend').click()}};
$('#chatSend').onclick=()=>{if(generating&&aborter){aborter.abort();return}const i=$('#chatPrompt'),v=i.value.trim();if(v){i.value='';sendPrompt(v)}};
$('#chatPrompt').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();$('#chatSend').click()}};
$('.welcome-grid').onclick=e=>{const b=e.target.closest('[data-prompt]');if(b)openChat(b.dataset.prompt)};

(async()=>{token=localStorage.getItem(TOKEN_KEY)||'';active=localStorage.getItem(ACTIVE_KEY)||null;if(token){try{const d=await fetch('/api/auth/me',{headers:{'X-Auth-Token':token}}).then(r=>r.json());if(d.user){user=d.user;$('#accountName').textContent=user.name||user.email}}catch(e){}}renderHistory();if(active&&sessions.some(s=>s.id===active)){openSession(active)}else show('welcome')})();
