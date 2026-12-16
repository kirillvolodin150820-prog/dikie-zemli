'use strict';
const http = require('node:http');
const os = require('node:os');
const {randomUUID,randomBytes,createHash,scrypt,timingSafeEqual} = require('node:crypto');
const {readFile} = require('node:fs/promises');
const {writeFileSync,renameSync} = require('node:fs');
const {promisify}=require('node:util');
const {join} = require('node:path');

const page = join(__dirname, 'iskry-pod-holmami.html');
const accountFile=process.env.ISKRY_ACCOUNTS_PATH||join(__dirname,'.accounts.json');
const accounts=new Map(), accountSessions=new Map(), loginAttempts=new Map();
const progressFile=process.env.ISKRY_PROGRESS_PATH||join(__dirname,'.progress.json');
let progressDirty=false;
const passwordKey=promisify(scrypt);
const sessionLifetime=7*24*60*60*1000;
const accountToken=req=>/(?:^|;\s*)iskry_session=([\da-f]{64})(?:;|$)/.exec(req.headers.cookie??'')?.[1];
function accountFor(req) {
  const session=accountSessions.get(accountToken(req));
  return session?.expires>Date.now()?session.account:null;
}
function setAccountCookie(req,res,token,maxAge) {
  const secure=req.socket.encrypted||req.headers['x-forwarded-proto']==='https';
  res.setHeader('Set-Cookie','iskry_session='+token+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+maxAge+(secure?'; Secure':''));
}
async function handleAccount(req,res,route) {
  if (route==='/account' && req.method==='GET') return json(res,200,{nickname:accountFor(req)?.nickname??null});
  if (req.method!=='POST' || !req.headers['content-type']?.startsWith('application/json')) return json(res,415,{error:'format'});
  if (route==='/account/logout') {
    const token=accountToken(req);
    accountSessions.delete(token);
    for (const [id,player] of players) if (player.accountSession===token) removePlayer(id,player);
    setAccountCookie(req,res,'',0);
    return json(res,200,{ok:true});
  }
  const data=await body(req);
  const nickname=typeof data.nickname==='string'?data.nickname.trim().normalize('NFKC'):'';
  const password=data.password;
  if (!/^[\p{L}\p{N}_-]{3,24}$/u.test(nickname)||typeof password!=='string'||password.length<8||password.length>128) {
    return json(res,400,{error:'fields'});
  }
  const key=nickname.toLowerCase(), address=req.socket.remoteAddress, now=Date.now();
  for (const [ip,value] of loginAttempts) if (value.until<=now) loginAttempts.delete(ip);
  const attempt=loginAttempts.get(address)??{count:0,until:now+60_000};
  if (attempt.count>=12) return json(res,429,{error:'rate'});
  attempt.count++;loginAttempts.set(address,attempt);
  let account=accounts.get(key);
  if (route==='/account/register') {
    if (account) return json(res,409,{error:'taken'});
    const salt=randomBytes(16).toString('hex');
    const hash=await passwordKey(password,salt,64);
    if (accounts.has(key)) return json(res,409,{error:'taken'});
    account={id:randomUUID(),nickname,salt,hash:hash.toString('hex')};
    accounts.set(key,account);
    try {
      writeFileSync(accountFile+'.tmp',JSON.stringify([...accounts]),{encoding:'utf8',mode:0o600});
      renameSync(accountFile+'.tmp',accountFile);
    } catch {
      accounts.delete(key);
      return json(res,503,{error:'storage'});
    }
  } else {
    const hash=await passwordKey(password,account?.salt??'00000000000000000000000000000000',64);
    if (!account || !timingSafeEqual(hash,Buffer.from(account.hash,'hex'))) return json(res,401,{error:'credentials'});
  }
  loginAttempts.delete(address);
  const token=randomBytes(32).toString('hex');
  for (const [id,session] of accountSessions) if (session.expires<=now) accountSessions.delete(id);
  accountSessions.set(token,{account,expires:now+sessionLifetime});
  setAccountCookie(req,res,token,sessionLifetime/1000);
  return json(res,200,{nickname:account.nickname});
}
const players=new Map(), lobbies=new Map();
function lobbyKey(name) {
  return name.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
}
function makeLobby(name) {
  const lobby={name,members:new Map(),blocks:new Map(),animals:new Map(),waypoints:new Map(),claims:new Map(),
    clans:new Map(),chat:[],chatSequence:0,began:Date.now(),revision:0,saves:new Map(),saveOwners:new Map()};
  lobbies.set(lobbyKey(name),lobby);
  progressDirty=true;
  return lobby;
}
const mainLobby=makeLobby('Общее выживание');
for (const name of ['Север','Юг','Восток','Запад','Рассвет','Закат','Вершина','Долина','Переправа','Поляна','Остров']) {
  makeLobby(name);
}
let quickLobbyNumber=2;
const animalRules={cow:{health:4,chance:.25},sheep:{health:3,chance:.6},chicken:{health:2,chance:.7},
  monkey:{health:3},cat:{health:3},parrot:{health:2},wolf:{health:5},fox:{health:3},bear:{health:9},
  polarfox:{health:3},polarbear:{health:10}};
