'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { spawn } = require('child_process');
const colors = require('colors');
const scrypt = promisify(crypto.scrypt);
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const UPLOADS_DIR = path.join(ROOT, 'uploads');
const VIDEO_DIR = path.join(ROOT, 'video');
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const sessions = new Map();

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(VIDEO_DIR, { recursive: true });
if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, '[]\n', 'utf8');

function readUsers() {
  try {
    const data = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (error) {
    console.error('Erro ao ler data/users.json:', error.message);
    return [];
  }
}

function writeUsers(users) {
  const temporaryFile = USERS_FILE + '.tmp';
  fs.writeFileSync(temporaryFile, JSON.stringify(users, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporaryFile, USERS_FILE);
}

function publicUser(user) {
  const { passwordSalt, passwordHash, ...safeUser } = user;
  if (!Array.isArray(safeUser.publicacoes)) safeUser.publicacoes = [];
  safeUser.verified = safeUser.verified === true;
  if (!Array.isArray(safeUser.tags)) safeUser.tags = [];
  return safeUser;
}

function cleanText(value, maxLength, fallback = '') {
  return String(value ?? fallback).trim().slice(0, maxLength);
}

function cleanImage(value, fieldName) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || value.length > 24 * 1024 * 1024 ||
      !/^data:image\/(png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/]+=*$/.test(value)) {
    throw Object.assign(new Error(`Imagem inválida em ${fieldName}. Envie uma imagem Base64 válida.`), { statusCode: 400 });
  }
  return value;
}

