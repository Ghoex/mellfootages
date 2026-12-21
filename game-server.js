// game-server.js — новогодняя карта: позиции игроков, чат с цензурой, скины за очки, муты
const path = require('path');
const fs = require('fs');
const multer = require('multer');

const WORLD_W = 2000;           // размер мира (совпадает с game.html)
const WORLD_H = 1200;
const PRESENCE_TTL_MS = 8000;   // нет запросов дольше — игрок считается ушедшим
const BUBBLE_MS = 6000;         // сколько висит комментарий над головой
const MOVE_MIN_GAP_MS = 60;     // защита от спама координатами
const CHAT_MIN_GAP_MS = 1200;   // одно сообщение в 1.2 сек
const INFO_TTL_MS = 5000;       // как часто перечитывать роль и бан из БД
const DEFAULT_SKIN = 'player_1';

// Скины. Файлы должны лежать в public/assets/<id>.png
// Названия и цены меняйте здесь.
const SKINS = [
    { id: 'player_1', name: '0_0', price: 0 },
    { id: 'player_2', name: 'чекушка', price: 25 },
    { id: 'player_3', name: 'удивленнось', price: 50 },
    { id: 'player_4', name: 'мытя', price: 80 },
    { id: 'player_5', name: 'Артур', price: 120 },
];
const SKIN_BY_ID = new Map(SKINS.map(s => [s.id, s]));

// ============================================================
// МАГАЗИН ПРЕДМЕТОВ: шапки, бананы, радио. PvP и бананы.
// ============================================================
const HATS = [{ id: 'hat_1', name: 'Новогодняя шапка', price: 30, kind: 'hat', stackable: false, emoji: '🎩' }];
const ITEMS = [
    { id: 'banana', name: 'Банан', price: 15, kind: 'item', stackable: true, emoji: '🍌' },
    { id: 'radio', name: 'Радио', price: 70, kind: 'item', stackable: false, emoji: '📻' },
];
const ITEM_BY_ID = new Map([...HATS, ...ITEMS].map(i => [i.id, i]));

// ============================================================
// ============================================================
// Сцена концерта и кресла перед ней (на обычной карте). Должно совпадать с game.html.
const STAGE = { x: 870, y: 300, w: 260, h: 100 };
// Видео-эмоции: любые .mp4 / .webm из public/assets
const EMOTE_DIR = path.join(__dirname, 'public', 'assets');
const EMOTE_EXTS = ['.mp4', '.webm'];
function listEmotes() {
    try {
        return fs.readdirSync(EMOTE_DIR)
            .filter(f => EMOTE_EXTS.includes(path.extname(f).toLowerCase()))
            .sort()
            .map(f => ({ file: f, name: path.basename(f, path.extname(f)) }));
    } catch { return []; }
}
const SEATS = [];
for (const y of [484, 542, 600]) for (let i = 0; i < 8; i++) SEATS.push({ x: 836 + i * 48, y });   // 3 ряда по 8 кресел
const THROW_RANGE = 320;          // на каком расстоянии долетает банан
const THROW_COOLDOWN_MS = 1000;
const KNOCK_DIST = 160;           // на сколько откидывает при попадании в PvP
let knockSeq = 0, throwSeq = 0;
let throws = [];                  // недавние броски (для анимации у всех)
const lastThrowAt = new Map();
const HIT_RADIUS = 50;                  // радиус попадания вокруг точки приземления
const SOUNDS_DIR = path.join(__dirname, 'sounds');
const KNOCK_DELAY_MS = 450;
// Снежки: лепятся кликом по снегу рядом, кидаются как бананы
const SNOW_PICK_RANGE = 150;        // с какого расстояния можно слепить снежок
const SNOW_MAX = 5;                 // сколько снежков можно держать
const SNOW_THROW_COOLDOWN = 700;
const SNOW_KNOCK = 60;              // на сколько сбивает попадание снежком
const lastSnowPickAt = new Map();
const lastSnowThrowAt = new Map();
let snowHitSeq = 0;
const SNOW_MARK_LIFE = 20000;      // след от снежка на земле исчезает через 20 сек
const snowMarks = [];       // откидывание наступает, когда банан долетел

async function getPrefs(db, uid) {
    const r = await db.get('SELECT hat, pvp FROM game_user_prefs WHERE user_id = ?', [uid]);
    return { hat: r?.hat || null, pvp: !!r?.pvp };
}
async function getItemQty(db, uid) {
    const rows = await db.all('SELECT item_id, qty FROM game_user_items WHERE user_id = ?', [uid]);
    return Object.fromEntries(rows.map(r => [r.item_id, r.qty]));
}

