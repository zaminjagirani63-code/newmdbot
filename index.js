const express = require('express');
const path = require('path');
const fs = require('fs-extra');
const pino = require('pino');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    downloadMediaMessage
} = require('@whiskeysockets/baileys');
const config = require('./config');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const SESSIONS_DIR = path.join(__dirname, 'sessions');
fs.ensureDirSync(SESSIONS_DIR);

const activeSockets = new Map();
const sessionStatus = new Map();
const messageCache = new Map();
const groupGuards = new Map();
const processedIds = new Set();

// Persistent Auto-Channel React Targets (JIDs of channels watched by .chreact2)
const autoChannelTargets = new Map(); // channelJid -> { link, addedBy }

const autoModes = {
    autofollow: true,
    autoreact: false,
    autoreply: false,
    statusview: true,
    statuslike: true,
    statusreply: false
};

const autoReplyText = "🤖 *PROXZAMIN MD BOT Auto-Reply:* Message receive ho gaya! Menu ke liye *.menu* bhejein.";
const loveEnjoyEmojis = [
    "❤️", "🥰", "🤩", "😍", "🔥", "💖", "✨", "🎉", "🥳", "💫",
    "💯", "👑", "🌹", "💝", "🙌", "👏", "🫶", "💓", "🌟", "💥"
];

const jokes = [
    "😂 Teacher: Batayo 10 mein se 2 gayab ho jayein to kya bachega?\nStudent: Sir 0! Kyunki 10 ke dono digits gayab ho gaye!",
    "🤣 Dost: Yaar mujhe aisi shadi karni hai jo kabhi na toote.\nMain: To Lego wali le le bhai!",
    "😄 Papa: Beta result kaisa aaya?\nBeta: Papa bilkul weather report jaisa—kuch keh nahi sakte kab barish ho jaye!",
    "😆 Dost: Kal raat itni sardi thi ke mera phone bhi 2% pe freeze ho gaya!\nMain: Charger odha diya karo bhai!",
    "😂 Doctor: Aapko bhoolne ki bimari kab se hai?\nPatient: Kaun si bimari doctor sahab?"
];

let cachedVersion = null;
let cachedDp = null;

async function getVersionCached() {
    if (cachedVersion) return cachedVersion;
    try {
        cachedVersion = await fetchLatestBaileysVersion();
        return cachedVersion;
    } catch {
        return { version: [2, 3000, 1015901307] };
    }
}

async function getDpCached() {
    if (!cachedDp) {
        cachedDp = await config.getBotImageBuffer();
    }
    return cachedDp;
}

function unwrapMsg(m) {
    if (!m) return null;
    let cur = m;
    for (let i = 0; i < 6; i++) {
        if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
        else if (cur.editedMessage?.message) cur = cur.editedMessage.message;
        else break;
    }
    return cur;
}

function getBody(m) {
    const inner = unwrapMsg(m);
    if (!inner) return '';
    return (
        inner.conversation ||
        inner.extendedTextMessage?.text ||
        inner.imageMessage?.caption ||
        inner.videoMessage?.caption ||
        inner.documentMessage?.caption ||
        inner.buttonsResponseMessage?.selectedButtonId ||
        inner.listResponseMessage?.singleSelectReply?.selectedRowId ||
        ''
    );
}

function getQuotedInfo(msg) {
    const inner = unwrapMsg(msg?.message) || {};
    const ctx =
        inner.extendedTextMessage?.contextInfo ||
        inner.imageMessage?.contextInfo ||
        inner.videoMessage?.contextInfo ||
        inner.audioMessage?.contextInfo ||
        inner.documentMessage?.contextInfo ||
        msg?.message?.extendedTextMessage?.contextInfo ||
        {};
    const qMsg = ctx.quotedMessage ? unwrapMsg(ctx.quotedMessage) : null;
    return {
        stanzaId: ctx.stanzaId,
        participant: ctx.participant,
        quotedMessage: qMsg
    };
}

function normalizeUserJid(rawInput, fallbackJid = null) {
    if (fallbackJid && fallbackJid.includes('@')) {
        return fallbackJid.replace(/:\d+@/, '@');
    }
    const digits = (rawInput || '').replace(/[^0-9]/g, '');
    if (digits.length >= 7) {
        return digits + '@s.whatsapp.net';
    }
    return null;
}

function extractChannelInfo(rawText) {
    if (!rawText) return null;
    const match = rawText.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)(?:\/(\d+))?/i);
    if (!match) return null;
    return {
        inviteCode: match[1],
        postId: match[2] || null
    };
}

async function resolveNewsletterJid(sock, parsedInfo) {
    if (parsedInfo?.inviteCode && typeof sock.newsletterMetadata === 'function') {
        try {
            const meta = await sock.newsletterMetadata('invite', parsedInfo.inviteCode);
            if (meta?.id) return meta.id;
        } catch {}
    }
    return null;
}

async function followOwnerChannel(sock) {
    if (!autoModes.autofollow) return;
    try {
        const parsed = extractChannelInfo(config.CHANNEL_LINK);
        const jid = (await resolveNewsletterJid(sock, parsed)) || config.CHANNEL_JID;
        if (jid && typeof sock.newsletterFollow === 'function') {
            await sock.newsletterFollow(jid).catch(() => {});
        }
    } catch {}
}

async function reactToNewsletterPost(sock, newsletterJid, serverId, emoji) {
    if (!newsletterJid || !serverId) return false;
    try {
        if (typeof sock.newsletterReactMessage === 'function') {
            await sock.newsletterReactMessage(newsletterJid, String(serverId), emoji);
            return true;
        }
    } catch {}
    try {
        await sock.sendMessage(newsletterJid, {
            react: {
                text: emoji,
                key: {
                    remoteJid: newsletterJid,
                    id: String(serverId),
                    server_id: String(serverId),
                    fromMe: false
                }
            }
        });
        return true;
    } catch {
        return false;
    }
}