function extensionForMime(mime) {
  return ({'image/png':'png','image/jpeg':'jpg','image/gif':'gif','image/webp':'webp','image/avif':'avif','video/mp4':'mp4'})[mime] || null;
}
function saveDataImage(value, label) {
  if (!value) return '';
  if (typeof value !== 'string') throw Object.assign(new Error(`Imagem inválida em ${label}.`), {statusCode:400});
  if (value.startsWith('/uploads/')) return value;
  const match = value.match(/^data:(image\/(?:png|jpeg|jpg|gif|webp|avif));base64,([A-Za-z0-9+/]+=*)$/);
  if (!match) throw Object.assign(new Error(`Imagem inválida em ${label}.`), {statusCode:400});
  const mime = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  const ext = extensionForMime(mime), bytes = Buffer.from(match[2], 'base64');
  if (!ext || !bytes.length || bytes.length > MAX_IMAGE_BYTES) throw Object.assign(new Error(`A imagem de ${label} excede 20 MB ou é inválida.`), {statusCode:413});
  const filename = `${crypto.randomUUID()}.${ext}`;
  fs.writeFileSync(path.join(UPLOADS_DIR, filename), bytes, {flag:'wx'});
  return `/uploads/${filename}`;
}
function migrateLegacyMedia() {
  const users = readUsers(); let changed = false;
  for (const user of users) {
    for (const field of ['fotoperfil','banner']) {
      if (typeof user[field] === 'string' && user[field].startsWith('data:image/')) {
        try { user[field] = saveDataImage(user[field], field); changed = true; }
        catch (e) { console.error('Não foi possível migrar', field, 'do usuário', user.username, e.message); }
      }
    }
    for (const post of (Array.isArray(user.publicacoes) ? user.publicacoes : [])) {
      if (typeof post.media === 'string' && post.media.startsWith('data:')) {
        const match = post.media.match(/^data:(image\/(?:png|jpeg|jpg|gif|webp|avif)|video\/mp4);base64,([A-Za-z0-9+/]+=*)$/);
        if (!match) continue;
        try {
          const mime = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
          const ext = extensionForMime(mime), bytes = Buffer.from(match[2], 'base64');
          const max = mime === 'video/mp4' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
          if (!ext || !bytes.length || bytes.length > max) continue;
          const filename = `${crypto.randomUUID()}.${ext}`;
          const isVideo = mime === 'video/mp4';
          fs.writeFileSync(path.join(isVideo ? VIDEO_DIR : UPLOADS_DIR, filename), bytes, {flag:'wx'});
          post.media = `${isVideo ? '/video' : '/uploads'}/${filename}`; post.mediaType = isVideo ? 'video' : 'image'; changed = true;
        } catch (e) { console.error('Falha ao migrar publicação', post.id, e.message); }
      }
    }
  }
  // Move vídeos MP4 que já estavam em uploads/ para a nova pasta video/.
  for (const user of users) {
    for (const post of (Array.isArray(user.publicacoes) ? user.publicacoes : [])) {
      if (typeof post.media !== 'string') continue;
      const isVideo = post.mediaType === 'video' || /\.mp4(?:$|[?#])/i.test(post.media);
      if (!isVideo) continue;
      const filename = path.basename(post.media.split(/[?#]/)[0]);
      if (!filename || !/^[a-zA-Z0-9._-]+\.mp4$/i.test(filename)) continue;
      const oldPath = path.join(UPLOADS_DIR, filename);
      const newPath = path.join(VIDEO_DIR, filename);
      if (fs.existsSync(oldPath) && !fs.existsSync(newPath)) {
        fs.renameSync(oldPath, newPath);
        console.log(`[MIGRAÇÃO] Vídeo movido: uploads/${filename} -> video/${filename}`);
      }
      if (fs.existsSync(newPath) && post.media !== `/video/${filename}`) {
        post.media = `/video/${filename}`;
        post.mediaType = 'video';
        changed = true;
      }
    }
  }
  if (changed) {
    const backup = USERS_FILE + '.backup-' + new Date().toISOString().replace(/[:.]/g,'-');
    if (fs.existsSync(USERS_FILE)) fs.copyFileSync(USERS_FILE, backup);
    writeUsers(users);
    console.log('Mídias antigas migradas. Backup do banco:', backup);
  }
}

function authenticatedUser(req) {
  const authorization = req.headers.authorization || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const userId = sessions.get(token);
  return userId ? readUsers().find(item => item.id === userId) : null;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(payload));
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 40 * 1024 * 1024) {
        reject(Object.assign(new Error('Corpo da requisição muito grande.'), { statusCode: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { reject(Object.assign(new Error('JSON inválido.'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}

function normalizeUsername(value) {
  return String(value || '').trim().normalize('NFC');
}

function validUsername(username) {
  return /^\p{L}+$/u.test(username) && username.length >= 2 && username.length <= 30;
}

async function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, service: 'TXVIDEOS API' });
  }

  if (req.method === 'GET' && url.pathname === '/api/publicacoes') {
    const authorization = req.headers.authorization || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const viewerId = sessions.get(token) || null;
    const allPosts = readUsers().flatMap(user => (Array.isArray(user.publicacoes) ? user.publicacoes : []).map(post => ({
      id: post.id,
      idUsuario: user.id,
      username: user.username,
      nome: user.name || user.username,
      descricao: post.descricao || '',
      fotoPerfil: user.fotoperfil || '',
      verified: user.verified === true,
      curtidas: Math.max(0, Number(post.curtidas) || 0),
      curtidoPorMim: !!viewerId && Array.isArray(post.curtidasUsuarios) && post.curtidasUsuarios.includes(viewerId),
      visualizacoes: Math.max(0, Number(post.visualizacoes) || 0),
      publicacao: post.media || '',
      media: post.media || '',
      mediaType: (post.mediaType === 'video' || /\.mp4(?:$|[?#])/i.test(String(post.media || ''))) ? 'video' : 'image',
      dataPostagem: post.data || post.createdAt || user.createdAt || null
    })));
    allPosts.sort((a, b) => new Date(b.dataPostagem || 0) - new Date(a.dataPostagem || 0));
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const pagePosts = allPosts.slice(0, limit);
    return sendJson(res, 200, { publicacoes: pagePosts, posts: pagePosts, total: allPosts.length });
  }

  if (req.method === 'GET' && (url.pathname === '/api/video' || url.pathname === '/api/video/')) {
    const videos = readUsers().flatMap(user =>
      (Array.isArray(user.publicacoes) ? user.publicacoes : [])
        .filter(post => post.mediaType === 'video' || /\.mp4(?:$|[?#])/i.test(String(post.media || '')))
        .map(post => ({
          id: post.id,
          idUsuario: user.id,
          username: user.username,
          nome: user.name || user.username,
          descricao: post.descricao || '',
          fotoPerfil: user.fotoperfil || '',
          verified: user.verified === true,
          curtidas: Math.max(0, Number(post.curtidas) || 0),
          visualizacoes: Math.max(0, Number(post.visualizacoes) || 0),
          video: post.media || '',
          media: post.media || '',
          mediaType: 'video',
          dataPostagem: post.data || post.createdAt || user.createdAt || null
        }))
    );
    videos.sort((a, b) => new Date(b.dataPostagem || 0) - new Date(a.dataPostagem || 0));
    return sendJson(res, 200, { videos, total: videos.length });
  }

  if (req.method === 'GET' && url.pathname === '/api/users') {
    const allUsers = readUsers();
    const term = String(url.searchParams.get('search') || '').trim().toLocaleLowerCase('pt-BR');
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 12));
    const filtered = allUsers.filter(user => {
      if (!term) return true;
      return String(user.username || '').toLocaleLowerCase('pt-BR').includes(term) ||
        String(user.name || '').toLocaleLowerCase('pt-BR').includes(term);
    });
    // A lista usa dados leves; o perfil completo é carregado ao tocar em "Visualizar perfil".
    const users = filtered.slice(0, limit).map(user => ({
      id: user.id,
      username: user.username,
      name: user.name || '',
      bio: user.bio || '',
      fotoperfil: user.fotoperfil || '',
      verified: user.verified === true,
      tags: Array.isArray(user.tags) ? user.tags : [],
      publicacao: user.publicacao || String((user.publicacoes || []).length),
      assistidos: user.assistidos || '0',
      videossalvos: user.videossalvos || '0',
      imagenssalvas: user.imagenssalvas || '0',
      publicacoesCount: Array.isArray(user.publicacoes) ? user.publicacoes.length : 0
    }));
    return sendJson(res, 200, { users, total: filtered.length });
  }

  if (req.method === 'GET' && url.pathname.startsWith('/api/users/')) {
    const requested = decodeURIComponent(url.pathname.slice('/api/users/'.length)).toLocaleLowerCase('pt-BR');
    const user = readUsers().find(item => item.username.toLocaleLowerCase('pt-BR') === requested);
    if (!user) return sendJson(res, 404, { error: 'Usuário não encontrado.' });
    return sendJson(res, 200, { user: publicUser(user) });
  }

  if (req.method === 'POST' && url.pathname === '/api/register') {
    let body;
    try { body = await readRequestBody(req); }
    catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }

    const username = normalizeUsername(body.username);
    const password = String(body.password || '');

    if (!validUsername(username)) {
      return sendJson(res, 400, { error: 'O nome deve ter de 2 a 30 letras, sem espaços ou símbolos.' });
    }
    if (password.length < 6 || password.length > 128) {
      return sendJson(res, 400, { error: 'A senha precisa ter entre 6 e 128 caracteres.' });
    }

    const users = readUsers();
    const exists = users.some(user => user.username.toLocaleLowerCase('pt-BR') === username.toLocaleLowerCase('pt-BR'));
    if (exists) return sendJson(res, 409, { error: 'Esse nome de usuário já está cadastrado.' });

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = (await scrypt(password, salt, 64)).toString('hex');
    const user = {
      id: crypto.randomUUID(),
      username,
      passwordSalt: salt,
      passwordHash,
      name: '',
      fotoperfil: '',
      bio: 'Membro da experiência TXVIDEOS',
      banner: '',
      publicacao: '0',
      assistidos: '0',
      videossalvos: '0',
      imagenssalvas: '0',
      links: { whatsapp: '', facebook: '', instagram: '', telegram: '' },
      verified: false,
      tags: [],
      codeRedemptions: [],
      publicacoes: [],
      createdAt: new Date().toISOString()
    };

    users.push(user);
    writeUsers(users);
    return sendJson(res, 201, {
      message: 'Conta criada com sucesso. Agora entre com seu usuário e senha.',
      user: publicUser(user)
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/login') {
    let body;
    try { body = await readRequestBody(req); }
    catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }

    const username = normalizeUsername(body.username);
    const password = String(body.password || '');
    const user = readUsers().find(item => item.username.toLocaleLowerCase('pt-BR') === username.toLocaleLowerCase('pt-BR'));
    if (!user || !password || !user.passwordSalt || !user.passwordHash) {
      return sendJson(res, 401, { error: 'Usuário ou senha incorretos.' });
    }

    const candidate = await scrypt(password, user.passwordSalt, 64);
    const expected = Buffer.from(user.passwordHash, 'hex');
    if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) {
      return sendJson(res, 401, { error: 'Usuário ou senha incorretos.' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, user.id);
    return sendJson(res, 200, { message: 'Login realizado com sucesso.', token, user: publicUser(user) });
  }

  if (url.pathname === '/api/logout' && req.method === 'POST') {
    const authorization = req.headers.authorization || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (token) sessions.delete(token);
    return sendJson(res, 200, { message: 'Sessão encerrada.' });
  }

  if (url.pathname === '/api/me/publicacoes' && req.method === 'POST') {
    const currentUser = authenticatedUser(req);
    if (!currentUser) return sendJson(res, 401, { error: 'Faça login para publicar.' });
    const mime = String(req.headers['x-media-type'] || '').toLowerCase();
    const ext = extensionForMime(mime);
    if (!ext) return sendJson(res, 400, {error:'Formato inválido. Use uma imagem ou vídeo MP4.'});
    const maxBytes = mime === 'video/mp4' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    const filename = `${crypto.randomUUID()}.${ext}`;
    const destination = path.join(mime === 'video/mp4' ? VIDEO_DIR : UPLOADS_DIR, filename);
    let received = 0, failed = false;
    const output = fs.createWriteStream(destination, {flags:'wx'});
    req.on('data', chunk => {
      received += chunk.length;
      if (received > maxBytes && !failed) {
        failed = true; output.destroy();
        fs.rm(destination, {force:true}, () => {});
        console.error(('\\n[TXVIDEOS] ENVIO RECUSADO: limite de tamanho excedido'.brightRed));
        if (!res.headersSent) sendJson(res, 413, {error: mime === 'video/mp4' ? 'O vídeo ultrapassa 100 MB.' : 'A imagem ultrapassa 20 MB.'});
        req.destroy();
      }
    });
    output.on('error', error => {
      if (!failed) {
        failed = true;
        console.error(('\\n[TXVIDEOS] ERRO AO GRAVAR ARQUIVO: ' + error.message).brightRed);
        fs.rm(destination,{force:true},()=>{});
        if (!res.headersSent) sendJson(res,500,{error:'Não foi possível gravar o arquivo.'});
      }
    });
    output.on('finish', () => {
      if (failed) return;
      try {
        if (!received) throw Object.assign(new Error('Arquivo vazio.'),{statusCode:400});
        const users = readUsers();
        const index = users.findIndex(item => item.id === currentUser.id);
        if (index < 0) throw Object.assign(new Error('Usuário não encontrado.'),{statusCode:404});
        const user = users[index];
        if (!Array.isArray(user.publicacoes)) user.publicacoes = [];
        const publicacao = {
          id: crypto.randomUUID(), data: new Date().toISOString(),
          descricao: cleanText(req.headers['x-media-description'],500),
          visualizacoes:0, curtidas:0, curtidasUsuarios:[],
          media:`${mime === 'video/mp4' ? '/video' : '/uploads'}/${filename}`, mediaType:mime === 'video/mp4' ? 'video' : 'image'
        };
        user.publicacoes.unshift(publicacao); user.publicacao = String(user.publicacoes.length);
        users[index] = user; writeUsers(users);
        const terminalPublication = {
          id: publicacao.id,
          usuario: user.username,
          nome: user.name || user.username,
          tipo: publicacao.mediaType,
          descricao: publicacao.descricao,
          arquivo: publicacao.media,
          tamanho: `${(received / (1024 * 1024)).toFixed(2)} MB`,
          curtidas: publicacao.curtidas,
          visualizacoes: publicacao.visualizacoes,
          dataPostagem: publicacao.data
        };

        // Painel de publicação no terminal (cores vivas, sem negrito).
        const isVideo = publicacao.mediaType === 'video';
        const corTipo = isVideo ? 'brightMagenta' : 'brightCyan';
        const tituloTipo = isVideo ? 'NOVO VÍDEO ENVIADO' : 'NOVA FOTO ENVIADA';
        const linha = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━';
        const label = (texto) => String(texto).brightCyan;
        const valor = (texto) => String(texto ?? '—').brightWhite;
        const dataFormatada = new Date(publicacao.data).toLocaleString('pt-BR', {
          timeZone: 'America/Fortaleza'
        });

        console.log('');
        //console.log(linha[corTipo]);
        console.log('TXVIDEOS');
        console.log(`${tituloTipo}`);
      //  console.log(linha[corTipo]);
        console.log(`${label('USUÁRIO       ›')} ${valor(user.username)}`);
        console.log(`${label('NOME          ›')} ${valor(user.name || user.username)}`);
        console.log(`${label('TIPO          ›')} ${String(isVideo ? 'VÍDEO MP4' : 'IMAGEM')[corTipo]}`);
        console.log(`${label('DESCRIÇÃO     ›')} ${valor(publicacao.descricao || 'Sem descrição')}`);
        console.log(`${label('ARQUIVO       ›')} ${valor(publicacao.media)}`);
        console.log(`${label('TAMANHO       ›')} ${String(terminalPublication.tamanho).brightGreen}`);
        console.log(`${label('ID            ›')} ${valor(publicacao.id)}`);
        console.log(`${label('DATA          ›')} ${String(dataFormatada).brightYellow}`);
        console.log(`${label('CURTIDAS      ›')} ${valor(publicacao.curtidas)}`);
        console.log(`${label('VISUALIZAÇÕES ›')} ${valor(publicacao.visualizacoes)}`);
       // console.log(linha[corTipo]);
        console.log('PUBLICAÇÃO SALVA NO BANCO');
      //  console.log(linha[corTipo]);
        console.log('');
        const feedPublication = {id:publicacao.id,idUsuario:user.id,username:user.username,nome:user.name||user.username,descricao:publicacao.descricao,fotoPerfil:user.fotoperfil||'',verified:user.verified===true,curtidas:0,visualizacoes:0,publicacao:publicacao.media,mediaType:publicacao.mediaType,dataPostagem:publicacao.data};
        sendJson(res,201,{message:'Publicação salva e enviada ao feed.',publicacao,feedPublication,publicacoes:user.publicacoes,user:publicUser(user)});
      } catch (error) {
        fs.rm(destination,{force:true},()=>{});
        if (!res.headersSent) sendJson(res,error.statusCode||500,{error:error.message||'Não foi possível salvar a publicação.'});
      }
    });
    req.on('error', () => { if (!failed) { failed=true; output.destroy(); fs.rm(destination,{force:true},()=>{}); } });
    req.pipe(output);
    return;
  }

  const likeRoute = url.pathname.match(/^\/api\/publicacoes\/([^/]+)\/curtir$/);
  if (likeRoute && req.method === 'POST') {
    const currentUser = authenticatedUser(req);
    if (!currentUser) return sendJson(res, 401, { error: 'Entre na sua conta para curtir.' });
    const publicationId = decodeURIComponent(likeRoute[1]);
    const users = readUsers();
    let owner = null, publication = null;
    for (const user of users) {
      const found = (Array.isArray(user.publicacoes) ? user.publicacoes : []).find(item => String(item.id) === publicationId);
      if (found) { owner = user; publication = found; break; }
    }
    if (!owner || !publication) return sendJson(res, 404, { error: 'Publicação não encontrada.' });
    if (!Array.isArray(publication.curtidasUsuarios)) publication.curtidasUsuarios = [];
    const index = publication.curtidasUsuarios.indexOf(currentUser.id);
    const curtidoPorMim = index < 0;
    if (curtidoPorMim) publication.curtidasUsuarios.push(currentUser.id);
    else publication.curtidasUsuarios.splice(index, 1);
    // O contador inclui o engajamento-base; cada usuário autenticado só altera sua própria curtida.
    publication.curtidas = Math.max(0, (Number(publication.curtidas) || 0) + (curtidoPorMim ? 1 : -1));
    writeUsers(users);
    return sendJson(res, 200, { curtidas: publication.curtidas, curtidoPorMim, id: publication.id });
  }

  if (url.pathname.startsWith('/api/me/publicacoes/') && req.method === 'PATCH') {
    const currentUser = authenticatedUser(req);
    if (!currentUser) return sendJson(res, 401, { error: 'Faça login para atualizar a publicação.' });
    let body;
    try { body = await readRequestBody(req); }
    catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }
    const publicationId = decodeURIComponent(url.pathname.slice('/api/me/publicacoes/'.length));
    const users = readUsers();
    const user = users.find(item => item.id === currentUser.id);
    if (!user) return sendJson(res, 404, { error: 'Usuário não encontrado.' });
    if (!Array.isArray(user.publicacoes)) user.publicacoes = [];
    const publication = user.publicacoes.find(item => item.id === publicationId);
    if (!publication) return sendJson(res, 404, { error: 'Publicação não encontrada.' });
    publication.visualizacoes = Math.max(0, Math.floor(Number(body.visualizacoes) || 0));
    publication.curtidas = Math.max(0, Math.floor(Number(body.curtidas) || 0));
    writeUsers(users);
    return sendJson(res, 200, { publicacao: { ...publication, media: undefined } });
  }

  if (url.pathname === '/api/me/redeem' && req.method === 'POST') {
    const currentUser = authenticatedUser(req);
    if (!currentUser) return sendJson(res, 401, { error: 'Entre na sua conta para resgatar o código.' });
    let body;
    try { body = await readRequestBody(req); }
    catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }
    const code = cleanText(body.code, 40).toUpperCase();
    const rewards = { FIGDQ: { verified: true, tag: 'ITCH' } };
    if (!Object.prototype.hasOwnProperty.call(rewards, code)) return sendJson(res, 400, { error: 'Código inválido. Confira e tente novamente.' });
    const users = readUsers();
    const index = users.findIndex(item => item.id === currentUser.id);
    if (index < 0) return sendJson(res, 404, { error: 'Usuário não encontrado.' });
    const user = users[index];
    if (!Array.isArray(user.codeRedemptions)) user.codeRedemptions = [];
    if (user.codeRedemptions.includes(code)) return sendJson(res, 409, { error: 'Este perfil já resgatou este código.' });
    user.codeRedemptions.push(code);
    if (rewards[code].verified) user.verified = true;
    if (!Array.isArray(user.tags)) user.tags = [];
    if (!user.tags.includes(rewards[code].tag)) user.tags.push(rewards[code].tag);
    users[index] = user;
    writeUsers(users);
    return sendJson(res, 200, { message: 'Código resgatado com sucesso.', user: publicUser(user) });
  }

  if (url.pathname === '/api/me' && req.method === 'GET') {
    const user = authenticatedUser(req);
    if (!user) return sendJson(res, 401, { error: 'Sessão inválida ou expirada.' });
    return sendJson(res, 200, { user: publicUser(user) });
  }

  if (url.pathname === '/api/me' && req.method === 'PUT') {
    const currentUser = authenticatedUser(req);
    if (!currentUser) return sendJson(res, 401, { error: 'Faça login para editar seu perfil.' });
    let body;
    try { body = await readRequestBody(req); }
    catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }

    try {
      const users = readUsers();
      const index = users.findIndex(item => item.id === currentUser.id);
      if (index < 0) return sendJson(res, 404, { error: 'Usuário não encontrado.' });
      const user = users[index];
      user.name = cleanText(body.name, 30);
      user.bio = cleanText(body.bio, 160, 'Membro da experiência TXVIDEOS');
      user.fotoperfil = body.fotoperfil ? saveDataImage(body.fotoperfil, 'foto de perfil') : (user.fotoperfil || '');
      user.banner = body.banner ? saveDataImage(body.banner, 'banner') : (user.banner || '');
      const links = body.links && typeof body.links === 'object' ? body.links : {};
      user.links = {
        whatsapp: cleanText(links.whatsapp, 300),
        facebook: cleanText(links.facebook, 300),
        instagram: cleanText(links.instagram, 300),
        telegram: cleanText(links.telegram, 300)
      };
      users[index] = user;
      writeUsers(users);
      return sendJson(res, 200, { message: 'Perfil salvo com sucesso.', user: publicUser(user) });
    } catch (error) {
      return sendJson(res, error.statusCode || 400, { error: error.message || 'Não foi possível salvar o perfil.' });
    }
  }

  return sendJson(res, 404, { error: 'Rota da API não encontrada.' });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.avif':'image/avif'
};

function serveStatic(req, res, url) {
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { return sendJson(res, 400, { error: 'Caminho inválido.' }); }

  if (pathname === '/') pathname = '/TXVIDEOS.html';
  const filePath = path.resolve(ROOT, '.' + pathname);
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    return sendJson(res, 403, { error: 'Acesso negado.' });
  }

  fs.stat(filePath, (statError, stats) => {
    if (statError || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Arquivo não encontrado.');
    }
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff'
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}

migrateLegacyMedia();

const serverInstance = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    try { await handleApi(req, res, url); }
    catch (error) {
      console.error('Erro na API:', error);
      if (!res.headersSent) sendJson(res, 500, { error: 'Erro interno do servidor.' });
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { error: 'Método não permitido.' });
  }
  serveStatic(req, res, url);
});

let cloudflaredProcess = null;
let tunnelUrlShown = false;

// O túnel aponta para o servidor local, e o Host é ajustado para a origem
// local para que o site seja servido pela aplicação correta.
const TUNNEL_ORIGIN = process.env.TUNNEL_ORIGIN || `http://127.0.0.1:${PORT}`;

function showTunnelQRCode(publicUrl) {
  if (tunnelUrlShown) return;
  tunnelUrlShown = true;

  // Exibe somente o endereço público e o QR Code, nunca os logs do cloudflared.
  console.log('');
  console.log(`LINK PÚBLICO: ${publicUrl}`.brightGreen);
  console.log('');

  try {
    const qr = require('qrcode-terminal');
    qr.generate(publicUrl, { small: true }, code => {
      console.log(code);
      console.log('');
    });
  } catch {
    console.log('Para habilitar o QR Code, execute: npm install qrcode-terminal'.brightYellow);
  }
}

function startCloudflaredTunnel() {
  const executable = process.env.CLOUDFLARED_BIN || 'cloudflared';

  try {
    cloudflaredProcess = spawn(executable, [
      'tunnel',
      '--no-autoupdate',
      '--url',
      TUNNEL_ORIGIN,
      '--http-host-header',
      `localhost:${PORT}`
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    console.error('[ERRO] Não foi possível iniciar o Cloudflare Tunnel.'.brightRed);
    return;
  }

  let outputBuffer = '';
  const inspectOutput = chunk => {
    outputBuffer = (outputBuffer + chunk.toString()).slice(-16000);

    const match = outputBuffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match) showTunnelQRCode(match[0].replace(/[),.;]+$/, ''));
  };

  // Captura a URL tanto do stdout quanto do stderr, descartando os demais logs.
  cloudflaredProcess.stdout.on('data', inspectOutput);
  cloudflaredProcess.stderr.on('data', inspectOutput);

  cloudflaredProcess.on('error', () => {
    console.error('[ERRO] cloudflared não foi encontrado. Instale-o ou configure CLOUDFLARED_BIN.'.brightRed);
  });

  cloudflaredProcess.on('close', code => {
    if (!tunnelUrlShown && code !== 0) {
      console.error('[ERRO] O Cloudflare Tunnel foi encerrado antes de gerar o link.'.brightRed);
    }
    cloudflaredProcess = null;
    tunnelUrlShown = false;
  });
}

serverInstance.listen(PORT, HOST, () => {
  console.log(`TXVIDEOS ativo em http://localhost:${PORT}\n`.brightYellow);
  console.log(`API de usuários: http://localhost:${PORT}/api/users\n`.brightCyan);
  console.log(`http://localhost:${PORT}/api/video/\n`);
  console.log(`Banco JSON: ${USERS_FILE}\n`);
  startCloudflaredTunnel();
});

function shutdown(signal) {
  console.log(`\\n[TXVIDEOS] Encerrando servidor (${signal})...`.brightYellow);
  if (cloudflaredProcess) cloudflaredProcess.kill('SIGTERM');
  serverInstance.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