const limit = 15;
const claimBlock=75;
const placeableBlocks=new Set([2,3,4,5,12,14,23,27,41,42,43,49,50,51,54,55,56,60,63,64,66,67,68,69,70,71,
  claimBlock,76,77,78,79,80,81,82,83,98]);
const mineableBlocks=new Set([...placeableBlocks,1,6,7,15,16,17,18,44,45,46,47,48,58,65,84]);
const swordDamage=new Map([[90,4],[91,5],[92,6],[93,7]]);
const validPosition = ({x,y,z}) => Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) &&
  x >= -2e9 && x < 2e9 && z >= -1.25e9 && z < 1.25e9 && y >= 0 && y <= 64;
const cellKey=(x,y,z)=>x+','+y+','+z;
const ownerKey=id=>createHash('sha256').update(id).digest('hex');
function findClan(lobby,owner) {
  return [...lobby.clans.values()].find(clan=>Object.hasOwn(clan.members,owner));
}
function clanView({lobby,owner}) {
  const clan=findClan(lobby,owner);
  return {clan:clan?{id:clan.id,name:clan.name,leader:clan.leader===owner,
    members:Object.values(clan.members),home:clan.home}:null,
    invites:clan?[]:[...lobby.clans.values()].filter(clan=>clan.invites.includes(owner))
      .map(({id,name})=>({id,name}))};
}
function handleClan(res,player,data) {
  const {lobby,owner,position}=player;
  const current=findClan(lobby,owner);
  if (data.action==='create') {
    const name=typeof data.name==='string'?data.name.normalize('NFKC').trim().replace(/\s+/g,' '):'';
    if (!/^[\p{L}\p{N} _-]{3,24}$/u.test(name)) return json(res,400,{error:'name'});
    if (current || [...lobby.clans.values()].some(clan=>lobbyKey(clan.name)===lobbyKey(name)))
      return json(res,409,{error:'clan-exists'});
    if (lobby.clans.size>=100) return json(res,409,{error:'limit'});
    const id=randomUUID();
    lobby.clans.set(id,{id,name,leader:owner,members:{[owner]:position.nickname},invites:[],home:null});
  } else if (data.action==='accept') {
    const clan=lobby.clans.get(data.id);
    if (current || !clan?.invites.includes(owner)) return json(res,403,{error:'invite'});
    if (Object.keys(clan.members).length>=15) return json(res,409,{error:'limit'});
    clan.members[owner]=position.nickname;
  } else {
    if (!current || current.leader!==owner) return json(res,403,{error:'leader'});
    if (data.action==='invite') {
      const target=typeof data.name==='string'?accounts.get(lobbyKey(data.name)):null;
      if (!target) return json(res,404,{error:'player'});
      const key=ownerKey(target.id);
      if (findClan(lobby,key)) return json(res,409,{error:'clan-exists'});
      if (current.invites.length>=32 && !current.invites.includes(key)) return json(res,409,{error:'limit'});
      if (!current.invites.includes(key)) current.invites.push(key);
    } else if (data.action==='home') {
      const {x,y,z}=position;
      current.home={name:'Дом клана',x,y,z};
    } else return json(res,400,{error:'action'});
  }
  if (data.action==='accept' || data.action==='create') {
    for (const clan of lobby.clans.values()) clan.invites=clan.invites.filter(key=>key!==owner);
  }
  progressDirty=true;
  for (const member of lobby.members.values()) send(member.stream,{type:'clan-view',...clanView(member)});
  return json(res,200,clanView(player));
}
// Keep in sync with the meeting platform and protection in the game client.
function meetingProtected(x,y,z) {
  return x>=1 && x<=9 && z>=2 && z<=10 && y>=0 && y<=18;
}
function claimBounds({x,y,z,width,height,length}) {
  const left=x-Math.floor((width-1)/2), front=z-Math.floor((length-1)/2);
  return {left,right:left+width,front,back:front+length,bottom:y,top:y+height};
}
function claimForbidden(lobby,owner,x,y,z) {
  if (meetingProtected(x,y,z)) return true;
  return [...lobby.claims.values()].some(claim=>{
    const box=claimBounds(claim);
    return claim.owner!==owner && x>=box.left && x<box.right && y>=box.bottom && y<box.top && z>=box.front && z<box.back &&
      !(claim.clanId && Object.hasOwn(lobby.clans.get(claim.clanId)?.members??{},owner));
  });
}
function removeClaim(lobby,block) {
  if (block.id===0 && lobby.claims.delete(cellKey(block.x,block.y,block.z))) {
    broadcast(lobby,{type:'claim',x:block.x,y:block.y,z:block.z,claim:null});
  }
}