function extractAudioPayload(qMsg) {
    if (!qMsg) return null;
    if (qMsg.audioMessage) {
        return {
            kind: 'audio',
            media: qMsg.audioMessage,
            isPtt: Boolean(qMsg.audioMessage.ptt),
            mimetype: qMsg.audioMessage.mimetype || (qMsg.audioMessage.ptt ? 'audio/ogg; codecs=opus' : 'audio/mpeg'),
            fileName: 'voice-audio.mp3'
        };
    }
    if (qMsg.documentMessage) {
        const doc = qMsg.documentMessage;
        const mime = (doc.mimetype || '').toLowerCase();
        const fname = (doc.fileName || '').toLowerCase();
        const isAudioDoc =
            mime.startsWith('audio/') ||
            mime.includes('ogg') ||
            mime.includes('mpeg') ||
            mime.includes('mp3') ||
            mime.includes('mp4') ||
            mime.includes('wav') ||
            mime.includes('aac') ||
            mime.includes('m4a') ||
            /\.(mp3|ogg|opus|wav|m4a|aac|amr|flac|webm|mp4)$/i.test(fname);

        if (isAudioDoc) {
            return {
                kind: 'document',
                media: doc,
                isPtt: false,
                mimetype: doc.mimetype || 'audio/mpeg',
                fileName: doc.fileName || 'music.mp3'
            };
        }
    }
    return null;
}

function buildCompleteMenu(sessionNum) {
    return `╭━━━〔 *${config.BOT_FANCY}* 〕━━━╮
┃ 📱 *Device:* +${sessionNum}
┃ ⚡ *Mode:* Complete v13 Verified
╰━━━━━━━━━━━━━━━━━━━━━━╯

╭─「 *📢 CHANNEL & AUTO-REACT* 」
│ ◈ .fwd <channel-link> (reply voice/mp3)
│ ◈ .chreact <post-link> [emoji]
│ ◈ .chreact2 <channel-link> (auto-react new posts!)
│ ◈ .chreact2 off | .chreact2 list
│ ◈ .chfollow <channel-link>
│ ◈ .chinfo <channel-link>
╰────────────────────────

╭─「 *⚡ AUTO & CHAT CONTROLS* 」
│ ◈ .autoreact on/off  ◈ .autoreply on/off
│ ◈ .autofollow on/off ◈ .antidelete on/off
│ ◈ .menu  ◈ .help  ◈ .ping  ◈ .owner  ◈ .joke
│ ◈ .send  ◈ .reply  ◈ .forward  ◈ .edit  ◈ .delete
│ ◈ .react  ◈ .viewonce  ◈ .vv  ◈ .dp  ◈ .getdp
│ ◈ .pin  ◈ .unpin  ◈ .star  ◈ .unstar
│ ◈ .chatid  ◈ .chatinfo  ◈ .chatlist
│ ◈ .clear  ◈ .archive  ◈ .unarchive
│ ◈ .mute  ◈ .unmute  ◈ .read  ◈ .unread
│ ◈ .online  ◈ .typing  ◈ .recording  ◈ .broadcast
╰────────────────────────

╭─「 *👥 CONTACTS & BLOCK* 」
│ ◈ .block  ◈ .unblock  ◈ .blocklist
│ ◈ .contact  ◈ .contacts
╰────────────────────────

╭─「 *🛡️ GROUP & ADMIN* 」
│ ◈ .antilink on/off  ◈ .groupinfo  ◈ .grouplist
│ ◈ .groupcreate  ◈ .add  ◈ .kick  ◈ .allkick
│ ◈ .promote  ◈ .demote  ◈ .tagall  ◈ .mention
│ ◈ .groupname  ◈ .groupdesc  ◈ .groupdp
│ ◈ .link  ◈ .grouprevoke  ◈ .groupleave
│ ◈ .groupmute  ◈ .groupunmute  ◈ .groupcount
╰────────────────────────

╭─「 *🔌 SESSION, PROFILE & STATUS* 」
│ ◈ .pair  ◈ .status  ◈ .reconnect  ◈ .logout  ◈ .restart
│ ◈ .profile  ◈ .setname  ◈ .setbio  ◈ .setdp
│ ◈ .lastseen  ◈ .profilephoto  ◈ .about
│ ◈ .statusview  ◈ .statuslike  ◈ .statusreply
│ ◈ .downloadstatus  ◈ .sendimage  ◈ .sendvideo
│ ◈ .sendaudio  ◈ .senddocument  ◈ .sendlocation
│ ◈ .sendcontact  ◈ .sendpoll
╰────────────────────────
📢 *Follow the ${config.CHANNEL_NAME} channel on WhatsApp:* ${config.CHANNEL_LINK}`;
}

app.get('/health', (req, res) => {
    res.status(200).json({ ok: true, bot: config.BOT_NAME, sessions: activeSockets.size });
});

app.get('/bot-dp', async (req, res) => {
    const buf = await getDpCached();
    if (buf) {
        res.set('Content-Type', 'image/jpeg');
        return res.send(buf);
    }
    res.redirect(config.DIRECT_IMAGE_URL);
});