// ============================================================
// СЛИВЫ: спавн на карте, сбор, награда за каждые 5 штук
// ============================================================
const PLUM_COUNT = 12;                 // сколько слив одновременно на карте
const PLUM_RESPAWN_MS = [4000, 9000];  // через сколько появится новая после сбора
const PLUM_PICK_RANGE = 70;            // на каком расстоянии можно подобрать
const PLUM_SET_SIZE = 5;               // сколько собрать для награды
const PLUM_REWARD_MIN = 1;
const PLUM_REWARD_MAX = 5;
const plums = new Map();
let plumSeq = 0;
const RADIO_DIR = path.join(__dirname, 'public', 'assets', 'radio');
// Загруженная артистами музыка: временно лежит в public/assets/tracks и удаляется после того, как доиграла
const TRACKS_DIR = path.join(__dirname, 'public', 'assets', 'tracks');
const uploadedTracks = new Map();      // имя файла -> { expiresAt, duration (сек), played }
const TRACK_UNUSED_TTL_MS = 30 * 60 * 1000;   // не включили за 30 мин — удаляем
const TRACK_MAX_MS = 15 * 60 * 1000;          // если длительность не пришла — считаем, что трек не длиннее 15 мин
// Найти файл трека: сначала временные загрузки, потом папка sounds
function findTrack(file) {
    if (!file || file !== path.basename(file)) return null;
    if (uploadedTracks.has(file)) {
        const fp = path.join(TRACKS_DIR, file);
        if (fs.existsSync(fp)) return fp;
    }
    const sp = path.join(SOUNDS_DIR, file);
    if (fs.existsSync(sp)) return sp;
    return null;
}
// Раз в пару секунд: кому радио закончило играть — выключаем; файлы, которые никто не слушает, — удаляем
function sweepTracks() {
    const t = now();
    for (const [file, e] of uploadedTracks) {
        for (const p of presence.values()) {
            if (!p.radio || p.radio.file !== file) continue;
            const len = e.duration > 0 ? e.duration * 1000 : TRACK_MAX_MS;
            if (t >= p.radio.startedAt + len) p.radio = null;
        }
        const inUse = [...presence.values()].some(p => p.radio && p.radio.file === file);
        if (inUse) continue;
        if ((e.played) || t > e.expiresAt) {
            uploadedTracks.delete(file);
            fs.unlink(path.join(TRACKS_DIR, file), () => {});
        }
    }
}
setInterval(sweepTracks, 2000).unref();
const RADIO_EXTS = ['.mp3', '.ogg', '.wav', '.m4a', '.flac', '.aac'];

function spawnPlum() {
    const id = ++plumSeq;
    const plum = { id, x: 80 + Math.random() * (WORLD_W - 160), y: 80 + Math.random() * (WORLD_H - 160) };
    plums.set(id, plum);
    return plum;
}
function scheduleRespawn() {
    const delay = PLUM_RESPAWN_MS[0] + Math.random() * (PLUM_RESPAWN_MS[1] - PLUM_RESPAWN_MS[0]);
    setTimeout(spawnPlum, delay).unref();
}

const ROLE_LABELS = {
    admin: 'Администратор',
    senior_moderator: 'Старший модератор',
    moderator: 'Модератор',
    junior_moderator: 'Младший модератор',
    user: 'Игрок',
};
const STAFF_ROLES = ['admin', 'moderator', 'junior_moderator', 'senior_moderator'];
// Кого можно мутить по ролям: младший модератор мутит только обычных игроков
const ROLES_CAN_MUTE_STAFF = ['admin', 'senior_moderator', 'moderator'];

// ============================================================
// ЦЕНЗУРА
// Слово ищется по корню с начала слова: «хуй» поймает «хуйня», «хуёвый» и т.д.
// Список дополняйте под свою аудиторию.
// ============================================================
const BAD_ROOTS = [
    'хуй', 'хуе', 'хуя', 'пизд', 'ебан', 'ебат', 'ебл', 'ёб',
    'блядь', 'блять', 'бляд', 'сука', 'мудак', 'гандон',
    'fuck', 'shit', 'bitch',
];
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BAD_REGEX = new RegExp(
    '(?<![\\p{L}])(' + BAD_ROOTS.map(escapeRe).join('|') + ')\\p{L}*',
    'giu'
);
function censor(text) {
    return text.replace(BAD_REGEX, m => '*'.repeat(m.length));
}

// ============================================================
// СОСТОЯНИЕ В ПАМЯТИ (один процесс сервера)
// ============================================================
const presence = new Map();   // userId -> состояние игрока на карте
const lastChatAt = new Map(); // userId -> время последнего сообщения
const lastMoveAt = new Map(); // userId -> время последнего хода

const now = () => Date.now();
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const labelFor = user => ROLE_LABELS[String(user.role || 'user')] || 'Игрок';
const isBannedRow = u => !!u.is_banned && (!u.banned_until || new Date(u.banned_until) > new Date());

// Артисты: админы, модераторы и игроки с галочкой — могут загружать музыку и играть на сцене
const canPerform = u => !!u && !isBannedRow(u) &&
    (STAFF_ROLES.includes(String(u.role || '').toLowerCase()) || !!u.is_verified);

function prune() {
    const t = now();
    for (const [id, p] of presence) {
        if (t - p.lastSeen > PRESENCE_TTL_MS) presence.delete(id);
    }
}

async function loadUser(db, userId) {
    return db.get(
        'SELECT id, username, role, is_verified, is_banned, ban_reason, banned_until FROM users WHERE id = ?',
        [userId]
    );
}

async function getOwnedSkins(db, userId) {
    const rows = await db.all('SELECT skin_id FROM game_user_skins WHERE user_id = ?', [userId]);
    return new Set([DEFAULT_SKIN, ...rows.map(r => r.skin_id)]);
}

async function getSelectedSkin(db, userId) {
    const row = await db.get('SELECT selected_skin FROM game_user_state WHERE user_id = ?', [userId]);
    return row?.selected_skin || DEFAULT_SKIN;
}

async function getActiveMute(db, userId) {
    const m = await db.get('SELECT until, reason FROM game_mutes WHERE user_id = ?', [userId]);
    if (!m) return null;
    if (new Date(m.until) <= new Date()) {
        await db.run('DELETE FROM game_mutes WHERE user_id = ?', [userId]);
        return null;
    }
    return m;
}

// Обновляет (или создаёт) запись игрока на карте.
// Роль и бан перечитываются из БД не чаще INFO_TTL_MS.
async function touchPresence(db, userId, patch = {}) {
    const t = now();
    let p = presence.get(userId);
    if (!p || t - p.infoAt > INFO_TTL_MS) {
        const u = await loadUser(db, userId);
        if (!u || isBannedRow(u)) {
            presence.delete(userId);
            return null;
        }
        const base = p || { x: WORLD_W / 2, y: WORLD_H / 2, dir: 1, moving: false, bubble: null };
        p = {
            ...base,
            id: u.id,
            username: u.username,
            role: u.role,
            is_verified: !!u.is_verified,
            label: labelFor(u),
            skin: await getSelectedSkin(db, u.id),
            ...(await getPrefs(db, u.id)),
            infoAt: t,
        };
    }
    Object.assign(p, patch, { lastSeen: t });
    presence.set(userId, p);
    return p;
}