function json(res, code, body) {
  res.writeHead(code, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(body));
}
function send(res, message) {
  if (!res || res.destroyed) return;
  if (res.writableLength > 262144) { res.destroy(); return; }
  res.write('data: '+JSON.stringify(message)+'\n\n');
}
function broadcast(lobby,message) {
  if (message.type!=='players') progressDirty=true;
  for (const player of lobby.members.values()) send(player.stream,message);
}
function persistProgress() {
  if (!progressDirty) return;
  const states=[...lobbies.values()].map(lobby=>({
    name:lobby.name,time:(Date.now()-lobby.began)/1000,blocks:[...lobby.blocks.values()],
    animals:[...lobby.animals.values()],waypoints:[...lobby.waypoints.values()],claims:[...lobby.claims.values()],
    chat:lobby.chat,saves:[...lobby.saves],clans:[...lobby.clans.values()]
  }));
  writeFileSync(progressFile+'.tmp',JSON.stringify({lobbies:states}),{encoding:'utf8',mode:0o600});
  renameSync(progressFile+'.tmp',progressFile);
  progressDirty=false;
}
function savePlayer(token,player,save) {
  const {accountId,lobby}=player;
  if (lobby.saveOwners.get(accountId)!==token || !save || !Number.isSafeInteger(save.sequence) ||
      save.sequence<=(player.lastProgress??0) || !validPosition(save) ||
      ![save.yaw,save.pitch,save.exhaustion].every(Number.isFinite) ||
      ![save.health,save.hunger].every(n=>Number.isInteger(n)&&n>=0&&n<=20) ||
      !Number.isInteger(save.selected)||save.selected<0||save.selected>=9 ||
      !Array.isArray(save.slots)||save.slots.length!==34 ||
      !save.slots.every(slot=>slot===null || slot&&Number.isInteger(slot.id)&&slot.id>=1&&slot.id<=102&&slot.id!==6&&
        Number.isSafeInteger(slot.count)&&slot.count>0)) return false;
  const {x,y,z,yaw,pitch,health,hunger,exhaustion,selected,slots,cameraMode,boatMounted,smelt}=save;
  player.lastProgress=save.sequence;
  const wornArmor=[94,95,96,97].includes(save.wornArmor)?save.wornArmor:0;
  lobby.saves.set(accountId,{x,y,z,yaw,pitch,health,hunger,exhaustion,selected,slots,cameraMode,boatMounted,smelt,wornArmor});
  progressDirty=true;
  return true;
}
function activePlayers(lobby) {
  return [...lobby.members.values()].filter(player=>player.stream).map(player=>player.position);
}
function removePlayer(token,player) {
  const {lobby}=player;
  players.delete(token);
  lobby.members.delete(token);
  if (lobby.saveOwners.get(player.accountId)===token) lobby.saveOwners.delete(player.accountId);
  const stream=player.stream;
  player.stream=null;
  stream?.end();
  for (const [id,state] of lobby.animals) {
    if (state.owner!==player.position.id) continue;
    const released={id,health:state.health,owner:0};
    lobby.animals.set(id,released);
    broadcast(lobby,{type:'animal',state:released});
  }
  broadcast(lobby,{type:'players',players:activePlayers(lobby)});
}
function expirePlayers() {
  for (const [token,player] of players) {
    if (player.stream || Date.now()-player.seen<=12_000) continue;
    removePlayer(token,player);
  }
}
async function body(req,max=2048) {
  let bytes=0, input='';
  for await (const chunk of req) {
    bytes+=chunk.length;
    if (bytes>max) throw new Error('Request too large');
    input+=chunk.toString();
  }
  const data=JSON.parse(input);
  if (!data || typeof data!=='object' || Array.isArray(data)) throw new Error('Invalid request');
  return data;
}

