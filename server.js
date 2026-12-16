const express = require('express');
const fs = require('fs');
const path = require('path');
const discord = require('discord.js');

const PORT = process.env.PORT || 3000;
const MODEL = process.env.KAY_MODEL || 'openai/gpt-oss-120b';
const { DISCORD_TOKEN, GROQ_API_KEY, KAY_SENHA } = process.env;
if (!KAY_SENHA || KAY_SENHA.length < 8) throw new Error('Defina KAY_SENHA com pelo menos 8 caracteres.');
const DIR = path.join(__dirname, 'commands');
fs.mkdirSync(DIR, { recursive: true });

const AsyncFunction = (async () => {}).constructor;
const TYPES = { string: 3, integer: 4, boolean: 5, user: 6, number: 10 };
const PERMS = ['KickMembers', 'BanMembers', 'ManageMessages', 'ModerateMembers', 'ManageRoles', 'ManageChannels'];
const NAME = /^[a-z0-9_-]{1,32}$/;
const commands = new Map();
let client = null;

function compile(cmd) {
  if (!NAME.test(cmd.name)) throw new Error('nome de comando inválido: ' + cmd.name);
  if (!cmd.description) throw new Error('comando sem descrição');
  const options = (cmd.options || []).map(o => {
    if (!NAME.test(o.name) || !TYPES[o.type] || !o.description) throw new Error('opção inválida em /' + cmd.name);
    return { name: o.name, description: o.description.slice(0, 100), type: TYPES[o.type], required: !!o.required };
  }).sort((a, b) => b.required - a.required);
  const data = { name: cmd.name, description: cmd.description.slice(0, 100), options, dm_permission: false };
  if (PERMS.includes(cmd.permission))
    data.default_member_permissions = String(discord.PermissionFlagsBits[cmd.permission]);
  // Lança SyntaxError se o código gerado não for JavaScript válido
  return { source: cmd, data, run: new AsyncFunction('interaction', 'discord', cmd.code) };
}

for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.json'))) {
  try {
    const c = compile(JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')));
    commands.set(c.data.name, c);
  } catch (e) { console.error(f, e.message); }
}

async function sync(guild) {
  try { await guild.commands.set([...commands.values()].map(c => c.data)); }
  catch (e) { console.error(`Não registrei comandos em "${guild.name}": ${e.message}. Convide o bot de novo pelo botão do site.`); }
}
async function syncAll(forcar) {
  if (!client?.isReady() || (!commands.size && !forcar)) return;
  for (const g of client.guilds.cache.values()) await sync(g);
}

function status() {
  if (!client?.isReady()) return { online: false, commands: [...commands.keys()] };
  const P = discord.PermissionFlagsBits;
  const perms = [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ReadMessageHistory, ...PERMS.map(p => P[p])]
    .reduce((a, b) => a | b, 0n);
  return {
    online: true,
    tag: client.user.tag,
    servers: client.guilds.cache.size,
    invite: `https://discord.com/oauth2/authorize?client_id=${client.application.id}&scope=bot+applications.commands&permissions=${perms}`,
    commands: [...commands.keys()]
  };
}

async function connect(token) {
  const next = new discord.Client({ intents: [discord.GatewayIntentBits.Guilds] });
  next.on('interactionCreate', async i => {
    if (!i.isChatInputCommand()) return;
    const c = commands.get(i.commandName);
    if (!c) return;
    try { await c.run(i, discord); }
    catch (e) {
      console.error('/' + i.commandName, e);
      const msg = { content: 'Erro no comando: ' + e.message.slice(0, 1500), ephemeral: true };
      await (i.replied || i.deferred ? i.followUp(msg) : i.reply(msg)).catch(() => {});
    }
  });
  next.on('guildCreate', g => commands.size && sync(g).catch(console.error));
  const ready = new Promise(r => next.once('ready', r));
  let timer;
  const limite = new Promise((_, rej) => timer = setTimeout(() => rej(new Error('O Discord não respondeu em 30 s. Verifique internet, VPN ou firewall.')), 30000));
  try { await Promise.race([next.login(token).then(() => ready), limite]); }
  catch (e) {
    await next.destroy();
    console.error('Falha ao conectar:', e);
    if (e.code === 'TokenInvalid') throw new Error('Token inválido. No Developer Portal, aba Bot, clique em Reset Token e cole o novo (não é o Client Secret nem a Public Key).');
    throw e;
  } finally { clearTimeout(timer); }
  if (client) await client.destroy();
  client = next;
  await syncAll();
}

const SYSTEM = `Você é a Kay IA, que programa comandos slash para um bot em discord.js v14. Responda em português.
Devolva JSON. "reply" é sua resposta curta. "commands" são comandos para criar ou substituir (vazio se for só conversa). "remove" são nomes para apagar.
"code" é o CORPO de uma função async (interaction, discord). Não use require, import nem function externa; use discord.EmbedBuilder etc.
Sempre responda com interaction.reply. Opções: interaction.options.getString/getInteger/getNumber/getBoolean/getUser('nome').
Só existe o intent Guilds: não há eventos de mensagem nem de entrada de membro; se pedirem isso, explique em "reply" e não invente.
Para moderação, defina "permission" e busque o membro com interaction.guild.members.fetch(id).`;

