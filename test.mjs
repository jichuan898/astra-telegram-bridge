import {DatabaseSync} from 'node:sqlite'
import {timingSafeEqual,createHash,createHmac} from 'node:crypto'
import assert from 'node:assert/strict'
import w from './worker.js'
crypto.subtle.timingSafeEqual=timingSafeEqual
const db=new DatabaseSync(':memory:')
const DB={prepare(sql){const s=db.prepare(sql);let args=[];return {bind(...p){args=p;return this},first(){return s.get(...args)},run(){return {meta:s.run(...args)}}}}}
const jobs=[],ctx={waitUntil(p){jobs.push(p)}},drain=()=>Promise.all(jobs.splice(0)),out=[]
const origin='https://test.invalid',env={DB,BOT_TOKEN:'123:'+'x'.repeat(26),ADMIN_KEY:'k'.repeat(32)}
const post=(path,obj={},headers={})=>w.fetch(new Request(origin+path,{method:'POST',body:obj instanceof URLSearchParams?obj:JSON.stringify(obj),headers}),env,ctx)
const get=path=>w.fetch(new Request(origin+path),env,ctx),form=(path,data={key:env.ADMIN_KEY})=>post(path,new URLSearchParams(data),{origin})
let hook='',sent=0,events=[],challengeOk=true,retries=0
const key=Buffer.alloc(32,3)
globalThis.fetch=async(url,opts)=>{
  const v=JSON.parse(opts.body||'{}')
  if(url.startsWith('https://api.telegram.org/bot'+env.BOT_TOKEN+'/')){
    const action=url.split('/').pop()
    if(action==='sendMessage'){sent++;assert.equal(v.chat_id,'777');assert.equal(v.reply_parameters,undefined);out.push(v.text);if(v.text==="失败。")return Response.json({ok:false},{status:403})}
    if(action==='sendChatAction')out.push(v.action)
    if(action==='setWebhook'){hook=v.secret_token;assert.equal(v.url,origin+'/inbox')}
    if(action==='deleteWebhook')hook=''
    return Response.json({ok:true,result:{username:'test_bot',url:hook?origin+'/inbox':''}})
  }
  assert.equal(url,'https://connectors.api.openai.com/test')
  assert.equal(opts.redirect,'manual')
  const h=opts.headers
  assert.equal(h['webhook-signature'],'v1,'+createHmac('sha256',key).update([h['webhook-id'],h['webhook-timestamp'],opts.body].join('.')).digest('base64'))
  if(v.type==='verification')return Response.json({challenge:challengeOk?v.challenge:'bad'})
  if(retries-->0)return new Response(null,{status:503})
  events.push(v)
  return new Response(null,{status:204})
}
const home=await get('/')
assert.equal(home.status,200)
assert.equal(home.headers.get('referrer-policy'),'same-origin')
for (const originHeader of [{},{origin:'null'},{origin:'https://outside.invalid'}]) {
  const blocked=await post('/manage',new URLSearchParams({key:env.ADMIN_KEY}),originHeader)
  assert.equal(blocked.status,403)
  assert.match(await blocked.text(),/无法确认页面来源/)
}
const bad=await form('/manage',{key:'bad'})
assert.equal(bad.status,403)
assert.match(await bad.text(),/管理密码不正确/)
const normalFetch=globalThis.fetch
let attempts=0
globalThis.fetch=async()=>{attempts++;return Response.json({ok:false,description:env.BOT_TOKEN},{status:401})}
const refused=await (await form('/manage')).text()
assert.match(refused,/getMe \/ 401/)
assert.ok(!refused.includes(env.BOT_TOKEN))
assert.equal(attempts,1)
globalThis.fetch=async(...args)=>{if(++attempts===2)throw Error('unreachable');return normalFetch(...args)}
assert.equal((await form('/manage')).status,200)
assert.equal(attempts,4)
globalThis.fetch=normalFetch
assert.equal((await form('/manage')).status,200)
let code=(await (await form('/pair')).text()).match(/start=([\w-]{43})/)[1]
const tg=(id,text,n=25,type='private',sec=hook)=>post('/inbox',{update_id:n+100,message:{message_id:n,from:{id},chat:{id,type},text,date:Math.floor(Date.now()/1000)}},{'x-telegram-bot-api-secret-token':sec})
assert.equal((await tg(777,'test',10,'private','bad')).status,403)
await tg(111,'/start invalid')
await tg(777,'/start '+code)
await tg(999,'/start '+code)
assert.match(await (await form('/manage')).text(),/尾号 777/)
assert.equal((await post('/mcp')).status,401)
console.log('PASS setup, webhook auth, single pairing, private admin')
const redirect_uri='https://chatgpt.com/connector_platform_oauth_redirect'
assert.equal((await post('/register',{redirect_uris:[redirect_uri+'.example']})).status,400)
const {client_id}=await (await post('/register',{redirect_uris:[redirect_uri]})).json()
const verifier='x'.repeat(43)
const auth='/authorize?'+new URLSearchParams({client_id,redirect_uri,response_type:'code',code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url'),state:'example'})
assert.equal((await get(auth)).status,200)
const redirect=await form(auth)
assert.equal(redirect.status,303)
const exch={code:new URL(redirect.headers.get('location')).searchParams.get('code'),code_verifier:verifier,grant_type:'authorization_code',client_id,redirect_uri}
const token=await (await form('/token',exch)).json()
assert.ok(token.access_token)
assert.equal((await form('/token',exch)).status,400)
const ref={grant_type:'refresh_token',client_id,refresh_token:token.refresh_token}
const {access_token}=await (await form('/token',ref)).json()
assert.ok(access_token)
assert.equal((await form('/token',ref)).status,400)
const call=(method,params={})=>post('/mcp',{jsonrpc:'2.0',id:7,method,params},{authorization:'Bearer '+access_token}).then(r=>r.json())
assert.ok((await call('initialize')).result.capabilities.events)
assert.equal((await call('tools/list')).result.tools.length,2)
assert.equal((await call('events/list')).result.events[0].name,'telegram.message')
console.log('PASS OAuth DCR, PKCE, code replay, refresh rotation, MCP discovery')
let cfg={name:'telegram.message',arguments:{},delivery:{mode:'webhook',url:'https://connectors.api.openai.com/test',secret:'whsec_'+key.toString('base64')}}
const sub=()=>call('events/subscribe',cfg)
const blocked=await call('events/subscribe',{...cfg,delivery:{...cfg.delivery,url:'https://example.org/cb'}})
assert.equal(blocked.error.code,-32015)
challengeOk=false;assert.equal((await sub()).error.code,-32015)
challengeOk=true;const subId=(await sub()).result.id
assert.ok(subId);assert.equal((await sub()).result.id,subId)
console.log('PASS callback allowlist, challenge, webhook signing, subscription refresh')
await tg(123,'unpaired');await tg(777,'bad',26,'group')
assert.equal(events.length,0)
const reply=(id,text='测试回复')=>call('tools/call',{name:'reply_telegram',arguments:{message_id:id,text}})
const wait=ms=>new Promise(r=>setTimeout(r,ms))
const rows=()=>JSON.stringify(db.prepare('select * from astra_v1').all())
retries=1
let start=Date.now()
await tg(777,'测试');await tg(777,'测试')
await wait(400)
await tg(777,'第二句',26)
await tg(777,'第三句',27)
assert.equal(events.length,0)
assert.ok(!rows().includes('第二句')&&rows().includes(':pending'))
await drain()
assert.ok(Date.now()-start>=5350)
assert.equal(events.length,1)
assert.deepEqual(events[0].data,{text:'测试\n第二句\n第三句',message_id:'27'})
assert.ok(!rows().includes(':pending'))
assert.ok((await reply('25')).result.isError)
assert.ok((await reply('99')).result.isError)
const replies=await Promise.all([reply('27','嗯？收到了。测试成功！'),reply('27','嗯？收到了。测试成功！')])
assert.equal(replies.filter(r=>!r.result.isError).length,1)
assert.deepEqual(out,['嗯？','typing','收到了。','typing','测试成功！'])
console.log('PASS quiet period, encryption, clearing, retry, dedup, typing, bubbles')
start=Date.now()
for(let i=0;i<5;i++){
  await tg(777,'a',31+i)
  if(i!==4)await wait(3050)
}
await drain()
assert.ok(Date.now()-start>=14950&&Date.now()-start<16500)
assert.equal(events.length,2)
assert.deepEqual(events[1].data,{message_id:'35',text:'a\na\na\na\na'})
console.log('PASS 15s upper bound')
await tg(777,'x'.repeat(4096),36);await tg(777,'b',37)
await drain()
assert.equal(events.length,4)
assert.equal((await reply('36','收到')).result.isError,false)
assert.ok((await reply('37','好。失败。不要发')).result.isError)
assert.ok((await reply('37')).result.isError)
assert.deepEqual(out.slice(5),['收到','好。','typing','失败。'])
start=Date.now()
await tg(777,'Astra，在吗？',51)
await wait(6000)
assert.equal(events.length,4)
await tg(777,'今天好冷呀',52)
await drain()
assert.ok(Date.now()-start>=10950&&Date.now()-start<12500)
assert.equal(events.length,5)
assert.deepEqual(events[4].data,{message_id:'52',text:'Astra，在吗？\n今天好冷呀'})
assert.ok((await reply('51')).result.isError)
console.log('PASS 6s greeting gap, normal 5s follow-up, one event with latest ID')
await tg(777,'unsub',53)
assert.ok((await call('events/unsubscribe',cfg)).result)
await drain()
await tg(777,'another',54);assert.equal(events.length,5)
assert.ok(!rows().includes('测试'))
assert.equal((await form('/reset')).status,200)
assert.equal(db.prepare('select count(*) n from astra_v1').get().n,0)
console.log('PASS overflow, single bubble, partial failure, unsubscribe during buffer, reset')