const appAssets=new Map([
  ['/manifest.webmanifest','application/manifest+json; charset=utf-8'],
  ['/game-worker.js','text/javascript; charset=utf-8'],
  ['/game-icon-192.png','image/png'],
  ['/game-icon-512.png','image/png']
]);
const server=http.createServer(async (req,res) => {
  const url=new URL(req.url,'http://localhost');
  const route=url.pathname;
  if (req.method==='GET' && appAssets.has(route)) {
    try {
      const asset=await readFile(join(__dirname,route.slice(1)));
      res.writeHead(200,{'Content-Type':appAssets.get(route),'Cache-Control':'no-cache'});
      res.end(asset);
    } catch { json(res,404,{error:'asset'}); }
    return;
  }
  if (['/account','/account/register','/account/login','/account/logout'].includes(route)) {
    if (route==='/account' && req.method!=='GET') return json(res,405,{error:'method'});
    try { return await handleAccount(req,res,route); }
    catch { return json(res,400,{error:'request'}); }
  }
  if (req.method==='GET' && route==='/lobbies') {
    expirePlayers();
    return json(res,200,{lobbies:[...lobbies.values()].map(lobby=>({
      name:lobby.name,players:activePlayers(lobby).length,capacity:limit,available:lobby.members.size<limit
    })).sort((a,b)=>b.players-a.players)});
  }
  if (req.method==='GET' && (route==='/' || route==='/iskry-pod-holmami.html')) {
    try {
      const markup=await readFile(page);
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
      res.end(markup);
    } catch { json(res,503,{error:'game-file'}); }
    return;
  }
  if (req.method==='GET' && route==='/events') {
    const player=players.get(url.searchParams.get('token'));
    if (!player || player.accountId!==accountFor(req)?.id) return json(res,403,{error:'session'});
    const {lobby}=player;
    player.stream?.end();
    player.stream=res;
    res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','Connection':'keep-alive'});
    send(res,{type:'world',blocks:[...lobby.blocks.values()],animals:[...lobby.animals.values()],chat:lobby.chat,
      waypoints:[...lobby.waypoints.values()],claims:[...lobby.claims.values()],...clanView(player),
      players:activePlayers(lobby),time:(Date.now()-lobby.began)/1000,progress:lobby.saves.get(player.accountId)??null});
    res.on('close',() => {
      if (player.stream!==res) return;
      player.stream=null;
      player.seen=Date.now();
      broadcast(lobby,{type:'players',players:activePlayers(lobby)});
    });
    return;
  }
  if (req.method!=='POST' || !['/join','/leave','/progress','/position','/block','/animal','/tame','/blast','/chat','/waypoint','/claim','/clan'].includes(route)) return json(res,404,{error:'route'});
  try {
    const data=await body(req,['/blast','/progress','/leave'].includes(route)?12000:2048);
    expirePlayers();
    if (route==='/join') {
      const account=accountFor(req);
      if (!account) return json(res,401,{error:'account'});
      const existing=players.get(data.token);
      if (existing && existing.accountId===account.id) {
        existing.seen=Date.now();
        return json(res,200,{token:data.token,id:existing.position.id,lobby:existing.lobby.name,owner:existing.owner,biomes:true});
      }
      let lobby=mainLobby;
      if (data.mode==='quick') {
        lobby=[...lobbies.values()].filter(candidate=>candidate.members.size<limit)
          .sort((a,b)=>activePlayers(b).length-activePlayers(a).length)[0];
        if (!lobby && lobbies.size<64) {
          while (lobbies.has(lobbyKey('Лобби '+quickLobbyNumber))) quickLobbyNumber++;
          lobby=makeLobby('Лобби '+quickLobbyNumber++);
        }
      } else if (data.mode==='join' || data.mode==='create') {
        const name=typeof data.lobby==='string'?data.lobby.trim().replace(/\s+/g,' '):'';
        if (!name || name.length>48) return json(res,400,{error:'name'});
        const key=lobbyKey(name);
        lobby=lobbies.get(key);
        if (data.mode==='create') {
          if (lobby) return json(res,409,{error:'exists'});
          if (lobbies.size>=64) return json(res,409,{error:'limit'});
          lobby=makeLobby(name);
        } else if (!lobby) return json(res,404,{error:'unknown'});
      }
      if (!lobby || lobby.members.size>=limit) return json(res,409,{error:'full'});
      const taken=new Set([...lobby.members.values()].map(value=>value.position.id));
      let id=1;
      while (taken.has(id)) id++;
      const token=randomUUID();
      const owner=ownerKey(account.id);
      if (typeof data.identity==='string' && /^[a-f0-9]{32,64}$/i.test(data.identity)) {
        const legacy=createHash('sha256').update(data.identity).digest('hex');
        for (const claim of lobby.claims.values()) {
          if (claim.owner!==legacy) continue;
          claim.owner=owner;
          broadcast(lobby,{type:'claim',x:claim.x,y:claim.y,z:claim.z,claim});
        }
      }
      const player={lobby,owner,accountId:account.id,accountSession:accountToken(req),
        position:{id,nickname:account.nickname,x:18.5,y:14,z:6.5,crouched:false,yaw:0},seen:Date.now(),stream:null,lastEdit:0};
      players.set(token,player);
      lobby.members.set(token,player);
      lobby.saveOwners.set(account.id,token);
      return json(res,200,{token,id,lobby:lobby.name,owner,biomes:true});
    }
    const player=players.get(data.token);
    if (!player || player.accountId!==accountFor(req)?.id) return json(res,403,{error:'session'});
    if (route==='/leave') {
      if (data.progress) savePlayer(data.token,player,data.progress);
      persistProgress();
      if (player) removePlayer(data.token,player);
      return json(res,200,{ok:true});
    }
    if (route==='/progress') {
      if (!savePlayer(data.token,player,data.progress)) return json(res,400,{error:'progress'});
      persistProgress();
      return json(res,200,{ok:true});
    }
    if (!player?.stream) return json(res,403,{error:'session'});
    const {lobby}=player, {blocks,animals:animalStates}=lobby;
    if (route==='/clan') return handleClan(res,player,data);
    if (route==='/claim') {
      const {x,y,z,width,height,length}=data;
      const key=cellKey(x,y,z), previous=lobby.claims.get(key), p=player.position;
      if (!previous || previous.owner!==player.owner) return json(res,403,{error:'protected'});
      if (Math.hypot(x+.5-p.x,y+.5-p.y-1.4,z+.5-p.z)>7) return json(res,409,{error:'distance'});
      if (!Number.isInteger(width)||width<1||width>50||!Number.isInteger(length)||length<1||length>50||
          !Number.isInteger(height)||height<1||height>100) return json(res,400,{error:'dimensions'});
      const claim={...previous,width,height,length}, box=claimBounds(claim);
      if (data.share===true) {
        const clan=findClan(lobby,player.owner);
        if (!clan) return json(res,403,{error:'clan'});
        claim.clanId=clan.id;
      } else if (data.share===false) delete claim.clanId;
      if (box.left<-2e9 || box.right>2e9 || box.front<-1.25e9 || box.back>1.25e9) return json(res,409,{error:'bounds'});
      if (box.left<10 && box.right>1 && box.front<11 && box.back>2 && box.bottom<19)
        return json(res,403,{error:'protected'});
      for (const [otherKey,other] of lobby.claims) {
        if (otherKey===key) continue;
        const area=claimBounds(other);
        if (box.left<area.right&&box.right>area.left&&box.front<area.back&&box.back>area.front&&
            box.bottom<area.top&&box.top>area.bottom) return json(res,409,{error:'overlap'});
      }
      lobby.claims.set(key,claim);
      broadcast(lobby,{type:'claim',x,y,z,claim});
      return json(res,200,{claim});
    }
    if (route==='/waypoint') {
      const name=typeof data.name==='string'?data.name.replace(/[\u0000-\u001f\u007f]+/g,' ').trim():'';
      if (!name || name.length>40) return json(res,400,{error:'name'});
      const key=lobbyKey(name);
      if (lobby.waypoints.has(key)) return json(res,409,{error:'exists'});
      if (lobby.waypoints.size>=32) return json(res,409,{error:'limit'});
      const {x,y,z}=player.position;
      const point={name,x,y,z};
      lobby.waypoints.set(key,point);
      broadcast(lobby,{type:'waypoint',point});
      return json(res,200,{point});
    }
    if (route==='/chat') {
      const message=typeof data.message==='string'?data.message.replace(/[\u0000-\u001f\u007f]+/g,' ').trim():'';
      if (!message || message.length>240) return json(res,400,{error:'message'});
      const now=Date.now();
      if (now-(player.lastChat??0)<550) return json(res,429,{error:'rate'});
      player.lastChat=now;
      const entry={id:++lobby.chatSequence,player:player.position.id,nickname:player.position.nickname,message};
      lobby.chat.push(entry);
      if (lobby.chat.length>30) lobby.chat.shift();
      broadcast(lobby,{type:'chat',entry});
      return json(res,200,{ok:true});
    }
    if (route==='/blast') {
      const {x,y,z}=data, origin=x+','+y+','+z, p=player.position;
      if (blocks.get(origin)?.id!==60 || !Array.isArray(data.blocks) || data.blocks.length>85 ||
          Math.hypot(x-p.x,y-p.y,z-p.z)>19) return json(res,409,{error:'blast'});
      if (claimForbidden(lobby,player.owner,x,y,z)) return json(res,403,{error:'protected'});
      const removed=new Map([[origin,{x,y,z,id:0,revision:++lobby.revision}]]);
      for (const cell of data.blocks) {
        if (!cell || !validPosition(cell) || ![cell.x,cell.y,cell.z].every(Number.isInteger) ||
            cell.y>=28 || !mineableBlocks.has(cell.previous) || cell.previous===7 ||
            (cell.x-x)**2+(cell.y-y)**2+(cell.z-z)**2>6 ||
            claimForbidden(lobby,player.owner,cell.x,cell.y,cell.z)) continue;
        const key=cell.x+','+cell.y+','+cell.z;
        const latest=blocks.get(key);
        if (removed.has(key) || latest && latest.id!==cell.previous) continue;
        removed.set(key,{x:cell.x,y:cell.y,z:cell.z,id:0,revision:++lobby.revision});
      }
      for (const [key,block] of removed) blocks.set(key,block);
      for (const block of removed.values()) removeClaim(lobby,block);
      broadcast(lobby,{type:'blast',x,y,z,blocks:[...removed.values()]});
      return json(res,200,{ok:true});
    }
    if (route==='/position') {
      if (!validPosition(data) || !Number.isFinite(data.yaw)) return json(res,400,{error:'position'});
      const {x,y,z,yaw}=data;
      player.position={id:player.position.id,nickname:player.position.nickname,x,y,z,yaw,crouched:data.crouched===true};
      return json(res,200,{ok:true});
    }
    if (route==='/animal' || route==='/tame') {
      const {id,x,y,z}=data;
      const match=typeof id==='string' && /^([a-z]+):(-?\d{1,8}):(-?\d{1,8}):[0-8]$/.exec(id);
      const rule=match && Object.hasOwn(animalRules,match[1]) && animalRules[match[1]];
      const previous=animalStates.get(id);
      if (!rule || !validPosition(data) || !previous?.owner && (Math.abs(Math.floor(x/32)-Number(match[2]))>2 ||
          Math.abs(Math.floor(z/32)-Number(match[3]))>2)) {
        return json(res,400,{error:'animal'});
      }
      const p=player.position;
      if (Math.hypot(x-p.x,y+.55-p.y-1.4,z-p.z)>4.8) return json(res,409,{error:'distance'});
      const health=previous?.health??rule.health;
      if (health===0) return json(res,409,{error:'already-dead'});
      if (route==='/tame') {
        if (match[1]!=='wolf' || previous?.owner) return json(res,409,{error:'tame'});
        const state={id,health,owner:p.id,x,y,z};
        animalStates.set(id,state);
        broadcast(lobby,{type:'animal',state});
        return json(res,200,{state});
      }
      if (previous?.owner===p.id) return json(res,409,{error:'owned'});
      if (Date.now()-(player.lastAnimalHit??0)<440) return json(res,429,{error:'rate'});
      player.lastAnimalHit=Date.now();
      const state={...previous,id,health:Math.max(0,health-(swordDamage.get(data.tool)??1))};
      animalStates.set(id,state);
      broadcast(lobby,{type:'animal',state});
      return json(res,200,{state,bonus:state.health===0 && Math.random()<(rule.chance??0)});
    }
    const gateToggle=data.previous===64&&data.id===65 || data.previous===65&&data.id===64;
    const placing=placeableBlocks.has(data.id) && (data.previous===0 || [68,69,70,71].includes(data.previous));
    const removing=data.id===0 && mineableBlocks.has(data.previous);
    if (!validPosition(data) || ![data.x,data.y,data.z].every(Number.isInteger) || data.y>=28 ||
        !(gateToggle||placing||removing)) return json(res,400,{error:'block'});
    const {x,y,z,id,previous}=data;
    const p=player.position;
    if (claimForbidden(lobby,player.owner,x,y,z)) return json(res,403,{error:'protected'});
    if (id===claimBlock && [...lobby.claims.values()].some(other=>{
      const box=claimBounds(other);
      return x>=box.left&&x<box.right&&z>=box.front&&z<box.back&&y>=box.bottom&&y<box.top;
    })) return json(res,409,{error:'overlap'});
    if (Math.hypot(x+.5-p.x,y+.5-p.y-1.4,z+.5-p.z)>7) return json(res,409,{error:'distance'});
    if (id && id!==65 && ![68,69,70,71,98].includes(id) && activePlayers(lobby).some(other =>
      Math.abs(other.x-x-.5)<.78 && Math.abs(other.z-z-.5)<.78 &&
      other.y<y+1 && other.y+(other.crouched?1.18:1.72)>y
    )) return json(res,409,{error:'occupied'});
    if (Date.now()-player.lastEdit<90) return json(res,429,{error:'rate'});
    const key=x+','+y+','+z;
    const latest=blocks.get(key);
    if (latest && latest.id!==previous) return json(res,409,{error:'changed'});
    player.lastEdit=Date.now();
    const block={x,y,z,id,revision:++lobby.revision};
    blocks.set(key,block);
    broadcast(lobby,{type:'block',block});
    if (id===claimBlock) {
      const claim={x,y,z,owner:player.owner,width:1,height:1,length:1};
      lobby.claims.set(key,claim);
      broadcast(lobby,{type:'claim',x,y,z,claim});
    } else removeClaim(lobby,block);
    return json(res,200,{block});
  } catch {
    if (!res.headersSent) json(res,400,{error:'request'});
  }
});

