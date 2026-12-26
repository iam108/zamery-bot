'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const { createService, LAWYER, AUDITOR } = require('./e2e/helpers');

const MANAGER=2001, READER=3002, OTHER=3003;
const previousAdmins=process.env.ADMIN_TG_IDS;
let service,telegram;
before(async () => {
  process.env.ADMIN_TG_IDS='';
  service=await createService({master:true,privateChats:[MANAGER,2002,AUDITOR,READER,OTHER]});
  telegram=require('../src/bot/instance').telegram;
  await service.pool.query(`INSERT INTO staff(tg_id,name,role,approved) VALUES
    (3002,'Сотрудник','lawyer',true),(3003,'Другой','lawyer',true),(3004,'Уволен','lawyer',false)`);
});
after(async () => {
  await service?.close();
  if (previousAdmins===undefined) delete process.env.ADMIN_TG_IDS;
  else process.env.ADMIN_TG_IDS=previousAdmins;
  assert.equal(service?.egrnRequests.length,0);
});
async function seed(key='MSK_OBSH') {
  return (await service.pool.query(`INSERT INTO cases(lawyer_tg_id,lawyer_name,org,region,kind,service,checklist_key,created_by,data,client,phone)
    VALUES($1,'Юрист','Тест','МСК','Общепит','Получение',$2,$3,'{"_stage":"Сбор документов","_comment":"PRIVATE_NOTE"}',
      'PRIVATE_CLIENT','PRIVATE_PHONE') RETURNING id`,[LAWYER,key,MANAGER])).rows[0].id;
}
function signed(actor) {
  const params=new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)),user:JSON.stringify({id:actor})});
  const body=Array.from(params,([key,value]) => key+'='+value).join('\n');
  const secret=createHmac('sha256','WebAppData').update('synthetic-e2e-token').digest();
  params.set('hash',createHmac('sha256',secret).update(body).digest('hex'));
  return {'X-Tg-Init':params.toString()};
}
async function request(actor,body,status=200,path='/api/checklist/request') {
  const response=await fetch(service.origin+path,{method:'POST',
    headers:{'Content-Type':'application/json',...typeof actor==='number'?signed(actor):actor},
    body:JSON.stringify(body)});
  const raw=await response.text();
  assert.equal(response.status,status,raw.slice(0,200));
  assert.doesNotMatch(raw,/PRIVATE_/);
  if (!response.headers.get('content-type').includes('application/json')) return raw;
  const json=JSON.parse(raw);
  assert.equal(json.ok,status===200,raw.slice(0,200));
  return json;
}
function call(case_id,actor,action,params={},status) {
  return request(actor,{case_id,action:'folder_'+action,...params},status);
}
const file=(name,content=name) => ({slot:'other',name,path:'',mime:'text/plain',base64:Buffer.from(content).toString('base64')});
const grant=(id,files=[],extra={},status) => call(id,LAWYER,'share',
  {recipient:String(READER),expected:null,files,...extra},status);
const assign=(id,extra={},status) => call(id,LAWYER,'assign',
  {recipient:String(MANAGER),slot:'other',title:'Справка',due:'2031-02-25',...extra},status);

test('checklist templates, assignment, staff and administrator rights stay separate',async () => {
  for (const [key,template] of Object.entries(require('../src/checklists').LISTS)) {
    const id=await seed(key);
    const list=await call(id,LAWYER,'list');
    assert.equal(list.mode,'owner');
    const docs=template.sections.flatMap(s=>s.i||[]).find(i=>i.t==='docs').o;
    for (const label of docs) assert.ok(list.slots.some(s => s.label===label));
    assert.ok(list.people.some(p=>p.id===String(MANAGER)));
    assert.ok(!list.people.some(p=>['3004',String(LAWYER)].includes(p.id)));
    assert.deepEqual(list.files,[]);
  }
  const id=await seed();
  for (const user of [MANAGER,READER,3004,AUDITOR]) await call(id,user,'list',{},403);
  process.env.ADMIN_TG_IDS=String(MANAGER);
  try { assert.equal((await call(id,MANAGER,'list')).mode,'owner'); }
  finally { process.env.ADMIN_TG_IDS=''; }
  await call(id,LAWYER,'upload',{...file('abc.txt'),slot:'ghost'},400);
  await grant(id,[],{},400);
  await grant(id,[],{live:true,recipient:'3004'},403);
  await assign(id,{recipient:String(AUDITOR)},403);
  await assign(id,{due:'2030-02-31'},400);
  await call(id,LAWYER,'ordered',{},403);
});