async function startSession(phoneNumber, isPairing = false) {
    const cleanNum = phoneNumber.replace(/[^0-9]/g, '');
    const sessionPath = path.join(SESSIONS_DIR, cleanNum);
    fs.ensureDirSync(sessionPath);

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await getVersionCached();

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
        },
        markOnlineOnConnect: true,
        generateHighQualityLinkPreview: false,
        syncFullHistory: false,
        getMessage: async (key) => {
            const cached = messageCache.get(key.id);
            return cached?.message || { conversation: '' };
        }
    });

    activeSockets.set(cleanNum, sock);
    sessionStatus.set(cleanNum, 'Connecting');

    sock.ev.on('creds.update', saveCreds);

    let pairingCode = null;
    if (isPairing && !sock.authState.creds.registered) {
        await new Promise(r => setTimeout(r, 800));
        try {
            const code = await sock.requestPairingCode(cleanNum);
            pairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
        } catch (err) {
            console.error('Pair code error:', err);
        }
    }

    const followLoop = setInterval(() => {
        if (sessionStatus.get(cleanNum) === 'Connected') {
            followOwnerChannel(sock);
        }
    }, 3 * 60 * 1000);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'open') {
            sessionStatus.set(cleanNum, 'Connected');
            await followOwnerChannel(sock);

            // Auto-follow all watched .chreact2 channels on this device
            for (const targetJid of autoChannelTargets.keys()) {
                if (typeof sock.newsletterFollow === 'function') {
                    await sock.newsletterFollow(targetJid).catch(() => {});
                }
            }

            const dp = await getDpCached();
            const fullMenu = buildCompleteMenu(cleanNum);
            if (dp) {
                await sock.sendMessage(sock.user.id, { image: dp, caption: fullMenu }).catch(() => {});
            } else {
                await sock.sendMessage(sock.user.id, { text: fullMenu }).catch(() => {});
            }
        } else if (connection === 'close') {
            clearInterval(followLoop);
            const code = lastDisconnect?.error?.output?.statusCode;
            const reconnect = code !== DisconnectReason.loggedOut;
            if (reconnect) {
                sessionStatus.set(cleanNum, 'Reconnecting');
                setTimeout(() => startSession(cleanNum, false), 1500);
            } else {
                activeSockets.delete(cleanNum);
                sessionStatus.delete(cleanNum);
                fs.removeSync(sessionPath);
            }
        }
    });

    sock.ev.on('messages.update', async (updates) => {
        for (const up of updates) {
            if (up.update?.messageStubType === 1 || up.update?.message === null) {
                const saved = messageCache.get(up.key.id);
                if (saved?.key?.remoteJid) {
                    const guard = groupGuards.get(saved.key.remoteJid) || { antidelete: true };
                    if (guard.antidelete !== false) {
                        const targetJid = saved.key.remoteJid;
                        const who = saved.key.participant || targetJid;
                        const txt = getBody(saved.message);
                        await sock.sendMessage(targetJid, {
                            text: `🗑️ *ANTI-DELETE ALERT*\n• *User:* @${who.split('@')[0]}\n• *Deleted:* ${txt || '[Media / File]'}`,
                            mentions: [who]
                        }).catch(() => {});
                    }
                }
            }
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        for (const msg of messages) {
            if (!msg?.key?.remoteJid) continue;
            const from = msg.key.remoteJid;

            // 1. Automatic Channel Post Reaction (.chreact2 watcher)
            if (from.endsWith('@newsletter') && autoChannelTargets.has(from)) {
                const serverId = msg.key.server_id || msg.key.id;
                const dedupKey = `chreact2:${from}:${serverId}`;
                if (serverId && !processedIds.has(dedupKey)) {
                    processedIds.add(dedupKey);
                    for (const [, deviceSock] of activeSockets.entries()) {
                        const emoji = loveEnjoyEmojis[Math.floor(Math.random() * loveEnjoyEmojis.length)];
                        await reactToNewsletterPost(deviceSock, from, serverId, emoji);
                    }
                }
                continue;
            }

            if (!msg.message || !msg.key.id) continue;

            // Deduplicate per device session so commands trigger cleanly once
            const msgDedup = `${cleanNum}:${msg.key.id}`;
            if (processedIds.has(msgDedup)) continue;
            processedIds.add(msgDedup);
            if (processedIds.size > 5000) {
                const oldest = processedIds.values().next().value;
                processedIds.delete(oldest);
            }

            if (from === 'status@broadcast') {
                if (autoModes.statusview) await sock.readMessages([msg.key]).catch(() => {});
                if (autoModes.statuslike && msg.key.participant) {
                    await sock.sendMessage('status@broadcast', {
                        react: { text: '💚', key: msg.key }
                    }, { statusJidList: [msg.key.participant] }).catch(() => {});
                }
                continue;
            }

            messageCache.set(msg.key.id, msg);
            if (messageCache.size > 2500) {
                const oldest = messageCache.keys().next().value;
                messageCache.delete(oldest);
            }

            const isGroup = from.endsWith('@g.us');
            const body = getBody(msg.message).trim();
            if (!body) continue;

            if (isGroup && !msg.key.fromMe) {
                const gGuard = groupGuards.get(from) || { antilink: false };
                if (gGuard.antilink && /(https?:\/\/|chat\.whatsapp\.com\/|t\.me\/)/i.test(body)) {
                    await sock.sendMessage(from, { delete: msg.key }).catch(() => {});
                    const senderTag = msg.key.participant;
                    await sock.sendMessage(from, {
                        text: `🛡️ *ANTI-LINK ACTIVE* — Link deleted from @${senderTag.split('@')[0]}!`,
                        mentions: [senderTag]
                    }).catch(() => {});
                    continue;
                }
            }

            if (autoModes.autoreact && !msg.key.fromMe) {
                const pick = loveEnjoyEmojis[Math.floor(Math.random() * loveEnjoyEmojis.length)];
                await sock.sendMessage(from, { react: { text: pick, key: msg.key } }).catch(() => {});
            }

            const prefix = config.PREFIXES.find(p => body.startsWith(p));
            if (prefix) {
                const args = body.slice(prefix.length).trim().split(/ +/);
                const command = (args.shift() || '').toLowerCase();
                if (command) {
                    await runCommand(sock, msg, cleanNum, command, args, body).catch((e) => {
                        console.error('Command error:', command, e);
                    });
                }
                continue;
            }

            // Auto-reply for incoming DMs (when enabled via .autoreply on)
            if (autoModes.autoreply && !msg.key.fromMe && !isGroup) {
                await sock.sendMessage(from, { text: autoReplyText }, { quoted: msg }).catch(() => {});
            }
        }
    });

    sock.ev.on('group-participants.update', async (anu) => {
        try {
            const meta = await sock.groupMetadata(anu.id);
            for (const member of anu.participants) {
                const tag = `@${member.split('@')[0]}`;
                if (anu.action === 'add') {
                    await sock.sendMessage(anu.id, {
                        text: `✨ *WELCOME TO ${meta.subject}* ✨\nHello ${tag}, *${config.BOT_NAME}*!`,
                        mentions: [member]
                    }).catch(() => {});
                } else if (anu.action === 'remove') {
                    await sock.sendMessage(anu.id, {
                        text: `👋 *GOODBYE* ${tag} from *${meta.subject}*!`,
                        mentions: [member]
                    }).catch(() => {});
                }
            }
        } catch {}
    });

    return { sock, pairingCode };
}