function publicPlayer(p, t) {
    return {
        id: p.id,
        username: p.username,
        role: p.role,
        label: p.label,
        is_verified: p.is_verified,
        skin: p.skin,
        x: p.x,
        y: p.y,
        dir: p.dir,
        moving: p.moving,
        seat: p.seat ?? null,
        emote: p.emote || null,
        snowHit: p.snowHit || null,
        hat: p.hat || null,
        pvp: !!p.pvp,
        radio: p.radio ? { file: p.radio.file, startedAt: p.radio.startedAt } : null,
        knock: p.knock && t >= p.knock.at && p.knock.until > t ? { id: p.knock.id, dx: p.knock.dx, dy: p.knock.dy } : null,
        bubble: p.bubble && p.bubble.until > t
            ? { text: p.bubble.text, left: p.bubble.until - t }
            : null,
    };
}

// ============================================================
// ИНИЦИАЛИЗАЦИЯ ТАБЛИЦ
// ============================================================
async function initGame(db) {
    await db.exec(`
        CREATE TABLE IF NOT EXISTS game_skins (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            price INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS game_user_skins (
            user_id INTEGER NOT NULL,
            skin_id TEXT NOT NULL,
            bought_at TEXT NOT NULL,
            PRIMARY KEY (user_id, skin_id)
        );
        CREATE TABLE IF NOT EXISTS game_user_state (
            user_id INTEGER PRIMARY KEY,
            selected_skin TEXT NOT NULL DEFAULT 'player_1'
        );
        CREATE TABLE IF NOT EXISTS game_chat (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            username TEXT NOT NULL,
            text TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS game_mutes (
            user_id INTEGER PRIMARY KEY,
            until TEXT NOT NULL,
            reason TEXT,
            muted_by INTEGER,
            created_at TEXT NOT NULL
        );
    `);

    // Каталог скинов синхронизируется с SKINS при каждом запуске
    for (const s of SKINS) {
        await db.run(
            `INSERT INTO game_skins (id, name, price) VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, price = excluded.price`,
            [s.id, s.name, s.price]
        );
    }

    await db.exec(`
        CREATE TABLE IF NOT EXISTS game_plum_progress (
            user_id INTEGER PRIMARY KEY,
            collected INTEGER NOT NULL DEFAULT 0
        );
    `);
    await db.exec(`
        CREATE TABLE IF NOT EXISTS game_user_items (
            user_id INTEGER NOT NULL,
            item_id TEXT NOT NULL,
            qty INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (user_id, item_id)
        );
        CREATE TABLE IF NOT EXISTS game_user_prefs (
            user_id INTEGER PRIMARY KEY,
            hat TEXT,
            pvp INTEGER NOT NULL DEFAULT 0
        );
    `);
    await db.exec(`
        CREATE TABLE IF NOT EXISTS game_code_uses (
            code TEXT NOT NULL,
            user_id INTEGER NOT NULL,
            used_at TEXT NOT NULL,
            PRIMARY KEY (code, user_id)
        );
    `);
    for (let i = 0; i < PLUM_COUNT; i++) spawnPlum();

    setInterval(prune, 4000).unref();
}