test('one named colleague can receive selected versions only, even after replacements',async t => {
  const id=await seed(),otherId=await seed();
  const a=await call(id,LAWYER,'upload',file('план.txt','original'));
  const b=await call(id,LAWYER,'upload',file('закрытый.txt'));
  await grant(otherId,[a.id],{},409);
  const start=service.messages.length;
  const share=await grant(id,[a.id]);
  assert.equal(share.notified,true);
  const token=share.id;
  assert.equal((await grant(id,[a.id])).id,token);
  assert.equal(service.messages.length,start+1);
  const [chat,message,opts]=service.messages[start].args;
  assert.equal(String(chat),String(READER));
  assert.doesNotMatch(message,/Тест|план|закрытый/);
  const url=new URL(opts.reply_markup.inline_keyboard[0][0].web_app.url);
  assert.equal(url.search,'?case_id='+id+'&folder='+token);
  await call(id,LAWYER,'upload',file('план.txt','replacement'));
  const received=await call(id,READER,'list',{token});
  assert.equal(received.mode,'reader');
  assert.deepEqual(received.files.map(f=>f.id),[a.id]);
  assert.deepEqual(received.people,[]);
  assert.deepEqual(received.shares,[]);
  assert.deepEqual(received.tasks,[]);
  assert.equal(received.files[0].state,'accepted');
  for (const user of [MANAGER,OTHER,LAWYER]) await call(id,user,'list',{token},403);
  await call(otherId,READER,'list',{token},403);
  await call(id,READER,'upload',{token,...file('x.txt')},403);
  await call(id,READER,'share',{token,live:true,recipient:String(OTHER),files:[],expected:null},403);
  await call(id,READER,'send',{token,file:b.id},403);
  const fallback=new URLSearchParams(require('../src/web/auth').keyQuery(READER));
  await call(id,{'X-Tg-U':fallback.get('u'),'X-Tg-K':fallback.get('k')},'list',{token},403);
  const downloads=[];
  t.mock.method(telegram,'sendDocument',async (chat,input)=>{
    assert.equal(String(chat),String(READER));
    const chunks=[];
    for await(const part of input.source) chunks.push(part);
    downloads.push(Buffer.concat(chunks).toString());
    return {message_id:777,chat:{id:READER}};
  });
  await call(id,READER,'send',{token,file:a.id,recipient:String(OTHER)});
  await call(id,READER,'send',{token,zip:true});
  assert.equal(downloads[0],'original');
  assert.match(downloads[1],/original/);
  assert.doesNotMatch(downloads[1],/закрытый|replacement/);
  const live=await grant(id,[],{expected:token,live:true});
  await call(id,READER,'list',{token},403);
  await call(id,LAWYER,'revoke',{id:token},409);
  assert.equal((await call(id,READER,'list',{token:live.id})).files.length,2);
  await call(id,LAWYER,'revoke',{id:live.id});
  await call(id,READER,'send',{token:live.id,zip:true},403);
  assert.equal(downloads.length,2);
});

test('live access follows accepted versions, not rejected or pending files, tasks never grant access to neighbours',async () => {
  const id=await seed();
  const live=await grant(id,[],{live:true});
  async function current() {
    const list=await call(id,READER,'list',{token:live.id});
    assert.equal(list.live,true);
    assert.deepEqual(list.tasks,[]);
    return list.files.map(f=>f.id).sort();
  }
  assert.deepEqual(await current(),[]);
  const a=await call(id,LAWYER,'upload',file('выписка.txt'));
  assert.deepEqual(await current(),[a.id]);
  const task=await assign(id);
  const token=task.id;
  assert.equal((await assign(id)).id,token);
  await assign(id,{title:'Новая справка'},409);
  await call(id,MANAGER,'ordered',{token});
  assert.equal((await call(id,LAWYER,'list')).tasks[0].state,'ordered');
  const limited=await call(id,MANAGER,'list',{token});
  assert.deepEqual(limited.slots.map(s=>s.key),['other']);
  assert.deepEqual(limited.files,[]);
  await call(id,MANAGER,'send',{token,file:a.id},403);
  await call(id,MANAGER,'send',{token,zip:true},403);
  await call(id,MANAGER,'upload',{...file('xxx.txt'),token,slot:'wrong'},403);
  const first=await call(id,MANAGER,'upload',{...file('справка.txt','one'),token});
  assert.equal((await call(id,MANAGER,'upload',{...file('справка.txt','one'),token})).duplicate,true);
  await call(id,MANAGER,'ordered',{token},409);
  await call(id,MANAGER,'review',{token,id:token,files:[first.id],accept:true},403);
  assert.deepEqual(await current(),[a.id]);
  await grant(id,[first.id],{expected:live.id},409);
  const review={id:token,files:[first.id]};
  await call(id,LAWYER,'review',{...review,accept:false},400);
  await call(id,LAWYER,'review',{...review,accept:false,comment:'Нужна подпись'});
  const returned=(await call(id,MANAGER,'list',{token}));
  assert.equal(returned.tasks[0].comment,'Нужна подпись');
  assert.equal(returned.tasks[0].state,'returned');
  assert.deepEqual(await current(),[a.id]);
  const second=await call(id,MANAGER,'upload',{...file('справка.txt','two'),token});
  const third=await call(id,MANAGER,'upload',{...file('приложение.txt'),token});
  await call(id,LAWYER,'review',{id:token,files:[second.id],accept:true},409);
  await call(id,LAWYER,'review',{id:token,files:[second.id,third.id],accept:true});
  assert.deepEqual(await current(),[a.id,second.id,third.id].sort());
  await call(id,MANAGER,'upload',{...file('позже.txt'),token},403);
  const newer=await call(id,LAWYER,'upload',file('справка.txt','three'));
  assert.deepEqual(await current(),[a.id,newer.id,third.id].sort());
  await call(id,LAWYER,'cancel',{id:token});
  await call(id,MANAGER,'list',{token},403);
  const row=(await service.pool.query('SELECT data,checklist_revision FROM cases WHERE id=$1',[id])).rows[0];
  assert.deepEqual(row.data,{_stage:'Сбор документов',_comment:'PRIVATE_NOTE'});
  assert.equal(row.checklist_revision,0);
});