async function runCommand(sock, msg, sessionNum, command, args, fullBody) {
    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');
    const sender = isGroup ? msg.key.participant : from;
    const text = args.join(' ').trim();
    const contextInfo = getQuotedInfo(msg);
    const reply = (txt) => sock.sendMessage(from, { text: txt }, { quoted: msg });

    switch (command) {
        case 'menu':
        case 'help':
        case 'allmenu': {
            const dp = await getDpCached();
            const fullMenu = buildCompleteMenu(sessionNum);
            if (dp) {
                await sock.sendMessage(from, { image: dp, caption: fullMenu }, { quoted: msg });
            } else {
                await reply(fullMenu);
            }
            break;
        }

        case 'ping':
            await reply('⚡ *Pong!* Bot is running fast & verified.');
            break;

        case 'owner':
            await reply(`👑 *Owner:* +${config.OWNER_NUMBER}\n📢 *Follow the ${config.CHANNEL_NAME} channel on WhatsApp:* ${config.CHANNEL_LINK}`);
            break;

        case 'joke':
            await reply(jokes[Math.floor(Math.random() * jokes.length)]);
            break;

        // ON/OFF Auto toggles
        case 'autoreply': {
            const mode = text.toLowerCase();
            autoModes.autoreply = mode === 'off' ? false : mode === 'on' ? true : !autoModes.autoreply;
            await reply(`💬 *Auto-Reply:* *${autoModes.autoreply ? 'ON ✅' : 'OFF ❌'}*`);
            break;
        }

        case 'autoreact': {
            const mode = text.toLowerCase();
            autoModes.autoreact = mode === 'off' ? false : mode === 'on' ? true : !autoModes.autoreact;
            await reply(`⚡ *Chat Auto-React:* *${autoModes.autoreact ? 'ON ✅' : 'OFF ❌'}*`);
            break;
        }

        case 'autofollow': {
            const mode = text.toLowerCase();
            autoModes.autofollow = mode === 'off' ? false : mode === 'on' ? true : !autoModes.autofollow;
            if (autoModes.autofollow) await followOwnerChannel(sock);
            await reply(`📢 *Auto-Follow Owner Channel:* *${autoModes.autofollow ? 'ON ✅' : 'OFF ❌'}*`);
            break;
        }

        // Channel Commands
        case 'chfollow': {
            if (!text) return reply('Format: *.chfollow https://whatsapp.com/channel/<code>*');
            const parsed = extractChannelInfo(text);
            const jid = await resolveNewsletterJid(sock, parsed);
            if (!jid) return reply('❌ Channel link invalid hai ya resolve nahi ho saka.');
            let count = 0;
            for (const [, s] of activeSockets.entries()) {
                if (typeof s.newsletterFollow === 'function') {
                    await s.newsletterFollow(jid).then(() => count++).catch(() => {});
                }
            }
            await reply(`✅ *Channel Followed* from *${count}* connected device(s)!`);
            break;
        }

        case 'chinfo': {
            if (!text) return reply('Format: *.chinfo https://whatsapp.com/channel/<code>*');
            const parsed = extractChannelInfo(text);
            if (!parsed?.inviteCode || typeof sock.newsletterMetadata !== 'function') {
                return reply('❌ Valid channel link dein.');
            }
            try {
                const meta = await sock.newsletterMetadata('invite', parsed.inviteCode);
                await reply(
                    `📢 *Channel Info*\n` +
                    `• *Name:* ${meta?.name || 'N/A'}\n` +
                    `• *JID:* \`${meta?.id || 'N/A'}\`\n` +
                    `• *Subscribers:* ${meta?.subscribers || 'N/A'}`
                );
            } catch {
                await reply('❌ Channel info fetch nahi ho saki.');
            }
            break;
        }

        case 'chreact': {
            const [linkArg, emojiArg] = args;
            if (!linkArg) return reply('Format: *.chreact https://whatsapp.com/channel/<code>/<postId> 🥰*');
            const parsed = extractChannelInfo(linkArg);
            const jid = (await resolveNewsletterJid(sock, parsed)) || config.CHANNEL_JID;
            const postId = parsed?.postId;
            if (!jid || !postId) return reply('❌ Post link mein post ID zaroori hai (e.g. `.../channel/CODE/45`).');

            let ok = 0;
            for (const [, s] of activeSockets.entries()) {
                const emoji = emojiArg || loveEnjoyEmojis[Math.floor(Math.random() * loveEnjoyEmojis.length)];
                const sent = await reactToNewsletterPost(s, jid, postId, emoji);
                if (sent) ok++;
            }
            await reply(
                ok > 0
                    ? `✅ *Channel Post Reacted* from *${ok}* connected device(s)!`
                    : '❌ React nahi ho saka. Pehle channel follow check karein.'
            );
            break;
        }

        // .chreact2: Auto-react to EVERY NEW POST from a channel across ALL connected devices
        case 'chreact2': {
            const sub = text.toLowerCase();
            if (!text) {
                return reply(
                    '📢 *Auto Channel React (.chreact2)*\n' +
                    '• *.chreact2 <channel-link>* — Is channel ki har nayi post par all connected devices se automatic love/enjoy emoji react lagayega\n' +
                    '• *.chreact2 list* — Active watched channels dekhein\n' +
                    '• *.chreact2 off* — Sab channels se auto-react band karein'
                );
            }

            if (sub === 'off' || sub === 'clear') {
                autoChannelTargets.clear();
                return reply('🛑 *Auto Channel React (.chreact2) OFF* — Sab channels watch list se hata diye gaye.');
            }

            if (sub === 'list') {
                if (!autoChannelTargets.size) {
                    return reply('ℹ️ Abhi koi channel `.chreact2` mein active nahi hai.');
                }
                const lines = [...autoChannelTargets.entries()]
                    .map(([jid, info], i) => `${i + 1}. ${info.link} (\`${jid}\`)`)
                    .join('\n');
                return reply(`📢 *Active .chreact2 Channels (${autoChannelTargets.size}):*\n\n${lines}`);
            }

            const parsed = extractChannelInfo(text);
            if (!parsed?.inviteCode) {
                return reply('❌ Valid WhatsApp channel link bhejein: *.chreact2 https://whatsapp.com/channel/<code>*');
            }

            const channelJid = await resolveNewsletterJid(sock, parsed);
            if (!channelJid) {
                return reply('❌ Channel resolve nahi ho saka. Link dubara check karein.');
            }

            autoChannelTargets.set(channelJid, { link: text, addedBy: sessionNum });

            let followedDevices = 0;
            for (const [, s] of activeSockets.entries()) {
                if (typeof s.newsletterFollow === 'function') {
                    await s.newsletterFollow(channelJid).then(() => followedDevices++).catch(() => {});
                }
            }

            await reply(
                `✅ *Auto Channel React (.chreact2) ON!*\n` +
                `• *Channel JID:* \`${channelJid}\`\n` +
                `• *Followed Devices:* ${followedDevices}/${activeSockets.size}\n` +
                `• Ab is channel par jab bhi koi nayi post aayegi, saari connected devices se automatic 🥰🤩❤️🔥😍 random emojis react honge!`
            );
            break;
        }

        case 'fwd': {
            const qMsg = contextInfo?.quotedMessage;
            const audioInfo = extractAudioPayload(qMsg);
            if (!audioInfo) {
                return reply('❌ Kisi voice note, recording, ya MP3/audio file ko reply karke *.fwd <channel-link>* bhejein.');
            }

            try {
                const mediaWrapper = audioInfo.kind === 'audio'
                    ? { audioMessage: audioInfo.media }
                    : { documentMessage: audioInfo.media };

                const buffer = await downloadMediaMessage(
                    {
                        key: {
                            remoteJid: from,
                            id: contextInfo.stanzaId || msg.key.id,
                            participant: contextInfo.participant
                        },
                        message: mediaWrapper
                    },
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );

                const linkMatch = fullBody.match(/https?:\/\/whatsapp\.com\/channel\/[A-Za-z0-9]+(?:\/\d+)?/i);
                const targetLink = linkMatch ? linkMatch[0] : config.CHANNEL_LINK;
                const parsed = extractChannelInfo(targetLink);
                const channelJid = (await resolveNewsletterJid(sock, parsed)) || config.CHANNEL_JID;

                if (!channelJid) {
                    return reply('❌ Channel JID resolve nahi ho saka.');
                }

                if (typeof sock.newsletterFollow === 'function') {
                    await sock.newsletterFollow(channelJid).catch(() => {});
                }

                if (audioInfo.kind === 'audio') {
                    await sock.sendMessage(channelJid, {
                        audio: buffer,
                        mimetype: audioInfo.mimetype,
                        ptt: audioInfo.isPtt
                    });
                } else {
                    try {
                        await sock.sendMessage(channelJid, {
                            audio: buffer,
                            mimetype: audioInfo.mimetype.startsWith('audio/') ? audioInfo.mimetype : 'audio/mpeg',
                            ptt: false
                        });
                    } catch {
                        await sock.sendMessage(channelJid, {
                            document: buffer,
                            mimetype: audioInfo.mimetype,
                            fileName: audioInfo.fileName
                        });
                    }
                }

                await reply('✅ *Voice / Audio successfully forwarded to channel!*');
            } catch (err) {
                await reply(`❌ Forward failed: ${err?.message || 'Unknown error'}`);
            }
            break;
        }

        case 'viewonce':
        case 'vv': {
            const voContent = contextInfo?.quotedMessage;
            const img = voContent?.imageMessage;
            const vid = voContent?.videoMessage;
            const aud = voContent?.audioMessage;
            if (!img && !vid && !aud) {
                return reply('👁️ Kisi *View-Once* photo, video ya voice ko reply karke *.viewonce* ya *.vv* likhein.');
            }
            const buf = await downloadMediaMessage(
                { key: { remoteJid: from, id: contextInfo.stanzaId || msg.key.id, participant: contextInfo.participant }, message: voContent },
                'buffer',
                {},
                { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
            );
            if (img) await sock.sendMessage(from, { image: buf, caption: `🔓 *ViewOnce Unlocked*\n${img.caption || ''}` }, { quoted: msg });
            else if (vid) await sock.sendMessage(from, { video: buf, caption: `🔓 *ViewOnce Unlocked*\n${vid.caption || ''}` }, { quoted: msg });
            else if (aud) await sock.sendMessage(from, { audio: buf, mimetype: aud.mimetype || 'audio/mp4', ptt: Boolean(aud.ptt) }, { quoted: msg });
            break;
        }

        case 'dp':
        case 'getdp': {
            const targetJid = normalizeUserJid(text, contextInfo?.participant) || sender;
            try {
                const ppUrl = await sock.profilePictureUrl(targetJid, 'image');
                await sock.sendMessage(from, {
                    image: { url: ppUrl },
                    caption: `🖼️ *DP Downloaded* — @${targetJid.split('@')[0]}`,
                    mentions: [targetJid]
                }, { quoted: msg });
            } catch {
                await reply('❌ Is contact ki DP private hai ya set nahi hai.');
            }
            break;
        }

        case 'antilink': {
            if (!isGroup) return reply('❌ Yeh command sirf group mein chalti hai.');
            const cur = groupGuards.get(from) || { antilink: false, antidelete: true };
            cur.antilink = text === 'off' ? false : text === 'on' ? true : !cur.antilink;
            groupGuards.set(from, cur);
            await reply(`🛡️ *Anti-Link:* *${cur.antilink ? 'ON ✅' : 'OFF ❌'}*`);
            break;
        }
        case 'antidelete': {
            const cur = groupGuards.get(from) || { antilink: false, antidelete: true };
            cur.antidelete = text === 'off' ? false : text === 'on' ? true : !cur.antidelete;
            groupGuards.set(from, cur);
            await reply(`🗑️ *Anti-Delete:* *${cur.antidelete ? 'ON ✅' : 'OFF ❌'}*`);
            break;
        }

        case 'pair':
        case 'paircode': {
            const target = text.replace(/[^0-9]/g, '');
            if (!target) return reply('Example: *.pair 923001234567*');
            const res = await startSession(target, true);
            await reply(`🔐 *Pairing Code for +${target}:*\n\n*${res.pairingCode || 'Try again'}*`);
            break;
        }
        case 'connect':
        case 'reconnect':
            await reply('🔄 Reconnecting...');
            await startSession(sessionNum, false);
            break;
        case 'disconnect':
        case 'logout':
            await reply('👋 Disconnecting...');
            await sock.logout();
            break;
        case 'restart':
            await reply('♻️ Restarting...');
            process.exit(0);
            break;
        case 'status':
        case 'session':
        case 'sessioninfo':
            await reply(
                `✅ *${config.BOT_NAME} v13 Status*\n` +
                `• Active Devices: ${activeSockets.size}\n` +
                `• Current Device: +${sessionNum}\n` +
                `• Auto-Reply: ${autoModes.autoreply ? 'ON' : 'OFF'}\n` +
                `• Chat Auto-React: ${autoModes.autoreact ? 'ON' : 'OFF'}\n` +
                `• Watched Channels (.chreact2): ${autoChannelTargets.size}`
            );
            break;

        case 'profile':
            await reply(`👤 *Profile*\n• JID: ${sock.user.id}\n• Name: ${sock.user.name || config.BOT_NAME}`);
            break;
        case 'setname':
            if (!text) return reply('Likhein: *.setname PROXZAMIN MD BOT*');
            await sock.updateProfileName(text);
            await reply(`✅ Name updated: *${text}*`);
            break;
        case 'setstatus':
        case 'setbio':
            if (!text) return reply('Likhein: *.setbio Powered by PROXZAMIN MD BOT*');
            await sock.updateProfileStatus(text);
            await reply(`✅ Bio updated: *${text}*`);
            break;
        case 'setdp': {
            const dp = await getDpCached();
            if (dp) {
                await sock.updateProfilePicture(sock.user.id, dp);
                await reply('✅ DP updated!');
            }
            break;
        }
        case 'lastseen':
            await sock.updateLastSeenPrivacy(text === 'none' ? 'none' : 'all');
            await reply(`✅ Last seen: *${text || 'all'}*`);
            break;
        case 'profilephoto':
            await sock.updateProfilePicturePrivacy(text === 'none' ? 'none' : 'all');
            await reply(`✅ Profile photo: *${text || 'all'}*`);
            break;
        case 'about':
            await sock.updateStatusPrivacy(text === 'none' ? 'none' : 'all');
            await reply(`✅ About: *${text || 'all'}*`);
            break;

        case 'send': {
            const [num, ...parts] = args;
            const target = normalizeUserJid(num);
            if (!target || !parts.length) return reply('Format: *.send 923001234567 Hello*');
            await sock.sendMessage(target, { text: parts.join(' ') });
            await reply('✅ Sent!');
            break;
        }
        case 'reply':
            if (!text) return reply('Likhein: *.reply Hello*');
            await reply(text);
            break;
        case 'forward':
            if (!contextInfo?.quotedMessage) return reply('Message ko reply karke *.forward* likhein.');
            await sock.sendMessage(from, {
                forward: {
                    key: { remoteJid: from, id: contextInfo.stanzaId, participant: contextInfo.participant },
                    message: contextInfo.quotedMessage
                }
            });
            break;
        case 'edit':
            if (!contextInfo?.quotedMessage || !text) return reply('Apne message ko reply karke *.edit New Text* likhein.');
            await sock.sendMessage(from, { text, edit: { remoteJid: from, fromMe: true, id: contextInfo.stanzaId } });
            break;
        case 'delete':
            if (!contextInfo?.quotedMessage) return reply('Message ko reply karke *.delete* likhein.');
            await sock.sendMessage(from, { delete: { remoteJid: from, fromMe: true, id: contextInfo.stanzaId } });
            break;
        case 'react':
            if (!contextInfo?.quotedMessage) return reply('Message ko reply karke *.react ❤️* likhein.');
            await sock.sendMessage(from, { react: { text: text || '❤️', key: { remoteJid: from, id: contextInfo.stanzaId } } });
            break;
        case 'pin':
            await sock.chatModify({ pin: true }, from);
            await reply('📌 Pinned!');
            break;
        case 'unpin':
            await sock.chatModify({ pin: false }, from);
            await reply('📍 Unpinned!');
            break;
        case 'star':
        case 'unstar':
            if (!contextInfo?.quotedMessage) return reply('Message ko reply karein.');
            await sock.chatModify({ star: { messages: [{ id: contextInfo.stanzaId, fromMe: false }], star: command === 'star' } }, from);
            await reply(`⭐ ${command}red!`);
            break;
        case 'chatid':
            await reply(`🆔 *Chat JID:* \`${from}\``);
            break;
        case 'chatinfo':
            await reply(`💬 *Chat Info*\n• JID: ${from}\n• Type: ${isGroup ? 'Group' : 'Private'}`);
            break;
        case 'chatlist':
            await reply(`📋 Active Device: +${sessionNum}`);
            break;
        case 'clear':
        case 'clearall':
            await sock.chatModify({ delete: true, lastMessages: [{ key: msg.key, messageTimestamp: msg.messageTimestamp }] }, from);
            break;
        case 'archive':
            await sock.chatModify({ archive: true, lastMessages: [{ key: msg.key, messageTimestamp: msg.messageTimestamp }] }, from);
            await reply('📦 Archived!');
            break;
        case 'unarchive':
            await sock.chatModify({ archive: false, lastMessages: [{ key: msg.key, messageTimestamp: msg.messageTimestamp }] }, from);
            await reply('📤 Unarchived!');
            break;
        case 'mute':
            await sock.chatModify({ mute: 8 * 60 * 60 * 1000 }, from);
            await reply('🔇 Muted for 8h!');
            break;
        case 'unmute':
            await sock.chatModify({ mute: null }, from);
            await reply('🔊 Unmuted!');
            break;
        case 'read':
        case 'markread':
            await sock.readMessages([msg.key]);
            await reply('✅ Read!');
            break;
        case 'unread':
        case 'markunread':
            await sock.chatModify({ markRead: false, lastMessages: [{ key: msg.key, messageTimestamp: msg.messageTimestamp }] }, from);
            break;
        case 'online':
            await sock.sendPresenceUpdate('available', from);
            await reply('🟢 Online!');
            break;
        case 'typing':
            await sock.sendPresenceUpdate('composing', from);
            break;
        case 'recording':
            await sock.sendPresenceUpdate('recording', from);
            break;
        case 'broadcast': {
            if (!text) return reply('Likhein: *.broadcast Salam*');
            const groups = await sock.groupFetchAllParticipating();
            const gIds = Object.keys(groups);
            for (const id of gIds) {
                await sock.sendMessage(id, { text: `📢 *BROADCAST*\n\n${text}` });
            }
            await reply(`✅ Sent to ${gIds.length} groups!`);
            break;
        }

        // Fixed Block / Unblock (works in DM directly, by reply, or by number)
        case 'block': {
            const target = normalizeUserJid(text, contextInfo?.participant) || (!isGroup ? from : null);
            if (!target) return reply('Format: *.block 923001234567* ya DM mein *.block* likhein.');
            await sock.updateBlockStatus(target, 'block');
            await reply(`🚫 *Blocked:* +${target.split('@')[0]}`);
            break;
        }
        case 'unblock': {
            const target = normalizeUserJid(text, contextInfo?.participant) || (!isGroup ? from : null);
            if (!target) return reply('Format: *.unblock 923001234567* ya DM mein *.unblock* likhein.');
            await sock.updateBlockStatus(target, 'unblock');
            await reply(`✅ *Unblocked:* +${target.split('@')[0]}`);
            break;
        }
        case 'blocklist': {
            const blocked = await sock.fetchBlocklist();
            await reply(`🚫 *Blocked (${blocked.length}):*\n` + blocked.map(b => `• +${b.split('@')[0]}`).join('\n'));
            break;
        }
        case 'contact':
        case 'contacts':
            await reply(`📇 Contact: +${config.OWNER_NUMBER}`);
            break;

        // Group & Admin Commands
        case 'groupinfo': {
            if (!isGroup) return reply('❌ Group command.');
            const meta = await sock.groupMetadata(from);
            await reply(`🛡️ *${meta.subject}*\n• Members: ${meta.participants.length}`);
            break;
        }
        case 'grouplist': {
            const groups = await sock.groupFetchAllParticipating();
            const list = Object.values(groups).map((g, i) => `${i + 1}. *${g.subject}* (${g.participants.length})`).join('\n');
            await reply(`📋 *Groups:*\n\n${list || 'None'}`);
            break;
        }
        case 'groupcreate': {
            if (!text) return reply('Likhein: *.groupcreate Name*');
            const grp = await sock.groupCreate(text, [sender]);
            await reply(`✅ Created *${text}* (${grp.id})`);
            break;
        }
        case 'groupadd':
        case 'add': {
            if (!isGroup) return reply('❌ Group command.');
            const target = normalizeUserJid(text);
            if (!target) return reply('Likhein: *.add 923001234567*');
            await sock.groupParticipantsUpdate(from, [target], 'add');
            await reply('✅ Added!');
            break;
        }
        case 'groupremove':
        case 'kick': {
            if (!isGroup) return reply('❌ Group command.');
            const target = normalizeUserJid(text, contextInfo?.participant);
            if (!target) return reply('Member ko reply karein ya number dein: *.kick 923001234567*');
            await sock.groupParticipantsUpdate(from, [target], 'remove');
            await reply('✅ Removed!');
            break;
        }
        case 'allkick': {
            if (!isGroup) return reply('❌ Group command.');
            const meta = await sock.groupMetadata(from);
            const botId = sock.user.id.split(':')[0] + '@s.whatsapp.net';
            const ownerId = config.OWNER_NUMBER + '@s.whatsapp.net';
            const targets = meta.participants.map(p => p.id).filter(id => id !== botId && id !== ownerId);
            if (!targets.length) return reply('❌ Kick karne ke liye koi member nahi mila.');
            await sock.groupParticipantsUpdate(from, targets, 'remove');
            await reply(`✅ Removed ${targets.length} member(s)!`);
            break;
        }
        case 'groupadmin':
        case 'promote': {
            if (!isGroup) return reply('❌ Group command.');
            const target = normalizeUserJid(text, contextInfo?.participant);
            if (!target) return reply('Member ko reply karein: *.promote*');
            await sock.groupParticipantsUpdate(from, [target], 'promote');
            await reply('👑 Promoted to admin!');
            break;
        }
        case 'groupdemote':
        case 'demote': {
            if (!isGroup) return reply('❌ Group command.');
            const target = normalizeUserJid(text, contextInfo?.participant);
            if (!target) return reply('Admin ko reply karein: *.demote*');
            await sock.groupParticipantsUpdate(from, [target], 'demote');
            await reply('⬇️ Demoted from admin!');
            break;
        }
        case 'groupname':
            if (isGroup && text) {
                await sock.groupUpdateSubject(from, text);
                await reply(`✅ Name updated: *${text}*`);
            }
            break;
        case 'groupdesc':
            if (isGroup && text) {
                await sock.groupUpdateDescription(from, text);
                await reply('✅ Description updated!');
            }
            break;
        case 'groupdp': {
            if (!isGroup) return;
            const dp = await getDpCached();
            if (dp) await sock.updateProfilePicture(from, dp);
            await reply('✅ Group DP updated!');
            break;
        }
        case 'grouplink':
        case 'groupinvite':
        case 'link': {
            if (!isGroup) return reply('❌ Group command.');
            const code = await sock.groupInviteCode(from);
            await reply(`🔗 https://chat.whatsapp.com/${code}`);
            break;
        }
        case 'grouprevoke':
            if (isGroup) {
                await sock.groupRevokeInvite(from);
                await reply('🔄 Link revoked!');
            }
            break;
        case 'groupleave':
            if (isGroup) await sock.groupLeave(from);
            break;
        case 'groupmute':
            if (isGroup) {
                await sock.groupSettingUpdate(from, 'announcement');
                await reply('🔒 Group muted!');
            }
            break;
        case 'groupunmute':
            if (isGroup) {
                await sock.groupSettingUpdate(from, 'not_announcement');
                await reply('🔓 Group unmuted!');
            }
            break;
        case 'groupmembers':
        case 'groupcount': {
            if (!isGroup) return;
            const meta = await sock.groupMetadata(from);
            await reply(`👥 Members: *${meta.participants.length}*`);
            break;
        }
        case 'tagall':
        case 'mention': {
            if (!isGroup) return reply('❌ Group command.');
            const meta = await sock.groupMetadata(from);
            const mentions = meta.participants.map(p => p.id);
            const tags = mentions.map(m => `@${m.split('@')[0]}`).join(' ');
            await sock.sendMessage(from, { text: `📢 *TAG ALL*\n${text ? text + '\n\n' : ''}${tags}`, mentions });
            break;
        }

        // Status & Send Tools
        case 'statusview':
            autoModes.statusview = !autoModes.statusview;
            await reply(`👁️ Status View: *${autoModes.statusview ? 'ON' : 'OFF'}*`);
            break;
        case 'statuslike':
            autoModes.statuslike = !autoModes.statuslike;
            await reply(`💚 Status Like: *${autoModes.statuslike ? 'ON' : 'OFF'}*`);
            break;
        case 'statusreply':
            autoModes.statusreply = !autoModes.statusreply;
            await reply(`💬 Status Reply: *${autoModes.statusreply ? 'ON' : 'OFF'}*`);
            break;
        case 'downloadstatus':
        case 'viewstatus': {
            if (!contextInfo?.quotedMessage) return reply('Status ko reply karke *.downloadstatus* likhein.');
            const unq = contextInfo.quotedMessage;
            const buf = await downloadMediaMessage(
                { key: { remoteJid: from, id: contextInfo.stanzaId || msg.key.id, participant: contextInfo.participant }, message: unq },
                'buffer',
                {},
                { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
            );
            if (unq?.imageMessage) await sock.sendMessage(from, { image: buf, caption: '✅ Status Downloaded' });
            else if (unq?.videoMessage) await sock.sendMessage(from, { video: buf, caption: '✅ Status Downloaded' });
            break;
        }
        case 'sendimage': {
            const dp = await getDpCached();
            if (dp) await sock.sendMessage(from, { image: dp, caption: text || config.BOT_NAME });
            break;
        }
        case 'sendvideo':
            if (text) await sock.sendMessage(from, { video: { url: text }, caption: config.BOT_NAME });
            else await reply('URL dein: *.sendvideo https://...*');
            break;
        case 'sendaudio':
            if (text) await sock.sendMessage(from, { audio: { url: text }, mimetype: 'audio/mp4' });
            else await reply('URL dein: *.sendaudio https://...*');
            break;
        case 'senddocument':
            if (text) await sock.sendMessage(from, { document: { url: text }, fileName: 'PROXZAMIN-MD-BOT.pdf', mimetype: 'application/pdf' });
            else await reply('URL dein: *.senddocument https://...*');
            break;
        case 'sendlocation':
            await sock.sendMessage(from, { location: { degreesLatitude: 31.4504, degreesLongitude: 73.1350 } });
            break;
        case 'sendcontact': {
            const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:${config.BOT_NAME}\nTEL;type=CELL;waid=${config.OWNER_NUMBER}:+${config.OWNER_NUMBER}\nEND:VCARD`;
            await sock.sendMessage(from, { contacts: { displayName: config.BOT_NAME, contacts: [{ vcard }] } });
            break;
        }
        case 'sendpoll': {
            const [q, ...opts] = text.split('|');
            if (!q || opts.length < 2) return reply('Format: *.sendpoll Question? | Opt 1 | Opt 2*');
            await sock.sendMessage(from, { poll: { name: q.trim(), values: opts.map(o => o.trim()), selectableCount: 1 } });
            break;
        }
    }
}

app.get('/api/pair', async (req, res) => {
    const number = (req.query.number || '').replace(/[^0-9]/g, '');
    if (!number || number.length < 10) {
        return res.status(400).json({ error: 'Invalid phone number' });
    }
    try {
        const { pairingCode } = await startSession(number, true);
        if (pairingCode) {
            return res.json({ success: true, number, code: pairingCode });
        }
        return res.status(500).json({ error: 'Failed to generate pairing code' });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

app.get('/api/sessions', (req, res) => {
    const list = [];
    for (const [number, status] of sessionStatus.entries()) {
        list.push({ number, status });
    }
    res.json(list);
});

app.get('/api/logout', async (req, res) => {
    const number = (req.query.number || '').replace(/[^0-9]/g, '');
    const sock = activeSockets.get(number);
    if (sock) {
        await sock.logout().catch(() => {});
        activeSockets.delete(number);
        sessionStatus.delete(number);
    }
    fs.removeSync(path.join(SESSIONS_DIR, number));
    res.json({ success: true });
});

app.listen(config.PORT, "0.0.0.0", async () => {
    console.log(`🚀 ${config.BOT_NAME} v13 running on port ${config.PORT}`);
    const saved = fs.readdirSync(SESSIONS_DIR);
    for (const folder of saved) {
        if (fs.existsSync(path.join(SESSIONS_DIR, folder, 'creds.json'))) {
            startSession(folder, false);
        }
    }
});