const timer=setInterval(() => {
  expirePlayers();
  for (const lobby of lobbies.values()) {
    if (lobby.members.size) broadcast(lobby,{type:'players',players:activePlayers(lobby)});
  }
},100);
timer.unref();
setInterval(()=>{
  for (const lobby of lobbies.values()) {
    const restored=[];
    for (const [key,block] of lobby.blocks) {
      // Measure from the center of the meeting platform to the block center.
      if ((block.x-5)**2+(block.z-6)**2>200**2) continue;
      lobby.blocks.delete(key);
      lobby.claims.delete(key);
      restored.push({x:block.x,y:block.y,z:block.z,revision:++lobby.revision});
    }
    if (restored.length) broadcast(lobby,{type:'spawn-restored',blocks:restored});
  }
},5*60*1000).unref();
setInterval(()=>{
  try { persistProgress(); }
  catch { console.error('Не удалось записать состояние миров.'); }
},5000).unref();
server.on('error',error=>{
  console.error(error.code==='EADDRINUSE' ? 'Порт уже занят. Закрой предыдущую комнату или выбери другой порт.' : error.message);
  process.exitCode=1;
});
async function startRoom() {
  try { for (const [key,account] of JSON.parse(await readFile(accountFile,'utf8'))) accounts.set(key,account); }
  catch (error) { if (error.code!=='ENOENT') throw error; }
  let savedWorlds;
  try { savedWorlds=await readFile(progressFile,'utf8'); }
  catch (error) { if (error.code!=='ENOENT') throw error; }
  if (!savedWorlds && process.env.ISKRY_SNAPSHOT_PATH) savedWorlds=await readFile(process.env.ISKRY_SNAPSHOT_PATH,'utf8');
  if (savedWorlds) {
    const snapshot=JSON.parse(savedWorlds);
    for (const state of snapshot.lobbies??[{...snapshot,name:mainLobby.name}]) {
      const lobby=lobbies.get(lobbyKey(state.name))??makeLobby(state.name);
      for (const block of state.blocks) {
        if (meetingProtected(block.x,block.y,block.z)) continue;
        lobby.blocks.set(block.x+','+block.y+','+block.z,block);
        lobby.revision=Math.max(lobby.revision,block.revision);
      }
      for (const animal of state.animals) lobby.animals.set(animal.id,{id:animal.id,health:animal.health});
      for (const point of state.waypoints??[]) lobby.waypoints.set(lobbyKey(point.name),point);
      for (const claim of state.claims??[]) {
        if (!meetingProtected(claim.x,claim.y,claim.z)) lobby.claims.set(cellKey(claim.x,claim.y,claim.z),claim);
      }
      for (const [id,player] of state.saves??[]) lobby.saves.set(id,player);
      for (const clan of state.clans??[]) lobby.clans.set(clan.id,clan);
      lobby.chat=(state.chat??[]).slice(-30);
      lobby.chatSequence=lobby.chat.reduce((highest,entry)=>Math.max(highest,entry.id),0);
      lobby.began=Date.now()-state.time*1000;
    }
  }
  server.listen(Number(process.env.ISKRY_PORT || process.env.PORT || 8787),process.env.ISKRY_HOST || '0.0.0.0',() => {
    const {port}=server.address();
    console.log('Комната открыта. До 15 игроков.');
    console.log('На этом компьютере: http://localhost:'+port);
    for (const interfaces of Object.values(os.networkInterfaces())) {
      for (const address of interfaces ?? []) {
        if (address.family==='IPv4' && !address.internal) console.log('Для друзей в локальной сети: http://'+address.address+':'+port);
      }
    }
  });
}
startRoom().catch(error=>{console.error(error.message);process.exitCode=1;});