test('old invitations never reactivate after archive, reassignment, template or permission changes',async () => {
  const transitions=[
    ["UPDATE cases SET data=jsonb_build_object('_stage','Архив') WHERE id=$1","UPDATE cases SET data='{}' WHERE id=$1"],
    ["UPDATE cases SET lawyer_tg_id=3003 WHERE id=$1","UPDATE cases SET lawyer_tg_id=3001 WHERE id=$1"],
    ["UPDATE cases SET checklist_key='TAB' WHERE id=$1","UPDATE cases SET checklist_key='MSK_OBSH' WHERE id=$1"],
    ["UPDATE staff SET approved=false WHERE tg_id=3002 AND $1>0","UPDATE staff SET approved=true WHERE tg_id=3002 AND $1>0"],
    ["UPDATE staff SET role='auditor' WHERE tg_id=3002 AND $1>0","UPDATE staff SET role='lawyer' WHERE tg_id=3002 AND $1>0"],
    ["UPDATE staff SET approved=false WHERE tg_id=3001 AND $1>0","UPDATE staff SET approved=true WHERE tg_id=3001 AND $1>0"]
  ];
  for (const [remove,restore] of transitions) {
    const id=await seed();
    const {id:token}=await grant(id,[],{live:true});
    await service.pool.query(remove,[id]);
    await call(id,READER,'list',{token},403);
    await service.pool.query(restore,[id]);
    await call(id,READER,'list',{token},403);
    assert.deepEqual((await call(id,LAWYER,'list')).shares,[]);
  }
});

test('an unsuccessful Telegram notification can be retried without a new grant',async t => {
  const id=await seed();
  const mock=t.mock.method(telegram,'sendMessage',async () => { throw new Error('test only'); });
  const result=await grant(id,[],{live:true});
  assert.equal(result.notified,false);
  mock.mock.restore();
  const retry=await call(id,LAWYER,'resend',{id:result.id});
  assert.equal(retry.notified,true);
  const shares=(await call(id,LAWYER,'list')).shares;
  assert.equal(shares.length,1);
  assert.equal(shares[0].id,result.id);
  assert.equal(shares[0].notified,true);
});

test('checklist and folder links cannot be exchanged or combined',async () => {
  const id=await seed();
  const {id:token}=await grant(id,[],{live:true});
  const {share}=await request(LAWYER,{action:'share_grant',case_id:id,recipient:String(READER),expectedShare:null});
  const path='/checklist/view?case_id='+id;
  await request(READER,{},403,path+'&folder='+token+'&shared='+share);
  await request(OTHER,{},403,path+'&folder='+token);
  await request(READER,{},403,path+'&shared='+token);
  await request(READER,{},403,path+'&folder='+share);
  await call(id,READER,'list',{token:share},403);
  await call(id,READER,'list',{},403);
  const html=await request(READER,{},200,path+'&folder='+token);
  assert.match(html,/folderPanel/);
  assert.doesNotMatch(html,/__CFG|checklistClient|printBtn/);
  await call(id,LAWYER,'revoke',{id:token});
  await request(READER,{},403,path+'&folder='+token);
  await request(READER,{},403,path+'&folder='+randomUUID());
});

test('a change of checklist preserves visible sections and never exposes a pending file through a new live grant', async () => {
  const id=await seed();
  const slot=(await call(id,LAWYER,'list')).slots.find(s=>s.label==='Технический план').key;
  const accepted=await call(id,LAWYER,'upload',{...file('старый план.txt'),slot});
  const task=await assign(id);
  await call(id,MANAGER,'upload',{...file('комментарий.txt'),token:task.id});
  await service.pool.query("UPDATE cases SET checklist_key='TAB' WHERE id=$1",[id]);
  await call(id,MANAGER,'list',{token:task.id},403);
  const own=await call(id,LAWYER,'list');
  assert.match(own.slots.find(s=>s.key===slot).label,/Технический план/);
  assert.equal(own.files.find(f=>f.task_id===task.id).state,'returned');
  const {id:token}=await grant(id,[],{live:true});
  const shared=await call(id,READER,'list',{token});
  assert.deepEqual(shared.files.map(f=>f.id),[accepted.id]);
  assert.ok(shared.slots.some(s=>s.key===slot));
});