// ============================================================
// РОУТЫ
// ============================================================
function mountGame(app, { getDb, requireModerator }) {
    // Временные треки с прошлого запуска больше не нужны
    try {
        fs.mkdirSync(TRACKS_DIR, { recursive: true });
        for (const f of fs.readdirSync(TRACKS_DIR)) fs.unlink(path.join(TRACKS_DIR, f), () => {});
    } catch (e) { console.error('[game] не удалось подготовить tracks:', e.message); }

    // Обёртка: любая ошибка → JSON 500, а не зависший запрос
    const safe = fn => async (req, res) => {
        try {
            await fn(req, res);
        } catch (e) {
            console.error('[game]', e);
            if (!res.headersSent) res.status(500).json({ error: 'Ошибка сервера' });
        }
    };

    // Возвращает id вошедшего пользователя или отвечает 401
    const uidOf = (req, res) => {
        const id = req.session?.user?.id;
        if (!id) {
            res.status(401).json({ error: 'Нужно войти' });
            return null;
        }
        return id;
    };

    const MAP = { width: WORLD_W, height: WORLD_H };

    app.get('/game', (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'game.html'));
    });

    // Данные текущего пользователя (гость тоже получает карту и каталог)
    app.get('/api/game/me', safe(async (req, res) => {
        const uid = req.session?.user?.id;
        if (!uid) return res.json({ loggedIn: false, map: MAP });
        const db = getDb();
        const u = await loadUser(db, uid);
        if (!u) return res.status(401).json({ error: 'Пользователь не найден' });
        const pts = await db.get('SELECT points FROM user_points WHERE user_id = ?', [uid]);
        const mute = await getActiveMute(db, uid);
        res.json({
            loggedIn: true,
            map: MAP,
            user: {
                id: u.id,
                username: u.username,
                role: u.role,
                label: labelFor(u),
                is_verified: !!u.is_verified,
                banned: isBannedRow(u),
            },
            points: pts?.points || 0,
            skin: await getSelectedSkin(db, uid),
            muted: mute ? { until: mute.until, reason: mute.reason } : null,
            seat: presence.get(uid)?.seat ?? null,
            canPerform: canPerform(u),
            plums: (await db.get('SELECT collected FROM game_plum_progress WHERE user_id = ?', [uid]))?.collected || 0,
            ...(await getPrefs(db, uid)),
            items: { ...(await getItemQty(db, uid)), snowball: presence.get(uid)?.snowballs || 0 },
        });
    }));

    // Каталог скинов с отметками «куплен» и «надет»
    app.get('/api/game/skins', safe(async (req, res) => {
        const uid = req.session?.user?.id || null;
        const db = getDb();
        const owned = uid ? await getOwnedSkins(db, uid) : new Set([DEFAULT_SKIN]);
        const selected = uid ? await getSelectedSkin(db, uid) : DEFAULT_SKIN;
        const pts = uid ? (await db.get('SELECT points FROM user_points WHERE user_id = ?', [uid]))?.points || 0 : 0;
        res.json({
            points: pts,
            selected,
            items: SKINS.map(s => ({
                id: s.id,
                name: s.name,
                price: s.price,
                owned: owned.has(s.id),
                selected: s.id === selected,
            })),
        });
    }));

    // Покупка скина за очки (те же user_points, что у смайлов)
    app.post('/api/game/skins/:id/buy', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const skin = SKIN_BY_ID.get(req.params.id);
        if (!skin) return res.status(404).json({ error: 'Скин не найден' });

        const db = getDb();
        const u = await loadUser(db, uid);
        if (!u || isBannedRow(u)) return res.status(403).json({ error: 'Аккаунт заблокирован' });

        const owned = await getOwnedSkins(db, uid);
        if (owned.has(skin.id)) return res.status(409).json({ error: 'Этот скин уже куплен' });

        const have = (await db.get('SELECT points FROM user_points WHERE user_id = ?', [uid]))?.points || 0;
        if (have < skin.price) {
            return res.status(402).json({ error: `Не хватает очков: нужно ${skin.price}, у вас ${have}` });
        }

        await db.exec('BEGIN');
        try {
            await db.run('UPDATE user_points SET points = points - ? WHERE user_id = ?', [skin.price, uid]);
            await db.run(
                'INSERT INTO game_user_skins (user_id, skin_id, bought_at) VALUES (?, ?, ?)',
                [uid, skin.id, new Date().toISOString()]
            );
            await db.exec('COMMIT');
        } catch (e) {
            await db.exec('ROLLBACK').catch(() => {});
            throw e;
        }
        res.json({ success: true, points: have - skin.price });
    }));

    // Надеть купленный скин
    app.post('/api/game/skins/:id/select', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const skin = SKIN_BY_ID.get(req.params.id);
        if (!skin) return res.status(404).json({ error: 'Скин не найден' });

        const db = getDb();
        const owned = await getOwnedSkins(db, uid);
        if (!owned.has(skin.id)) return res.status(403).json({ error: 'Сначала купите скин' });

        await db.run(
            `INSERT INTO game_user_state (user_id, selected_skin) VALUES (?, ?)
             ON CONFLICT(user_id) DO UPDATE SET selected_skin = excluded.selected_skin`,
            [uid, skin.id]
        );
        const p = presence.get(uid);
        if (p) p.skin = skin.id;
        res.json({ success: true, selected: skin.id });
    }));

    // Позиция игрока. Клиент шлёт её ~12 раз в секунду.
    app.post('/api/game/move', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;

        const t = now();
        if (t - (lastMoveAt.get(uid) || 0) < MOVE_MIN_GAP_MS) {
            return res.json({ ok: true, throttled: true });
        }
        lastMoveAt.set(uid, t);

        const x = Number(req.body.x);
        const y = Number(req.body.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
            return res.status(400).json({ error: 'Некорректные координаты' });
        }
        // Сидящий игрок не двигается от heartbeat; когда пошёл — встаёт с кресла
        const cur = presence.get(uid);
        if (cur && cur.emote && req.body.moving) cur.emote = null;   // пошёл — эмоция закончилась
        if (cur && cur.seat != null) {
            if (!req.body.moving) return res.json({ ok: true, seated: true });
            cur.seat = null;
        }
        const p = await touchPresence(getDb(), uid, {
            x: clamp(x, 0, WORLD_W),
            y: clamp(y, 0, WORLD_H),
            dir: Number(req.body.dir) < 0 ? -1 : 1,
            moving: !!req.body.moving,
        });
        if (!p) return res.status(403).json({ error: 'Аккаунт заблокирован' });
        res.json({ ok: true });
    }));

    // Все игроки на карте. Доступно и гостям (смотреть можно без входа).
    app.get('/api/game/state', (req, res) => {
        const t = now();
        const players = [...presence.values()]
            .filter(p => t - p.lastSeen < PRESENCE_TTL_MS)
            .map(p => publicPlayer(p, t));
        throws = throws.filter(th => th.until > t);
        while (snowMarks.length && t - snowMarks[0].at > SNOW_MARK_LIFE) snowMarks.shift();
        res.json({ t, players, plums: [...plums.values()], throws, snowMarks });
    });

    // Сообщения чата. ?after=ID — только новее; без него — последние 50.
    app.get('/api/game/chat', safe(async (req, res) => {
        const db = getDb();
        const after = Math.max(0, Number(req.query.after) || 0);
        const sql = `SELECT c.id, c.user_id, c.username, c.text, c.created_at, u.role
                     FROM game_chat c LEFT JOIN users u ON u.id = c.user_id`;
        const rows = after
            ? await db.all(`${sql} WHERE c.id > ? ORDER BY c.id ASC LIMIT 100`, [after])
            : (await db.all(`${sql} ORDER BY c.id DESC LIMIT 50`)).reverse();
        res.json(rows.map(r => ({
            id: r.id,
            user_id: r.user_id,
            username: r.username,
            role: r.role,
            label: ROLE_LABELS[r.role] || 'Игрок',
            text: r.text,
            created_at: r.created_at,
        })));
    }));

    // Отправка сообщения: цензура, мут, антиспам. Текст также появляется над головой.
    app.post('/api/game/chat', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const db = getDb();

        const u = await loadUser(db, uid);
        if (!u || isBannedRow(u)) return res.status(403).json({ error: 'Аккаунт заблокирован' });

        const mute = await getActiveMute(db, uid);
        if (mute) {
            const until = new Date(mute.until).toLocaleString('ru-RU');
            return res.status(403).json({
                error: `Вы в муте до ${until}` + (mute.reason ? `. Причина: ${mute.reason}` : ''),
                until: mute.until,
            });
        }

        const t = now();
        if (t - (lastChatAt.get(uid) || 0) < CHAT_MIN_GAP_MS) {
            return res.status(429).json({ error: 'Не так быстро' });
        }

        let text = String(req.body.text || '')
            .replace(/[<>]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 120);
        if (!text) return res.status(400).json({ error: 'Пустое сообщение' });
        text = censor(text);

        lastChatAt.set(uid, t);
        const createdAt = new Date(t).toISOString();
        const r = await db.run(
            'INSERT INTO game_chat (user_id, username, text, created_at) VALUES (?, ?, ?, ?)',
            [uid, u.username, text, createdAt]
        );
        await touchPresence(db, uid, { bubble: { text, until: t + BUBBLE_MS } });

        res.json({
            success: true,
            message: {
                id: r.lastID,
                user_id: uid,
                username: u.username,
                role: u.role,
                label: labelFor(u),
                text,
                created_at: createdAt,
            },
        });
    }));

    // Сбор сливы. Сервер сам проверяет расстояние и выдаёт награду.
    app.post('/api/game/plums/:id/pick', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const db = getDb();
        const u = await loadUser(db, uid);
        if (!u || isBannedRow(u)) return res.status(403).json({ error: 'Аккаунт заблокирован' });

        // Проверка и удаление без await между ними — две заявки не заберут одну сливу
        const plum = plums.get(Number(req.params.id));
        if (!plum) return res.status(409).json({ error: 'Слива уже собрана' });
        const pos = presence.get(uid);
        if (!pos || Math.hypot(pos.x - plum.x, pos.y - plum.y) > PLUM_PICK_RANGE) {
            return res.status(400).json({ error: 'Слишком далеко' });
        }
        plums.delete(plum.id);
        scheduleRespawn();

        await db.run(
            `INSERT INTO game_plum_progress (user_id, collected) VALUES (?, 1)
             ON CONFLICT(user_id) DO UPDATE SET collected = collected + 1`,
            [uid]
        );
        let collected = (await db.get('SELECT collected FROM game_plum_progress WHERE user_id = ?', [uid])).collected;
        let reward = 0;
        if (collected >= PLUM_SET_SIZE) {
            reward = PLUM_REWARD_MIN + Math.floor(Math.random() * (PLUM_REWARD_MAX - PLUM_REWARD_MIN + 1));
            await db.run('UPDATE game_plum_progress SET collected = 0 WHERE user_id = ?', [uid]);
            await db.run(
                'INSERT INTO user_points (user_id, points) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET points = points + ?',
                [uid, reward, reward]
            );
            collected = 0;
        }
        const points = (await db.get('SELECT points FROM user_points WHERE user_id = ?', [uid]))?.points || 0;
        res.json({ success: true, collected, set_size: PLUM_SET_SIZE, reward, points });
    }));

    // Список треков для личного радио: папка sounds + свежие загрузки артистов
    app.get('/api/game/tracks', (req, res) => {
        const tracks = [];
        try {
            for (const f of fs.readdirSync(SOUNDS_DIR)) {
                if (RADIO_EXTS.includes(path.extname(f).toLowerCase())) tracks.push({ filename: f, name: path.basename(f, path.extname(f)) });
            }
        } catch { /* папки нет */ }
        for (const f of uploadedTracks.keys()) {
            if (fs.existsSync(path.join(TRACKS_DIR, f))) tracks.push({ filename: f, name: path.basename(f, path.extname(f)).replace(/^\d+-/, '') });
        }
        res.json({ tracks });
    });

    // Отдача аудио для радио и концерта (и загруженных, и из sounds)
    app.get('/api/game/audio/:file', (req, res) => {
        const fp = findTrack(path.basename(req.params.file));
        if (!fp) return res.status(404).end();
        res.sendFile(fp);
    });

    // Клиент сообщает длительность трека — по ней сервер поймёт, когда он доиграл
    app.post('/api/game/track/duration', (req, res) => {
        const file = path.basename(String(req.body.file || ''));
        const d = Number(req.body.duration);
        const e = uploadedTracks.get(file);
        if (!e || !Number.isFinite(d) || d <= 0) return res.json({ success: false });
        e.duration = Math.min(d, TRACK_MAX_MS / 1000);
        res.json({ success: true });
    });

    // Список треков из public/assets/radio
    app.get('/api/game/radio', (req, res) => {
        let tracks = [];
        try {
            tracks = fs.readdirSync(RADIO_DIR)
                .filter(f => RADIO_EXTS.includes(path.extname(f).toLowerCase()))
                .sort();
        } catch { /* папки нет — музыки не будет */ }
        res.json({ tracks });
    });

    // Активация промокода (таблица secret_codes из админки). Очки — в user_points.
    app.post('/api/game/code', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const db = getDb();
        const u = await loadUser(db, uid);
        if (!u || isBannedRow(u)) return res.status(403).json({ error: 'Аккаунт заблокирован' });

        const code = String(req.body.code || '').trim().toUpperCase().slice(0, 64);
        if (!code) return res.status(400).json({ error: 'Введите код' });
        const row = await db.get('SELECT code, points, max_uses, uses, active FROM secret_codes WHERE code = ?', [code]);
        if (!row || !row.active) return res.status(404).json({ error: 'Код не найден или не активен' });
        if (row.max_uses != null && row.uses >= row.max_uses) {
            return res.status(410).json({ error: 'Лимит активаций этого кода исчерпан' });
        }
        const used = await db.get('SELECT 1 AS x FROM game_code_uses WHERE code = ? AND user_id = ?', [code, uid]);
        if (used) return res.status(409).json({ error: 'Вы уже активировали этот код' });

        await db.run('INSERT INTO game_code_uses (code, user_id, used_at) VALUES (?, ?, ?)', [code, uid, new Date().toISOString()]);
        await db.run('UPDATE secret_codes SET uses = uses + 1 WHERE code = ?', [code]);
        await db.run(
            'INSERT INTO user_points (user_id, points) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET points = points + ?',
            [uid, row.points, row.points]
        );
        const total = (await db.get('SELECT points FROM user_points WHERE user_id = ?', [uid]))?.points || 0;
        res.json({ success: true, points: row.points, total });
    }));

    // Эмоции: видео из public/assets (dance1.mp4 и т.д.) показываются вместо скина
    app.get('/api/game/emotes', (req, res) => res.json({ emotes: listEmotes() }));
    app.post('/api/game/emote', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const p = presence.get(uid);
        if (!p) return res.status(400).json({ error: 'Сначала выйдите на карту' });
        if (req.body.file == null) { p.emote = null; return res.json({ success: true, emote: null }); }
        const file = path.basename(String(req.body.file));
        if (!listEmotes().some(e => e.file === file)) return res.status(404).json({ error: 'Эмоция не найдена' });
        p.emote = file;
        res.json({ success: true, emote: file });
    }));

    // Загрузка музыки для концертов: только артисты (админы, модераторы, с галочкой)
    const trackStorage = multer.diskStorage({
        destination: (req, file, cb) => { fs.mkdirSync(TRACKS_DIR, { recursive: true }); cb(null, TRACKS_DIR); },
        filename: (req, file, cb) => {
            // multer читает имя как latin1 — возвращаем нормальный UTF-8 (кириллица)
            const orig = Buffer.from(file.originalname, 'latin1').toString('utf8');
            const ext = path.extname(orig).toLowerCase();
            const base = path.basename(orig, ext).replace(/[^\p{L}\p{N}_ -]/gu, '').trim().slice(0, 60) || 'track';
            cb(null, `${Date.now()}-${base}${ext}`);
        },
    });
    const trackUpload = multer({
        storage: trackStorage,
        limits: { fileSize: 20 * 1024 * 1024 },
        fileFilter: (req, file, cb) => cb(null, RADIO_EXTS.includes(path.extname(Buffer.from(file.originalname, 'latin1').toString('utf8')).toLowerCase())),
    }).single('track');
    const requirePerformer = async (req, res, next) => {
        try {
            const uid = req.session?.user?.id;
            if (!uid) return res.status(401).json({ error: 'Нужно войти' });
            const u = await loadUser(getDb(), uid);
            if (!canPerform(u)) return res.status(403).json({ error: 'Загружать музыку могут админы, модераторы и артисты (с галочкой)' });
            next();
        } catch (e) {
            console.error('[game]', e);
            res.status(500).json({ error: 'Ошибка сервера' });
        }
    };
    app.post('/api/game/track', requirePerformer, (req, res) => {
        trackUpload(req, res, (err) => {
            if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Файл больше 20 МБ' : 'Не загрузилось: ' + err.message });
            if (!req.file) return res.status(400).json({ error: 'Выберите аудиофайл (mp3, ogg, wav, m4a, flac, aac)' });
            uploadedTracks.set(req.file.filename, { expiresAt: now() + TRACK_UNUSED_TTL_MS, duration: 0, played: false });
            res.json({ success: true, filename: req.file.filename, name: path.basename(req.file.filename, path.extname(req.file.filename)) });
        });
    });

    // Слепить снежок: клик по снегу рядом с персонажем
    app.post('/api/game/snow/pick', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const p = presence.get(uid);
        if (!p) return res.status(400).json({ error: 'Сначала выйдите на карту' });
        const t = now();
        if (t - (lastSnowPickAt.get(uid) || 0) < 600) return res.status(429).json({ error: 'Не так быстро' });
        const x = Number(req.body.x), y = Number(req.body.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return res.status(400).json({ error: 'Некорректная точка' });
        if (Math.hypot(p.x - x, p.y - y) > SNOW_PICK_RANGE) return res.status(400).json({ error: 'Снег слишком далеко' });
        if ((p.snowballs || 0) >= SNOW_MAX) return res.status(409).json({ error: 'Руки полные — сначала бросьте снежок' });
        lastSnowPickAt.set(uid, t);
        p.snowballs = (p.snowballs || 0) + 1;
        res.json({ success: true, snowballs: p.snowballs });
    }));

    // Бросить снежок в точку. Попадание в игрока рядом с точкой — небольшой толчок и брызги.
    app.post('/api/game/snow/throw', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const thrower = presence.get(uid);
        if (!thrower) return res.status(400).json({ error: 'Сначала выйдите на карту' });
        const t = now();
        if (t - (lastSnowThrowAt.get(uid) || 0) < SNOW_THROW_COOLDOWN) return res.status(429).json({ error: 'Подождите' });
        if ((thrower.snowballs || 0) < 1) return res.status(400).json({ error: 'Нет снежков — слепите из снега рядом' });
        const tx = Number(req.body.x), ty = Number(req.body.y);
        if (!Number.isFinite(tx) || !Number.isFinite(ty)) return res.status(400).json({ error: 'Некорректная точка' });

        lastSnowThrowAt.set(uid, t);
        thrower.snowballs -= 1;
        const dx = tx - thrower.x, dy = ty - thrower.y;
        const dist = Math.hypot(dx, dy) || 1;
        const k = Math.min(1, THROW_RANGE / dist);
        const landX = clamp(thrower.x + dx * k, 0, WORLD_W);
        const landY = clamp(thrower.y + dy * k, 0, WORLD_H);
        const throwId = ++throwSeq;
        throws.push({ id: throwId, kind: 'snow', fromX: thrower.x, fromY: thrower.y, toX: landX, toY: landY, until: t + 900 });

        let target = null, best = HIT_RADIUS;
        for (const p of presence.values()) {
            if (p.id === uid || t - p.lastSeen > PRESENCE_TTL_MS) continue;
            const d = Math.hypot(p.x - landX, p.y - landY);
            if (d < best) { best = d; target = p; }
        }
        let hit = null;
        if (target) {
            target.snowHit = { id: ++snowHitSeq, at: t };
            const vx = target.x - thrower.x, vy = target.y - thrower.y;
            const d2 = Math.hypot(vx, vy) || 1;
            target.knock = { id: ++knockSeq, dx: vx / d2 * SNOW_KNOCK, dy: vy / d2 * SNOW_KNOCK, at: t + KNOCK_DELAY_MS, until: t + KNOCK_DELAY_MS + 500 };
            hit = { username: target.username };
            snowMarks.push({ id: ++snowHitSeq, x: target.x, y: target.y, at: t });
            if (snowMarks.length > 150) snowMarks.shift();
        }
        res.json({ success: true, snowballs: thrower.snowballs, throwId, landX, landY, hit });
    }));

    // Каталог: шапки и предметы с ценами, количеством и статусом
    app.get('/api/game/shop', safe(async (req, res) => {
        const uid = req.session?.user?.id || null;
        const db = getDb();
        const owned = uid ? await getItemQty(db, uid) : {};
        const prefs = uid ? await getPrefs(db, uid) : { hat: null, pvp: false };
        const pts = uid ? ((await db.get('SELECT points FROM user_points WHERE user_id = ?', [uid]))?.points || 0) : 0;
        const view = i => ({
            id: i.id, name: i.name, price: i.price, kind: i.kind, stackable: !!i.stackable, emoji: i.emoji || null,
            qty: owned[i.id] || 0, equipped: prefs.hat === i.id,
        });
        res.json({ points: pts, hats: HATS.map(view), items: ITEMS.map(view) });
    }));

    // Покупка шапки или предмета за очки
    app.post('/api/game/shop/:id/buy', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const item = ITEM_BY_ID.get(req.params.id);
        if (!item) return res.status(404).json({ error: 'Предмет не найден' });
        const db = getDb();
        const u = await loadUser(db, uid);
        if (!u || isBannedRow(u)) return res.status(403).json({ error: 'Аккаунт заблокирован' });

        const qty = (await getItemQty(db, uid))[item.id] || 0;
        if (!item.stackable && qty > 0) return res.status(409).json({ error: 'Уже куплено' });
        const have = (await db.get('SELECT points FROM user_points WHERE user_id = ?', [uid]))?.points || 0;
        if (have < item.price) {
            return res.status(402).json({ error: `Не хватает очков: нужно ${item.price}, у вас ${have}` });
        }
        await db.run('UPDATE user_points SET points = points - ? WHERE user_id = ?', [item.price, uid]);
        await db.run(
            `INSERT INTO game_user_items (user_id, item_id, qty) VALUES (?, ?, 1)
             ON CONFLICT(user_id, item_id) DO UPDATE SET qty = qty + 1`,
            [uid, item.id]
        );
        res.json({ success: true, points: have - item.price, qty: qty + 1 });
    }));

    // Надеть шапку (id = null — снять)
    app.post('/api/game/hat', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const db = getDb();
        const hatId = req.body.id == null ? null : String(req.body.id);
        if (hatId) {
            if (!HATS.some(h => h.id === hatId)) return res.status(404).json({ error: 'Шапка не найдена' });
            const qty = (await getItemQty(db, uid))[hatId] || 0;
            if (!qty) return res.status(403).json({ error: 'Сначала купите шапку' });
        }
        await db.run(
            `INSERT INTO game_user_prefs (user_id, hat, pvp) VALUES (?, ?, 0)
             ON CONFLICT(user_id) DO UPDATE SET hat = excluded.hat`,
            [uid, hatId]
        );
        const p = presence.get(uid);
        if (p) p.hat = hatId;
        res.json({ success: true, hat: hatId });
    }));

    // Включить/выключить PvP: в игрока с PvP можно кинуть банан и откинуть его
    app.post('/api/game/pvp', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const on = req.body.on ? 1 : 0;
        await getDb().run(
            `INSERT INTO game_user_prefs (user_id, hat, pvp) VALUES (?, NULL, ?)
             ON CONFLICT(user_id) DO UPDATE SET pvp = excluded.pvp`,
            [uid, on]
        );
        const p = presence.get(uid);
        if (p) p.pvp = !!on;
        res.json({ success: true, pvp: !!on });
    }));

    // Бросок банана в точку карты (x, y). Дальше радиуса — долетает до предела.
    // Если в точке приземления стоит игрок — попадание.
    app.post('/api/game/throw', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const db = getDb();
        const u = await loadUser(db, uid);
        if (!u || isBannedRow(u)) return res.status(403).json({ error: 'Аккаунт заблокирован' });

        const t = now();
        if (t - (lastThrowAt.get(uid) || 0) < THROW_COOLDOWN_MS) {
            return res.status(429).json({ error: 'Подождите секунду' });
        }
        const tx = Number(req.body.x), ty = Number(req.body.y);
        if (!Number.isFinite(tx) || !Number.isFinite(ty)) {
            return res.status(400).json({ error: 'Некорректная точка' });
        }
        const thrower = presence.get(uid);
        if (!thrower) return res.status(400).json({ error: 'Сначала выйдите на карту' });
        const qty = (await getItemQty(db, uid)).banana || 0;
        if (qty < 1) return res.status(400).json({ error: 'Нет бананов. Купите в магазине' });

        lastThrowAt.set(uid, t);
        await db.run('UPDATE game_user_items SET qty = qty - 1 WHERE user_id = ? AND item_id = ?', [uid, 'banana']);

        const dx = tx - thrower.x, dy = ty - thrower.y;
        const dist = Math.hypot(dx, dy) || 1;
        const k = Math.min(1, THROW_RANGE / dist);
        const landX = clamp(thrower.x + dx * k, 0, WORLD_W);
        const landY = clamp(thrower.y + dy * k, 0, WORLD_H);

        let target = null, best = HIT_RADIUS;
        for (const p of presence.values()) {
            if (p.id === uid || t - p.lastSeen > PRESENCE_TTL_MS) continue;
            const d = Math.hypot(p.x - landX, p.y - landY);
            if (d < best) { best = d; target = p; }
        }

        const throwId = ++throwSeq;
        throws.push({
            id: throwId, fromX: thrower.x, fromY: thrower.y,
            toX: landX, toY: landY, until: t + 900,
        });

        let hit = null;
        if (target) {
            hit = { username: target.username, knocked: false };
            if (target.pvp) {
                const vx = target.x - thrower.x, vy = target.y - thrower.y;
                const d2 = Math.hypot(vx, vy) || 1;
                target.knock = { id: ++knockSeq, dx: vx / d2 * KNOCK_DIST, dy: vy / d2 * KNOCK_DIST, at: t + KNOCK_DELAY_MS, until: t + KNOCK_DELAY_MS + 700 };
                hit.knocked = true;
            }
        }
        res.json({ success: true, bananas: qty - 1, hit, throwId, landX, landY });
    }));

    // Личное радио: включить трек из папки sounds (file) или выключить (file = null).
    // Слышно всем в радиусе RADIO_RANGE на клиенте.
    app.post('/api/game/radio', safe(async (req, res) => {
        const uid = uidOf(req, res);
        if (!uid) return;
        const db = getDb();
        const p = presence.get(uid);
        if (!p) return res.status(400).json({ error: 'Сначала выйдите на карту' });
        const file = req.body.file == null ? null : path.basename(String(req.body.file));
        if (file) {
            const qty = (await getItemQty(db, uid)).radio || 0;
            const u = await loadUser(db, uid);
            if (!qty && !canPerform(u)) return res.status(403).json({ error: 'Купите радио или играйте как артист' });
            if (!RADIO_EXTS.includes(path.extname(file).toLowerCase()) || !findTrack(file)) {
                return res.status(404).json({ error: 'Трек не найден' });
            }
            const up = uploadedTracks.get(file);
            if (up) up.played = true;
        }
        p.radio = file ? { file, startedAt: now() } : null;
        res.json({ success: true, file });
    }));

    // ---------- МОДЕРАЦИЯ ----------
    // Мут: младший модератор и выше (requireModerator), сотрудников мутят только старшие
    app.post('/api/game/mute/:userId', requireModerator, safe(async (req, res) => {
        const db = getDb();
        const targetId = Number(req.params.userId);
        if (!Number.isInteger(targetId)) return res.status(400).json({ error: 'Некорректный id' });
        if (targetId === req.user.id) return res.status(400).json({ error: 'Нельзя замутить себя' });

        const target = await loadUser(db, targetId);
        if (!target) return res.status(404).json({ error: 'Пользователь не найден' });

        const actorRole = String(req.user.role || '').toLowerCase();
        const targetRole = String(target.role || '').toLowerCase();
        if (targetRole === 'admin') return res.status(403).json({ error: 'Нельзя замутить администратора' });
        if (STAFF_ROLES.includes(targetRole) && !ROLES_CAN_MUTE_STAFF.includes(actorRole)) {
            return res.status(403).json({ error: 'Младший модератор не может мутить сотрудников' });
        }

        const minutes = clamp(Math.round(Number(req.body.minutes) || 10), 1, 60 * 24 * 7);
        const reason = String(req.body.reason || '').replace(/[<>]/g, '').slice(0, 200) || null;
        const createdAt = new Date().toISOString();
        const until = new Date(now() + minutes * 60000).toISOString();

        await db.run(
            `INSERT INTO game_mutes (user_id, until, reason, muted_by, created_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET until = excluded.until, reason = excluded.reason,
                 muted_by = excluded.muted_by, created_at = excluded.created_at`,
            [targetId, until, reason, req.user.id, createdAt]
        );

        const p = presence.get(targetId);
        if (p) p.bubble = null; // сразу убираем текст над головой

        console.log(`[game] ${req.user.username} замутил ${target.username} на ${minutes} мин.`);
        res.json({ success: true, until });
    }));

    app.delete('/api/game/mute/:userId', requireModerator, safe(async (req, res) => {
        await getDb().run('DELETE FROM game_mutes WHERE user_id = ?', [Number(req.params.userId)]);
        res.json({ success: true });
    }));

    app.get('/api/game/mutes', requireModerator, safe(async (req, res) => {
        const rows = await getDb().all(
            `SELECT m.user_id, u.username, m.until, m.reason
             FROM game_mutes m LEFT JOIN users u ON u.id = m.user_id
             WHERE m.until > ? ORDER BY m.until DESC`,
            [new Date().toISOString()]
        );
        res.json(rows);
    }));
}

module.exports = { mountGame, initGame };