const FORMATO = `
Formato exato: {"reply":"texto","remove":["nome"],"commands":[{"name":"nome","description":"texto","permission":"none","options":[{"name":"nome","description":"texto","type":"string","required":true}],"code":"..."}]}
"permission": none, ${PERMS.join(', ')}. "type": ${Object.keys(TYPES).join(', ')}.`;

const history = [];
async function chat(text) {
  const current = [...commands.values()].map(c =>
    text.toLowerCase().includes(c.data.name) ? JSON.stringify(c.source) : c.data.name).join('\n');
  if (!GROQ_API_KEY) throw new Error('Falta a variável GROQ_API_KEY na hospedagem.');
  const messages = [
    { role: 'system', content: SYSTEM + FORMATO + '\nComandos que já existem:\n' + (current || 'nenhum') },
    ...history.slice(-4),
    { role: 'user', content: text }
  ];
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + GROQ_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, response_format: { type: 'json_object' },
      reasoning_effort: 'low', include_reasoning: false, max_completion_tokens: 3000, temperature: 0.2 })
  });
  if (res.status === 429) throw new Error('Limite grátis da IA atingido. Espere um minuto. Se continuar, tente amanhã.');
  if (!res.ok) throw new Error('IA: ' + (await res.text()).slice(0, 300));
  const out = JSON.parse((await res.json()).choices[0].message.content);
  out.commands ||= []; out.remove ||= []; out.reply ||= 'Feito.';

  // Valida tudo antes de gravar qualquer coisa
  const built = out.commands.map(compile);
  const total = new Set([...commands.keys(), ...built.map(c => c.data.name)]).size;
  if (total > 100) throw new Error('O Discord permite no máximo 100 comandos.');
  for (const name of out.remove.filter(n => commands.has(n))) {
    fs.renameSync(path.join(DIR, name + '.json'), path.join(DIR, name + '.bak'));
    commands.delete(name);
  }
  for (const c of built) {
    const file = path.join(DIR, c.data.name + '.json');
    if (fs.existsSync(file)) fs.copyFileSync(file, file.replace(/json$/, 'bak'));
    fs.writeFileSync(file, JSON.stringify(c.source, null, 2));
    commands.set(c.data.name, c);
  }
  if (built.length || out.remove.length) await syncAll(true);
  history.push({ role: 'user', content: text }, { role: 'assistant', content: out.reply });
  return { reply: out.reply, added: built.map(c => c.source), removed: out.remove };
}

const app = express();
app.use(express.json({ limit: '1mb' }));
for (const f of ['manifest.json', 'icon.png'])
  app.get('/' + f, (req, res) => res.sendFile(path.join(__dirname, f)));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/ping', (req, res) => res.send('ok'));

let erros = 0, bloqueio = 0;
app.use('/api', (req, res, next) => {
  if (Date.now() < bloqueio) return res.status(429).json({ error: 'Muitas senhas erradas. Espere 5 minutos.' });
  if (req.get('x-senha') !== encodeURIComponent(KAY_SENHA)) {
    if (++erros >= 10) { bloqueio = Date.now() + 300000; erros = 0; }
    return res.status(401).json({ error: 'Senha errada.' });
  }
  erros = 0; next();
});

let falha = '';
async function ligar() {
  const token = (DISCORD_TOKEN || '').trim().replace(/^["']|["']$/g, '').replace(/^Bot\s+/i, '');
  if (!token) { falha = 'Falta a variável DISCORD_TOKEN na hospedagem.'; return; }
  try { await connect(token); falha = ''; }
  catch (e) { falha = e.message; setTimeout(ligar, 60000); }
}

const route = fn => async (req, res) => {
  try { res.json(await fn(req.body)); }
  catch (e) { res.status(400).json({ error: e.message }); }
};
const tudo = () => ({ ...status(), falha, backup: [...commands.values()].map(c => c.source) });
let queue = Promise.resolve();
const fila = job => { const p = queue.then(job); queue = p.catch(() => {}); return p; };
app.get('/api/status', route(async () => tudo()));
app.post('/api/chat', route(b => fila(() => chat(String(b.text || '')))));
// Recoloca a cópia guardada no iPhone depois que a hospedagem reinicia
app.post('/api/restore', route(b => fila(async () => {
  if (!commands.size) {
    for (const c of b.commands.map(compile)) {
      fs.writeFileSync(path.join(DIR, c.data.name + '.json'), JSON.stringify(c.source));
      commands.set(c.data.name, c);
    }
    await syncAll();
  }
  return tudo();
})));

app.listen(PORT, '0.0.0.0', () => { console.log('Kay IA na porta ' + PORT); ligar(); });
